/**
 * macOS 源码安装：在桌面生成 okplay.app。
 *
 * 用法（macOS）：
 *   npm install                 # 装依赖（含 Electron）
 *   npx electron .              # 先确认窗口能开
 *   npm run shortcut:mac        # 可选：生成桌面 okplay.app
 *
 * 生成的 .app 直接拉起本地 Electron 二进制并加载本目录，不经过 npm，
 * 所以双击不会弹终端；日志在 /tmp/okplay-start.log。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

if (process.platform !== 'darwin') {
  console.error('这个脚本只在 macOS 上使用。Windows 请用安装包或 `npm start`。');
  process.exit(1);
}

const electron = join(root, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
if (!existsSync(electron)) {
  console.error(`找不到 Electron：${electron}`);
  console.error('先在本目录执行：npm install');
  console.error('仍未安装的话：npm i -D electron@45.5.0');
  process.exit(1);
}

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '0.0.0';
const out = join(process.env.HOME ?? '', 'Desktop', 'okplay.app');
const contents = join(out, 'Contents');
const macosDir = join(contents, 'MacOS');
const resourcesDir = join(contents, 'Resources');

try { execFileSync('rm', ['-rf', out]); } catch { /* 不存在就算了 */ }
try {
  execFileSync('mkdir', ['-p', macosDir, resourcesDir]);
} catch (error) {
  console.error(`建不出 ${out}：${error.message}`);
  process.exit(1);
}

writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>okplay</string>
  <key>CFBundleDisplayName</key><string>OKPlay</string>
  <key>CFBundleIdentifier</key><string>cn.okbase.okplay.desktop</string>
  <key>CFBundleExecutable</key><string>okplay</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`);

// 启动器：后台拉起 Electron，自己立即退出，避免程序坞残留一个不动的图标。
const runner = join(macosDir, 'okplay');
writeFileSync(runner, `#!/bin/sh
nohup "${electron}" "${root}" > /tmp/okplay-start.log 2>&1 &
exit 0
`);
execFileSync('chmod', ['755', runner]);

// 图标：复用仓库根目录预生成的 icns；没有就跳过（用系统默认图标）。
const icns = join(root, '..', 'build', 'icon.icns');
try {
  if (existsSync(icns)) execFileSync('cp', [icns, join(resourcesDir, 'icon.icns')]);
  else console.warn('没有 build/icon.icns，将使用系统默认图标');
} catch (error) {
  console.warn(`图标复制失败，.app 仍可用：${error.message}`);
}

execFileSync('touch', [out]);
try { execFileSync('xattr', ['-cr', out]); } catch { /* 没属性就算了 */ }
try {
  execFileSync(
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    ['-f', out],
    { stdio: 'ignore' },
  );
} catch { /* lsregister 失败不影响启动 */ }

console.log(`已在桌面创建：${out}`);
console.log('双击即可启动（不弹终端）。启动日志：/tmp/okplay-start.log');
