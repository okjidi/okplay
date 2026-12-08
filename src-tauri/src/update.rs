use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::{trusted_ipc, AppState};

const PUBLIC_KEY: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAndd0ZfMQamv3nzhmUU7TBvHkd/9L3qubjgvBHWyE+AA=\n-----END PUBLIC KEY-----";
const DEFAULT_FEED: &str = "https://learn.okyolo.com/app/tauri-update.json";
const MAX_MANIFEST: usize = 65536;
const MAX_INSTALLER: u64 = 512 * 1024 * 1024;

fn configured_feed(app: &AppHandle) -> Option<String> {
    // 显式空值表示禁用更新（QA / 事件期间）；未设置才回落到配置或默认清单。
    if let Ok(value) = std::env::var("OKPLAY_TAURI_UPDATE_URL") {
        let value = value.trim();
        return if value.is_empty() {
            None
        } else {
            Some(value.to_string())
        };
    }
    if let Ok(base) = app.path().app_data_dir() {
        if let Ok(raw) = fs::read_to_string(base.join("config.json")) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(url) = value.get("updateURL").and_then(|item| item.as_str()) {
                    let url = url.trim();
                    return if url.is_empty() {
                        None
                    } else {
                        Some(url.to_string())
                    };
                }
            }
        }
    }
    if DEFAULT_FEED.is_empty() {
        return None;
    }
    Some(DEFAULT_FEED.to_string())
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateManifest {
    pub schema: u32,
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub signature: String,
}

#[derive(Default)]
pub struct UpdateState {
    session: Arc<Mutex<UpdateSession>>,
}
#[derive(Default)]
struct UpdateSession {
    manifest: Option<UpdateManifest>,
    installer: Option<PathBuf>,
    downloading: bool,
}
impl UpdateSession {
    fn replace_manifest(&mut self, next: Option<UpdateManifest>) {
        if self.manifest != next {
            self.installer = None
        };
        self.manifest = next;
    }
    fn begin_download(&mut self) -> Result<UpdateManifest, String> {
        if self.downloading {
            return Err("已有更新下载正在进行".into());
        }
        let manifest = self.manifest.clone().ok_or("没有可用更新")?;
        self.downloading = true;
        Ok(manifest)
    }
    fn finish_download(
        &mut self,
        started: &UpdateManifest,
        result: Result<PathBuf, String>,
    ) -> Result<String, String> {
        self.downloading = false;
        let path = result?;
        if self.manifest.as_ref() != Some(started) {
            return Err("更新清单已变更，请重新下载".into());
        }
        self.installer = Some(path);
        Ok("ready".into())
    }
}

fn parse_version(value: &str) -> Option<(u64, u64, u64)> {
    let core = value.trim().split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn safe_https(value: &str) -> Option<tauri::Url> {
    let url = tauri::Url::parse(value).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    Some(url)
}

fn verify_key() -> Option<VerifyingKey> {
    let body = PUBLIC_KEY
        .replace("-----BEGIN PUBLIC KEY-----", "")
        .replace("-----END PUBLIC KEY-----", "")
        .replace(['\n', '\r', ' '], "");
    let der = STANDARD.decode(body).ok()?;
    if der.len() != 44
        || der[..12]
            != [
                0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
            ]
    {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&der[12..]);
    VerifyingKey::from_bytes(&key).ok()
}

fn manifest_payload(manifest: &UpdateManifest) -> Result<String, String> {
    let version = serde_json::to_string(&manifest.version).map_err(|e| e.to_string())?;
    let url = serde_json::to_string(&manifest.url).map_err(|e| e.to_string())?;
    let sha = serde_json::to_string(&manifest.sha256).map_err(|e| e.to_string())?;
    Ok(format!(
        "{{\"schema\":1,\"version\":{version},\"url\":{url},\"sha256\":{sha}}}"
    ))
}

fn verify_manifest(manifest: &UpdateManifest) -> Result<(), String> {
    if manifest.schema != 1 || parse_version(&manifest.version).is_none() {
        return Err("更新清单版本无效".into());
    }
    if safe_https(&manifest.url).is_none()
        || !manifest.url.to_ascii_lowercase().ends_with(".exe")
        || manifest.sha256.len() != 64
        || !manifest.sha256.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err("更新清单地址或哈希无效".into());
    }
    let key = verify_key().ok_or("更新公钥无效")?;
    let signature = STANDARD
        .decode(&manifest.signature)
        .map_err(|_| "更新签名格式无效")?;
    if signature.len() != 64 {
        return Err("更新签名长度无效".into());
    }
    let signature = Signature::from_slice(&signature).map_err(|_| "更新签名无效")?;
    let payload = manifest_payload(manifest)?;
    key.verify(payload.as_bytes(), &signature)
        .map_err(|_| "更新签名验证失败".into())
}

