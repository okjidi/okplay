use std::fs;
use std::io::{Cursor, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use tauri::webview::DownloadEvent;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tiny_http::{Header, Response, Server, StatusCode};

mod update;

#[cfg(not(feature="release-qa"))]
const PORT: u16 = 39217;
#[cfg(feature="release-qa")]
const PORT: u16 = 39218;
const DEFAULT_ORIGIN: &str = match option_env!("OKPLAY_DEFAULT_ORIGIN") {
    Some(value) => value,
    None => "https://learn.okyolo.com",
};
const MAX_PROXY_BODY: u64 = 64 << 20;
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' blob: https:; connect-src 'self' ipc: http://ipc.localhost https:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";

fn local_ui_origin() -> String {
    format!("http://127.0.0.1:{PORT}")
}

#[derive(Clone)]
struct AppState {
    proxy_origin: String,
    ui_origin: String,
    device_id: String,
    ui_root: PathBuf,
    client: reqwest::blocking::Client,
}

fn build_client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(40))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OKPlay-Tauri")
        .build()
        .expect("http client")
}

struct CloseState {
    requested: AtomicBool,
}

struct RecoveryState {
    last_heartbeat: AtomicU64,
    recovering: AtomicBool,
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

fn log_event(app: &tauri::AppHandle, message: &str) {
    let Ok(base) = app.path().app_data_dir() else {
        return;
    };
    let dir = base.join("logs");
    let _ = fs::create_dir_all(&dir);
    let file = dir.join("desktop.log");
    if let Ok(meta) = fs::metadata(&file) {
        if meta.len() > 1 << 20 {
            let _ = fs::remove_file(&file);
        }
    }
    if let Ok(mut handle) = fs::OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(handle, "{} {}", now_secs(), message);
    }
}

fn default_proxy_origin() -> String {
    std::env::var("OKPLAY_TAURI_ORIGIN").unwrap_or_else(|_| DEFAULT_ORIGIN.to_string())
}

fn remote_ui_enabled() -> bool {
    std::env::var("OKPLAY_TAURI_REMOTE_UI")
        .map(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false)
}

fn load_device_id(dir: &Path) -> String {
    let file = dir.join("device-id");
    if let Ok(raw) = fs::read_to_string(&file) {
        let value = raw.trim();
        if !value.is_empty()
            && value.len() <= 128
            && value.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return value.to_string();
        }
    }
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill(&mut bytes);
    let value: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let _ = fs::write(&file, &value);
    value
}

fn validated_origin(raw: &str) -> Result<String, String> {
    let url = tauri::Url::parse(raw.trim()).map_err(|_| "目标地址无效".to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("目标地址不能带账号、查询串或片段".to_string());
    }
    if url.path() != "/" && !url.path().is_empty() {
        return Err("目标地址必须是来源，不含路径".to_string());
    }
    let loopback = matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("::1")
    );
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("目标地址仅允许 HTTPS 或本机 HTTP".to_string());
    }
    let host = url.host().ok_or_else(|| "目标地址缺少主机".to_string())?;
    let port = url
        .port()
        .map(|value| format!(":{value}"))
        .unwrap_or_default();
    Ok(format!("{}://{}{}", url.scheme(), host, port))
}

fn window_dimensions(logical_w: f64, logical_h: f64) -> (f64, f64, f64, f64) {
    let w = if logical_w.is_finite() && logical_w > 0.0 {
        logical_w
    } else {
        1425.0
    };
    let h = if logical_h.is_finite() && logical_h > 0.0 {
        logical_h
    } else {
        926.0
    };
    let min_w = 820.0_f64.min(w);
    let min_h = 550.0_f64.min(h);
    (
        (w * 0.742).round().clamp(min_w, w),
        (h * 0.893).round().clamp(min_h, h),
        min_w,
        min_h,
    )
}

