import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const [version, installer, url, keyPath, output] = process.argv.slice(2);
if (!version || !installer || !url) {
  console.error('用法: node scripts/sign-tauri-update.mjs <version> <安装包.exe> <https 下载地址> [私钥.pem] [输出.json]');
  process.exit(1);
}
const keyFile = keyPath || process.env.OKPLAY_TAURI_UPDATE_KEY;
if (!keyFile) {
  console.error('缺少私钥：传第五个参数或设置 OKPLAY_TAURI_UPDATE_KEY');
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('版本号必须是 x.y.z');
  process.exit(1);
}
if (!/^https:\/\//.test(url) || !/\.exe$/i.test(url)) {
  console.error('下载地址必须是 https 的 .exe');
  process.exit(1);
}
const bytes = readFileSync(resolve(installer));
const sha256 = createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from(JSON.stringify({ schema: 1, version, url, sha256 }), 'utf8');
const privateKey = createPrivateKey(readFileSync(resolve(keyFile)));
const signature = sign(null, payload, privateKey).toString('base64');
const manifest = { schema: 1, version, url, sha256, signature };
const text = JSON.stringify(manifest, null, 2) + '\n';
if (output) {
  writeFileSync(resolve(output), text, 'utf8');
  console.error(`已写入 ${output}（${basename(installer)}，${bytes.length} 字节）`);
} else {
  process.stdout.write(text);
}
