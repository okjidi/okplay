# OKPlay 桌面端（Tauri 2）

Windows 用户直接下载 Release 中的安装包。macOS 目前从源码构建安装。

客户端主窗口加载本机 `http://127.0.0.1:39217/` 的完整本地 UI；`/api` 与 `/uploads` 由本机服务反代到配置的 API 来源。页面与 API 同源，不把生产 Cookie 暴露给 WebView。

HLS 直连 CDN。本机页面 origin 是 `http://127.0.0.1:39217`，CDN 必须显式放行该来源；不使用 `no-referrer` 绕过。

## Windows 安装

下载 Release 中的：

```text
OKPlay_<版本>_x64-setup.exe
```

双击安装即可。安装包为未签名版本，SmartScreen 可能提示，选择“更多信息 → 仍要运行”。

## macOS 源码安装

要求：

```text
macOS 10.15+
Xcode Command Line Tools
Node.js 20+
Rust stable
```

### 1. 安装 Xcode 命令行工具

```bash
xcode-select --install
```

### 2. 安装 Rust

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

Apple Silicon 和 Intel 都使用默认 stable 工具链。

### 3. 获取源码并安装依赖

```bash
git clone https://github.com/okjidi/okplay.git
cd okplay
npm install
```

### 4. 开发运行

```bash
npx tauri dev
```

首次启动会编译 Rust 依赖，需要几分钟。

### 5. 构建 macOS 应用

只构建 `.app`：

```bash
npx tauri build --bundles app
```

产物：

```text
src-tauri/target/release/bundle/macos/OKPlay.app
```

需要 `.dmg`：

```bash
npx tauri build --bundles dmg
```

产物：

```text
src-tauri/target/release/bundle/dmg/OKPlay_<版本>_<架构>.dmg
```

macOS 本地构建默认未签名、未公证。自己使用可以直接打开；对外分发需要 Apple Developer 证书签名并 notarize。

如果系统提示“无法验证开发者”：

```bash
xattr -dr com.apple.quarantine "OKPlay.app"
open "OKPlay.app"
```

### macOS 说明

- `src-tauri/tauri.conf.json` 的默认 bundle target 是 Windows NSIS；macOS 构建必须用 `--bundles app` 或 `--bundles dmg` 覆盖。
- Windows 专用 NSIS 钩子不会在 macOS 执行。
- Intel 和 Apple Silicon 分别构建各自架构；通用包需要额外的 universal 构建配置。
- 本机 UI 端口固定为 `39217`，被占用时 macOS 会提示端口冲突。

## 页面来源与 CDN

- 本地 UI：页面 `http://127.0.0.1:39217` → HLS Referer `http://127.0.0.1:39217/`。
- CDN 必须同时放行：
  - Referer 白名单：`http://127.0.0.1:39217/`
  - CORS 来源：`http://127.0.0.1:39217`
- 不放行时表现为 m3u8 403；`no-referer` 是绕过，不采用。
- 远程页兜底：`OKPLAY_TAURI_REMOTE_UI=1` 时页面 origin 变为配置的 API 来源，需同步调整 CDN 白名单。

## 配置

API 目标由 `OKPLAY_TAURI_ORIGIN` 或用户目录下的 `config.json` 的 `apiOrigin` 决定，默认：

```text
https://learn.okyolo.com
```

构建自有客户端时可在编译期指定默认值：

```powershell
$env:OKPLAY_DEFAULT_ORIGIN = "https://your-api.example"
npx tauri build
```

或在用户目录创建 `config.json`：

```json
{
  "apiOrigin": "https://learn.okyolo.com",
  "updateURL": "https://learn.okyolo.com/app/tauri-update.json"
}
```

Windows 配置目录：

```text
%APPDATA%\cn.okbase.okplay.desktop.tauri\
```

macOS 配置目录：

```text
~/Library/Application Support/cn.okbase.okplay.desktop.tauri/
```

## 构建 Windows

需要 MSYS2 binutils：

```powershell
$env:PATH = "C:\msys64\mingw64\bin;$env:PATH"
npx tauri build
```

产物：

```text
src-tauri/target/release/bundle/nsis/OKPlay_<版本>_x64-setup.exe
```

## 行为

- 窗口：无边框、1425×926 基准比例、居中偏左上、最小 820×550。
- 窗口按钮：最小化/最大化/关闭/全屏；关闭先发 `prepare-close`。
- 单实例：第二次启动聚焦已运行窗口。
- 外链：仅 `https`，交给系统浏览器。
- 键盘：Ctrl+R/F5 刷新；F12/Ctrl+Shift+I/J/C/Ctrl+U 拦截。
- 会话：本机 UI Cookie 属于 `127.0.0.1:39217`，由 WebView 保存；本机反代把 Cookie 转发给配置的 API 来源。
- 本机 39217 只监听 `127.0.0.1`，反代 `/api`、`/uploads`；拒绝 `..` 与反斜杠路径，请求体上限 64 MiB。
- 运维日志：用户数据目录下 `logs/desktop.log`，超过 1 MiB 自动轮转。

## 自动更新

客户端支持 Ed25519 签名清单更新，默认：

```text
https://learn.okyolo.com/app/tauri-update.json
```

安装包必须使用 HTTPS，下载后校验 SHA256 和签名才执行。更新源可用 `config.json` 的 `updateURL` 或 `OKPLAY_TAURI_UPDATE_URL` 覆盖；显式设空可禁用更新。

## 目录

```text
ui/                       本地 UI 静态文件
src-tauri/src/lib.rs      本地 UI 服务、API 反代、窗口命令
src-tauri/src/update.rs   签名更新
src-tauri/capabilities/   恢复页能力
src-tauri/nsis-hooks.nsh  Windows 安装/卸载钩子
```

## 已知限制

- 安装包未做 Authenticode 签名。
- macOS 未提供预编译安装包，只能源码构建。
- macOS 对外分发需要签名和 notarize。