fn configured_capability(origin: &str) -> Result<String, String> {
    let origin = validated_origin(origin)?;
    let mut capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/default.json"))
            .map_err(|e| e.to_string())?;
    capability["identifier"] = serde_json::json!("configured-origin");
    capability["local"] = serde_json::json!(false);
    capability["windows"] = serde_json::json!(["main"]);
    capability["remote"] = serde_json::json!({"urls":[format!("{origin}/*")]});
    serde_json::to_string(&capability).map_err(|e| e.to_string())
}

#[cfg(test)]
mod origin_tests {
    use super::validated_origin;

    #[test]
    fn small_work_areas_have_valid_bounds() {
        for (w, h) in [
            (1280.0, 720.0),
            (768.0, 1024.0),
            (910.0, 512.0),
            (400.0, 300.0),
        ] {
            let (width, height, min_w, min_h) = super::window_dimensions(w, h);
            assert!(width <= w && height <= h && width >= min_w && height >= min_h);
            assert!(min_w <= w && min_h <= h);
        }
    }
    #[test]
    fn capability_is_scoped_to_the_configured_origin() {
        let raw = super::configured_capability("https://backup.example.invalid").unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            value["remote"]["urls"],
            serde_json::json!(["https://backup.example.invalid/*"])
        );
        assert_eq!(value["windows"], serde_json::json!(["main"]));
        assert_eq!(value["local"], false);
        assert!(super::configured_capability("http://evil.example.invalid").is_err());
        assert!(!raw.contains("localhost:*"));
        let local = super::configured_capability("http://127.0.0.1:39217").unwrap();
        let local: serde_json::Value = serde_json::from_str(&local).unwrap();
        assert_eq!(
            local["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:39217/*"])
        );
    }
    #[test]
    fn local_cookie_is_usable_over_loopback_http() {
        let cookie = super::local_set_cookie(
            "okplay_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax",
        );
        assert_eq!(cookie, "okplay_session=abc; Path=/; HttpOnly; SameSite=Lax");
        assert!(!super::local_set_cookie("a=b; Secure; SameSite=None").contains("Secure"));
    }
    #[test]
    fn validates_target_origin() {
        assert_eq!(
            validated_origin("https://api.example.invalid").unwrap(),
            "https://api.example.invalid"
        );
        assert_eq!(
            validated_origin("http://127.0.0.1:8091/").unwrap(),
            "http://127.0.0.1:8091"
        );
        for raw in [
            "http://api.example.invalid",
            "https://api.example.invalid/path",
            "https://user:pass@api.example.invalid",
            "https://api.example.invalid?x=1",
        ] {
            assert!(validated_origin(raw).is_err(), "{raw}");
        }
    }
}

fn runtime_config(dir: &Path) -> (Option<String>, Option<String>) {
    let raw = match fs::read_to_string(dir.join("config.json")) {
        Ok(value) => value,
        Err(_) => return (None, None),
    };
    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return (None, None),
    };
    let read = |key: &str| {
        parsed
            .get(key)
            .and_then(|value| value.as_str())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    (read("apiOrigin"), read("originHeader"))
}