fn fetch_manifest(
    client: &reqwest::blocking::Client,
    feed: &str,
    current: &str,
) -> Result<Option<UpdateManifest>, String> {
    let url = safe_https(feed).ok_or("更新地址必须是 HTTPS")?;
    let response = client
        .get(url)
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(8))
        .send()
        .map_err(|e| format!("更新检查失败: {e}"))?;
    if !response.status().is_success() {
        return Ok(None);
    }
    if response.content_length().unwrap_or(0) > MAX_MANIFEST as u64 {
        return Ok(None);
    }
    let text = response.text().map_err(|e| e.to_string())?;
    if text.len() > MAX_MANIFEST {
        return Ok(None);
    }
    let manifest: UpdateManifest = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    if verify_manifest(&manifest).is_err() || !is_newer(&manifest.version, current) {
        return Ok(None);
    }
    Ok(Some(manifest))
}

fn file_sha256(path: &std::path::Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        hash.update(&buf[..read]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn download_installer(
    client: &reqwest::blocking::Client,
    manifest: &UpdateManifest,
    app: &AppHandle,
) -> Result<PathBuf, String> {
    verify_manifest(manifest)?;
    let mut url = safe_https(&manifest.url).ok_or("更新地址无效")?;
    let mut response = None;
    for _ in 0..=5 {
        let res = client
            .get(url.clone())
            .timeout(Duration::from_secs(1800))
            .send()
            .map_err(|e| format!("更新下载失败: {e}"))?;
        if matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            let location = res
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or("更新跳转地址无效")?;
            url = safe_https(location).ok_or("更新跳转地址必须是 HTTPS")?;
            continue;
        }
        response = Some(res);
        break;
    }
    let mut response = response.ok_or("更新跳转次数过多")?;
    if !response.status().is_success() {
        return Err("更新包下载失败".into());
    }
    let total = response.content_length().unwrap_or(0);
    if total > MAX_INSTALLER {
        return Err("更新包超过大小限制".into());
    }
    let dir = std::env::temp_dir().join(format!("okplay-update-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let part = dir.join("update.part");
    let installer = dir.join("OKPlay-Setup.exe");
    let mut file = File::create(&part).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut received = 0u64;
    let mut last_percent = u8::MAX;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = response.read(&mut buf).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        received += read as u64;
        if received > MAX_INSTALLER {
            let _ = fs::remove_dir_all(&dir);
            return Err("更新包超过大小限制".into());
        }
        hash.update(&buf[..read]);
        file.write_all(&buf[..read]).map_err(|e| e.to_string())?;
        if total > 0 {
            let percent = ((received as f64 / total as f64) * 100.0).floor().min(99.0) as u8;
            if percent != last_percent {
                last_percent = percent;
                let _ = app.emit("update-progress", percent);
            }
        }
    }
    drop(file);
    let digest = format!("{:x}", hash.finalize());
    if received == 0 || digest != manifest.sha256 {
        let _ = fs::remove_dir_all(&dir);
        return Err("更新包校验失败".into());
    }
    fs::rename(&part, &installer).map_err(|e| e.to_string())?;
    let _ = app.emit("update-progress", 100u8);
    Ok(installer)
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, UpdateState>,
    shared: State<'_, AppState>,
) -> Result<Option<String>, String> {
    if !trusted_ipc(&window, &shared) || tauri::is_dev() {
        return Ok(None);
    }
    let current = app.package_info().version.to_string();
    let client = shared.client.clone();
    let Some(feed) = configured_feed(&app) else {
        return Ok(None);
    };
    let manifest =
        tauri::async_runtime::spawn_blocking(move || fetch_manifest(&client, &feed, &current))
            .await
            .map_err(|e| e.to_string())??;
    let version = manifest.as_ref().map(|item| item.version.clone());
    state
        .session
        .lock()
        .map_err(|e| e.to_string())?
        .replace_manifest(manifest);
    Ok(version)
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, UpdateState>,
    shared: State<'_, AppState>,
) -> Result<String, String> {
    if !trusted_ipc(&window, &shared) {
        return Err("更新请求来源不受信任".into());
    }
    let manifest = {
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        if let Some(path) = &session.installer {
            if path.is_file() {
                return Ok("ready".into());
            }
            session.installer = None;
        }
        session.begin_download()?
    };
    let client = shared.client.clone();
    let handle = app.clone();
    let session = state.session.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = download_installer(&client, &manifest, &handle);
        session
            .lock()
            .map_err(|e| e.to_string())?
            .finish_download(&manifest, result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn install_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, UpdateState>,
    shared: State<'_, AppState>,
) -> Result<bool, String> {
    if !trusted_ipc(&window, &shared) {
        return Err("更新请求来源不受信任".into());
    }
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    if session.downloading {
        return Err("请等待下载完成".into());
    }
    let path = session.installer.clone().ok_or("更新包尚未下载")?;
    let manifest = session.manifest.clone().ok_or("更新清单不存在")?;
    verify_manifest(&manifest)?;
    match file_sha256(&path) {
        Ok(hash) if hash == manifest.sha256 => {}
        _ => {
            session.installer = None;
            return Err("更新包执行前校验失败，请重新下载".into());
        }
    }
    Command::new(&path)
        .arg("/S")
        .arg("/R")
        .spawn()
        .map_err(|e| format!("更新安装启动失败: {e}"))?;
    app.exit(0);
    Ok(true)
}

#[tauri::command]
pub fn auto_update_enabled(
    app: AppHandle,
    window: WebviewWindow,
    shared: State<'_, AppState>,
) -> bool {
    trusted_ipc(&window, &shared) && !tauri::is_dev() && configured_feed(&app).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> UpdateManifest {
        UpdateManifest {
            schema: 1,
            version: "1.0.1".into(),
            url: "https://example.com/OKPlay.exe".into(),
            sha256: "fc41b42f20f27d5172a2b41fba72a29796f2d806927c7fba83bcb1924fd76516".into(),
            signature: "l/1y4Pb3t9VZvwRCQu+LCVye1HF7/vGC4VJf3VFOnVO/eKEsuTaEbDVmqEVRcIJLqxn+4/XNgSEaCoyI5Jd4BA==".into(),
        }
    }

    #[test]
    fn manifest_change_invalidates_installer() {
        let mut session = UpdateSession::default();
        let a = manifest();
        session.replace_manifest(Some(a.clone()));
        session.installer = Some(PathBuf::from("a.exe"));
        session.replace_manifest(Some(a.clone()));
        assert!(session.installer.is_some());
        let mut b = a.clone();
        b.version = "1.0.2".into();
        session.replace_manifest(Some(b));
        assert!(session.installer.is_none());
    }
    #[test]
    fn downloads_are_serial_and_stale_completion_is_rejected() {
        let mut session = UpdateSession::default();
        let a = manifest();
        session.replace_manifest(Some(a.clone()));
        let started = session.begin_download().unwrap();
        assert!(session.begin_download().is_err());
        let mut b = a.clone();
        b.sha256 = "a".repeat(64);
        session.replace_manifest(Some(b));
        assert!(session
            .finish_download(&started, Ok(PathBuf::from("old.exe")))
            .is_err());
        assert!(!session.downloading);
        assert!(session.installer.is_none());
        let newer = session.begin_download().unwrap();
        assert_eq!(
            session
                .finish_download(&newer, Ok(PathBuf::from("new.exe")))
                .unwrap(),
            "ready"
        );
    }
    #[test]
    fn failed_download_releases_the_budget() {
        let mut session = UpdateSession::default();
        session.replace_manifest(Some(manifest()));
        let a = session.begin_download().unwrap();
        assert!(session.finish_download(&a, Err("network".into())).is_err());
        assert!(session.begin_download().is_ok());
    }
    #[test]
    fn verifies_signed_manifest() {
        assert!(verify_manifest(&manifest()).is_ok());
    }

    #[test]
    fn rejects_tampered_manifest() {
        let mut value = manifest();
        value.version = "1.0.2".into();
        assert!(verify_manifest(&value).is_err());
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("1.0.1", "1.0.0"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9.9", "1.0.0"));
    }
}