fn ui_root(app: &tauri::AppHandle) -> PathBuf {
    // dev 下 target/debug/ui 可能是旧的资源副本；优先用源码目录，避免改了 UI 却仍加载旧文件。
    #[cfg(debug_assertions)]
    {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ui");
        if dev.join("index.html").is_file() {
            return dev.canonicalize().unwrap_or(dev);
        }
    }
    if let Ok(resource) = app.path().resource_dir() {
        let candidate = resource.join("ui");
        if candidate.join("index.html").is_file() {
            return candidate;
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ui");
    dev.canonicalize().unwrap_or(dev)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn request_header<'a>(request: &'a tiny_http::Request, name: &'static str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|item| item.field.equiv(name))
        .map(|item| item.value.as_str())
}

/// 只接受本机 UI 页面发起的请求；挡住 DNS rebinding 与跨站 CSRF。
fn local_request_allowed(state: &AppState, request: &tiny_http::Request, require_origin: bool) -> bool {
    let local = local_ui_origin();
    let local_host = local
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .to_ascii_lowercase();
    let host = match request_header(request, "Host") {
        Some(value) => value.trim().to_ascii_lowercase(),
        None => return false,
    };
    if host != local_host && host != format!("localhost:{PORT}") {
        return false;
    }
    if let Some(site) = request_header(request, "Sec-Fetch-Site") {
        if site.eq_ignore_ascii_case("cross-site") {
            return false;
        }
    }
    let local = local.to_ascii_lowercase();
    let ui_origin = state.ui_origin.trim_end_matches('/').to_ascii_lowercase();
    match request_header(request, "Origin") {
        Some(origin) => {
            let origin = origin.trim().to_ascii_lowercase();
            if origin != local && origin != ui_origin {
                return false;
            }
        }
        None if require_origin => {
            let same_origin = request_header(request, "Sec-Fetch-Site")
                .is_some_and(|site| site.eq_ignore_ascii_case("same-origin"));
            if !same_origin {
                return false;
            }
        }
        None => {}
    }
    if let Some(referer) = request_header(request, "Referer") {
        let referer = referer.trim().to_ascii_lowercase();
        if !referer.starts_with(&format!("{local}/")) && !referer.starts_with(&format!("{ui_origin}/")) {
            return false;
        }
    }
    true
}

/// 校验原始与百分号解码后的路径，挡编码绕过和反斜杠。
fn proxy_path_allowed(raw_path: &str) -> bool {
    if !raw_path.starts_with('/') || raw_path.starts_with("//") {
        return false;
    }
    if raw_path.contains('\\') || raw_path.split('/').any(|part| part == "..") {
        return false;
    }
    match percent_decode(raw_path) {
        Some(decoded) => {
            !decoded.contains('\\')
                && !decoded.contains('\0')
                && !decoded.chars().any(|c| c.is_control())
                && !decoded.split('/').any(|part| part == "..")
        }
        None => false,
    }
}

fn static_response(state: &AppState, request: &tiny_http::Request) -> Response<Cursor<Vec<u8>>> {
    let raw_path = request.url().split('?').next().unwrap_or("/").to_string();
    let decoded = match percent_decode(&raw_path) {
        Some(value) => value,
        None => return empty(400),
    };
    if decoded.contains('\\') || decoded.split('/').any(|part| part == "..") {
        return empty(403);
    }
    let mut relative = decoded.trim_start_matches('/').to_string();
    if relative.is_empty() {
        relative = "index.html".to_string();
    }
    let mut target = match state.ui_root.join(&relative).canonicalize() {
        Ok(path) => path,
        Err(_) => return empty(404),
    };
    if target.is_dir() {
        target = match target.join("index.html").canonicalize() {
            Ok(path) => path,
            Err(_) => return empty(404),
        };
    }
    let root = match state.ui_root.canonicalize() {
        Ok(path) => path,
        Err(_) => return empty(500),
    };
    if !target.starts_with(&root) {
        return empty(403);
    }
    let bytes = match fs::read(&target) {
        Ok(value) => value,
        Err(_) => return empty(404),
    };
    let ext = target
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let mime = mime_guess::from_ext(ext)
        .first_or_octet_stream()
        .to_string();
    let mut headers = vec![
        header("Content-Type", &mime),
        header("Cache-Control", "no-store"),
        header("X-Content-Type-Options", "nosniff"),
        header("Content-Security-Policy", CSP),
        // 页面现在直接来自目标站点，
        // 保留正常来源策略，让 CDN Referer 白名单按规则校验。
        header("Referrer-Policy", "strict-origin-when-cross-origin"),
        header("Accept-Ranges", "bytes"),
    ];
    let range = request
        .headers()
        .iter()
        .find(|item| item.field.equiv("Range"))
        .map(|item| item.value.as_str().to_string());
    if let Some(range) = range {
        if let Some((start, end)) = parse_range(&range, bytes.len()) {
            let slice = bytes[start..=end].to_vec();
            headers.push(header(
                "Content-Range",
                &format!("bytes {start}-{end}/{}", bytes.len()),
            ));
            return Response::new(
                StatusCode(206),
                headers,
                Cursor::new(slice.clone()),
                Some(slice.len()),
                None,
            );
        }
        headers.push(header("Content-Range", &format!("bytes */{}", bytes.len())));
        return Response::new(
            StatusCode(416),
            headers,
            Cursor::new(Vec::new()),
            Some(0),
            None,
        );
    }
    let length = bytes.len();
    Response::new(
        StatusCode(200),
        headers,
        Cursor::new(bytes),
        Some(length),
        None,
    )
}

fn parse_range(value: &str, len: usize) -> Option<(usize, usize)> {
    let rest = value.strip_prefix("bytes=")?;
    let (start, end) = rest.split_once('-')?;
    if start.is_empty() {
        let suffix: usize = end.parse().ok()?;
        if suffix == 0 || len == 0 {
            return None;
        }
        return Some((len.saturating_sub(suffix), len - 1));
    }
    let start: usize = start.parse().ok()?;
    if start >= len {
        return None;
    }
    let end = if end.is_empty() {
        len - 1
    } else {
        end.parse::<usize>().ok()?.min(len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn empty(status: u16) -> Response<Cursor<Vec<u8>>> {
    Response::new(
        StatusCode(status),
        vec![header("Content-Type", "text/plain; charset=utf-8")],
        Cursor::new(Vec::new()),
        Some(0),
        None,
    )
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn local_set_cookie(raw: &str) -> String {
    raw.split(';')
        .map(str::trim)
        .filter(|part| {
            let lower = part.to_ascii_lowercase();
            !(lower == "secure" || lower.starts_with("samesite=none"))
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn proxy_error(status: u16, message: &str) -> Response<Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(&serde_json::json!({"message": message}))
        .unwrap_or_else(|_| b"{\"message\":\"local proxy failed\"}".to_vec());
    Response::new(
        StatusCode(status),
        vec![
            header("Content-Type", "application/json; charset=utf-8"),
            header("Cache-Control", "no-store"),
        ],
        Cursor::new(body.clone()),
        Some(body.len()),
        None,
    )
}

fn proxy_request(state: &AppState, request: &mut tiny_http::Request) -> Response<Cursor<Vec<u8>>> {
    let path = request.url().split('?').next().unwrap_or("");
    if !proxy_path_allowed(path) {
        return proxy_error(400, "请求路径不合法");
    }
    let target = format!("{}{}", state.proxy_origin, request.url());
    let method = reqwest::Method::from_bytes(request.method().as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut body = Vec::new();
    let mut reader = request.as_reader().take(MAX_PROXY_BODY + 1);
    if reader.read_to_end(&mut body).is_err() {
        return proxy_error(400, "请求体读取失败");
    }
    if body.len() as u64 > MAX_PROXY_BODY {
        return proxy_error(413, "请求体过大");
    }
    let mut builder = state.client.request(method, &target);
    let mut has_type = false;
    let mut has_accept = false;
    for item in request.headers() {
        if item.field.equiv("Cookie") {
            builder = builder.header("Cookie", item.value.as_str());
        } else if item.field.equiv("Content-Type") {
            has_type = true;
            builder = builder.header("Content-Type", item.value.as_str());
        } else if item.field.equiv("Range") {
            builder = builder.header("Range", item.value.as_str());
        } else if item.field.equiv("Accept") {
            has_accept = true;
            builder = builder.header("Accept", item.value.as_str());
        }
    }
    if !has_type && !body.is_empty() {
        builder = builder.header("Content-Type", "application/json");
    }
    if !has_accept {
        builder = builder.header("Accept", "application/json, image/*, */*");
    }
    builder = builder
        .header("X-OkPlay-Device", &state.device_id)
        .header("Origin", &state.proxy_origin)
        .header("Referer", format!("{}/", state.proxy_origin))
        .header("User-Agent", "OKPlay-Tauri");
    if !body.is_empty() {
        builder = builder.body(body);
    }
    let response = match builder.send() {
        Ok(value) => value,
        Err(_) => return proxy_error(502, "课程服务暂时不可用"),
    };
    let status = response.status().as_u16();
    let mut headers = Vec::new();
    for name in [
        "Content-Type",
        "Cache-Control",
        "Content-Range",
        "Accept-Ranges",
        "ETag",
        "Last-Modified",
        "Content-Disposition",
        "Location",
    ] {
        if let Some(value) = response.headers().get(name).and_then(|item| item.to_str().ok()) {
            let value = if name == "Location" && value.starts_with(&state.proxy_origin) {
                format!("{}{}", state.ui_origin, &value[state.proxy_origin.len()..])
            } else {
                value.to_string()
            };
            headers.push(header(name, &value));
        }
    }
    for value in response.headers().get_all("Set-Cookie") {
        if let Ok(raw) = value.to_str() {
            headers.push(header("Set-Cookie", &local_set_cookie(raw)));
        }
    }
    let manifest = response
        .headers()
        .get("Content-Type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("mpegurl"));
    let mut bytes = match response.bytes() {
        Ok(value) => value.to_vec(),
        Err(_) => return proxy_error(502, "课程服务响应读取失败"),
    };
    if manifest && state.ui_origin != state.proxy_origin {
        // 清单里的密钥地址是生产 origin；本地 UI 必须改回本机同源，钥匙请求才能过本地反代。
        let text = String::from_utf8_lossy(&bytes);
        bytes = text.replace(&state.proxy_origin, &state.ui_origin).into_bytes();
    }
    let length = bytes.len();
    Response::new(
        StatusCode(status),
        headers,
        Cursor::new(bytes),
        Some(length),
        None,
    )
}

fn handle(state: &AppState, mut request: tiny_http::Request) {
    // 本地 UI 与 API 同源：静态文件由本机服务提供，/api 与 /uploads 反代到生产。
    let path = request.url().split('?').next().unwrap_or("/").to_string();
    let is_api = path.starts_with("/api/") || path.starts_with("/uploads/");
    let mutating = !matches!(
        request.method().as_str().to_ascii_uppercase().as_str(),
        "GET" | "HEAD" | "OPTIONS"
    );
    if !local_request_allowed(state, &request, mutating && is_api) {
        let response = if is_api {
            proxy_error(403, "请求来源不受信任")
        } else {
            empty(403)
        };
        let _ = request.respond(response);
        return;
    }
    let response = if is_api {
        proxy_request(state, &mut request)
    } else {
        static_response(state, &request)
    };
    let _ = request.respond(response);
}

fn start_server(state: AppState) -> Result<(), String> {
    let address: SocketAddr = format!("127.0.0.1:{PORT}")
        .parse()
        .map_err(|e| format!("{e}"))?;
    let server = Server::http(address).map_err(|e| format!("本地端口 {PORT} 不可用：{e}"))?;
    thread::spawn(move || {
        for request in server.incoming_requests() {
            let state = state.clone();
            thread::spawn(move || handle(&state, request));
        }
    });
    Ok(())
}

#[tauri::command]
fn same_origin(a: &tauri::Url, b: &tauri::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

// 仅目标站点与本地恢复页可调用窗口/更新等 IPC；能力白名单之外再加一道来源检查。
pub(crate) fn trusted_ipc(window: &WebviewWindow, state: &AppState) -> bool {
    let Ok(url) = window.url() else {
        return false;
    };
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(PORT) && url.path() == "/recovery.html" {
        return true;
    }
    let Ok(allowed) = tauri::Url::parse(&format!("{}/", state.ui_origin.trim_end_matches('/')))
    else {
        return false;
    };
    same_origin(&url, &allowed)
}

#[tauri::command]
fn app_version(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> String {
    if !trusted_ipc(&window, &state) {
        return String::new();
    }
    app.package_info().version.to_string()
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: String, state: tauri::State<'_, AppState>) {
    if !trusted_ipc(&window, &state) {
        return;
    }
    match action.as_str() {
        "min" => {
            let _ = window.minimize();
        }
        "max" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
        "close" => {
            let _ = window.close();
        }
        "fullscreen" => {
            let current = window.is_fullscreen().unwrap_or(false);
            let _ = window.set_fullscreen(!current);
        }
        "drag" => {
            let _ = window.start_dragging();
        }
        _ => {}
    }
}

#[tauri::command]
fn close_ready(
    window: WebviewWindow,
    state: tauri::State<'_, Arc<CloseState>>,
    app_state: tauri::State<'_, AppState>,
) {
    if !trusted_ipc(&window, &app_state) {
        return;
    }
    if state.requested.load(Ordering::SeqCst) {
        let _ = window.close();
    }
}

#[tauri::command]
fn open_external(window: WebviewWindow, url: String, state: tauri::State<'_, AppState>) -> bool {
    if !trusted_ipc(&window, &state) || url.len() > 8192 {
        return false;
    }
    let parsed = match tauri::Url::parse(&url) {
        Ok(value) => value,
        Err(_) => return false,
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    open::that(parsed.as_str()).is_ok()
}

#[tauri::command]
fn ui_heartbeat(
    window: WebviewWindow,
    state: tauri::State<'_, Arc<RecoveryState>>,
    app_state: tauri::State<'_, AppState>,
) {
    if trusted_ipc(&window, &app_state) {
        state.last_heartbeat.store(now_secs(), Ordering::SeqCst);
    }
}

#[tauri::command]
fn reload_app(
    window: WebviewWindow,
    recovery: tauri::State<'_, Arc<RecoveryState>>,
    state: tauri::State<'_, AppState>,
) {
    if !trusted_ipc(&window, &state) {
        return;
    }
    recovery.last_heartbeat.store(now_secs(), Ordering::SeqCst);
    recovery.recovering.store(false, Ordering::SeqCst);
    log_event(window.app_handle(), "reload requested");
    if let Ok(url) = format!("{}/", state.ui_origin.trim_end_matches('/')).parse() {
        let _ = window.navigate(url);
    }
}

#[tauri::command]
fn renderer_issue(window: WebviewWindow, state: tauri::State<'_, AppState>) {
    if trusted_ipc(&window, &state) {
        log_event(window.app_handle(), "renderer_issue");
    }
}

fn create_window(app: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    let (mut width, mut height) = (1425.0f64, 926.0f64);
    let (mut min_width, mut min_height) = (820.0, 550.0);
    let (mut window_x, mut window_y) = (0.0f64, 0.0f64);
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let logical_w = area.size.width as f64 / scale;
        let logical_h = area.size.height as f64 / scale;
        (width, height, min_width, min_height) = window_dimensions(logical_w, logical_h);
        window_x = area.position.x as f64 / scale
            + (logical_w * 0.151)
                .round()
                .min((logical_w - width).max(0.0));
        window_y = area.position.y as f64 / scale
            + (logical_h * 0.039)
                .round()
                .min((logical_h - height).max(0.0));
    }
    let entry = format!("{}/", state.ui_origin.trim_end_matches('/'));
    let url: tauri::Url = entry.parse().map_err(|e| format!("窗口地址无效：{e}"))?;
    let allowed_origin = url.clone();
    let bridge = include_str!("../../ui/tauri-bridge.js");
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("OKPlay")
        .inner_size(width, height)
        .position(window_x, window_y)
        .min_inner_size(min_width, min_height)
        .decorations(false)
        .resizable(true)
        .visible(false)
        .background_color(tauri::window::Color(21, 25, 35, 255))
        .initialization_script(bridge)
        .on_navigation(move |target| {
            let local = target.host_str() == Some("127.0.0.1") && target.port() == Some(PORT);
            local || same_origin(target, &allowed_origin)
        })
        .on_download(|_webview, event| !matches!(event, DownloadEvent::Requested { .. }))
        .on_page_load(move |window, payload| match payload.event() {
            tauri::webview::PageLoadEvent::Started => {
                let _ = window.show();
            }
            tauri::webview::PageLoadEvent::Finished => {
                // 远程页面可能已自带 window.desktop（如网页垫片），
                // 在加载完成后覆盖为 Tauri 桥；桥自身带防重复标记。
                let _ = window.eval(bridge);
                let _ = window.show();
            }
        })
        .build()
        .map_err(|e| format!("窗口创建失败：{e}"))?;
    let recovery = app.state::<Arc<RecoveryState>>().inner().clone();
    recovery.last_heartbeat.store(now_secs(), Ordering::SeqCst);
    let watch_window = window.clone();
    let recovery_test = std::env::var("OKPLAY_TAURI_RECOVERY_TEST").is_ok();
    let threshold = if recovery_test { 3 } else { 20 };
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(5));
        if recovery.recovering.load(Ordering::SeqCst) {
            continue;
        }
        if !recovery_test && !watch_window.is_focused().unwrap_or(false) {
            recovery.last_heartbeat.store(now_secs(), Ordering::SeqCst);
            continue;
        }
        let last = recovery.last_heartbeat.load(Ordering::SeqCst);
        if now_secs().saturating_sub(last) > threshold {
            recovery.recovering.store(true, Ordering::SeqCst);
            log_event(watch_window.app_handle(), "recovery triggered");
            let _ = watch_window.navigate(
                format!("http://127.0.0.1:{PORT}/recovery.html")
                    .parse()
                    .unwrap(),
            );
        }
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .manage(Arc::new(CloseState {
            requested: AtomicBool::new(false),
        }))
        .manage(update::UpdateState::default())
        .manage(Arc::new(RecoveryState {
            last_heartbeat: AtomicU64::new(now_secs()),
            recovering: AtomicBool::new(false),
        }))
        .invoke_handler(tauri::generate_handler![
            window_action,
            close_ready,
            open_external,
            reload_app,
            renderer_issue,
            app_version,
            ui_heartbeat,
            update::check_update,
            update::download_update,
            update::install_update,
            update::auto_update_enabled
        ])
        .setup(|app| {
            eprintln!("[tauri] setup start");
            log_event(app.handle(), "setup start");
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let _ = fs::create_dir_all(&data_dir);
            let (config_origin, _) = runtime_config(&data_dir);
            let raw_origin = std::env::var("OKPLAY_TAURI_ORIGIN")
                .ok()
                .or(config_origin)
                .unwrap_or_else(default_proxy_origin);
            let proxy_origin = match validated_origin(&raw_origin) {
                Ok(value) => value,
                Err(message) => {
                    log_event(app.handle(), &format!("invalid origin: {message}"));
                    eprintln!("[tauri] {message}");
                    std::process::exit(1);
                }
            };
            let ui_origin = if remote_ui_enabled() {
                proxy_origin.clone()
            } else {
                local_ui_origin()
            };
            let state = AppState {
                proxy_origin,
                ui_origin,
                device_id: load_device_id(&data_dir),
                ui_root: ui_root(app.handle()),
                client: build_client(),
            };
            app.manage(state.clone());
            let capability =
                configured_capability(&state.ui_origin).map_err(std::io::Error::other)?;
            app.add_capability(capability.as_str())?;
            start_server(state.clone())?;
            eprintln!("[tauri] server on {PORT}");
            create_window(app.handle(), &state)?;
            eprintln!("[tauri] window created");
            log_event(
                app.handle(),
                &format!("window created: {}", state.proxy_origin),
            );
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                log_event(window.app_handle(), "close requested");
                let state = window.state::<Arc<CloseState>>().inner().clone();
                if !state.requested.swap(true, Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("prepare-close", ());
                    let window = window.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(1500));
                        if state.requested.load(Ordering::SeqCst) {
                            let _ = window.close();
                        }
                    });
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("运行 OKPlay 失败");
}

#[cfg(test)]
mod proxy_path_tests {
    use super::proxy_path_allowed;

    #[test]
    fn blocks_encoded_and_backslash_traversal() {
        assert!(proxy_path_allowed("/api/auth/me"));
        assert!(proxy_path_allowed("/uploads/covers/abc.webp"));
        assert!(!proxy_path_allowed("/api/../admin/api/accounts"));
        assert!(!proxy_path_allowed("/api/%2e%2e/admin/api/accounts"));
        assert!(!proxy_path_allowed("/api/%2E%2E%2Fadmin"));
        assert!(!proxy_path_allowed("/api/..%5cadmin"));
        assert!(!proxy_path_allowed("//evil.example/api"));
        assert!(!proxy_path_allowed("/api/%zz"));
    }
}
