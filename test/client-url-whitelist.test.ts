import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

/**
 * 客户端 URL 白名单是纯函数，但源码用的是无扩展名 ESM import（项目由 tsc
 * 编成 CommonJS）。这里用 TypeScript 现场转译，再注入 contracts 常量，
 * 避免为了测试去改生产 import。
 */
function loadModule(relativePath: string, prelude = ''): Record<string, unknown> {
  const source = readFileSync(join(import.meta.dirname, '..', relativePath), 'utf8')
    .replace(/^import[^;]+;\s*/gm, '');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const module = { exports: {} as Record<string, unknown> };
  new Function('exports', 'module', 'process', `${prelude}\n${js}`)(
    module.exports,
    module,
    process,
  );
  return module.exports;
}

const urlModule = loadModule('src/main/security/url.ts');
const configModule = loadModule(
  'src/main/config.ts',
  `const DEV_ORIGIN = 'http://localhost:5173';
   const PRODUCTION_ORIGIN = 'https://learn.okyolo.com';`,
);

const parseHttpsUrl = urlModule.parseHttpsUrl as (raw: unknown) => URL | null;
const isAllowedNavigationUrl = configModule.isAllowedNavigationUrl as (
  rawUrl: string,
  config: { origin: string; pageUrl: string; healthUrl: string },
) => boolean;

const production = {
  origin: 'https://learn.okyolo.com',
  pageUrl: 'https://learn.okyolo.com/',
  healthUrl: 'https://learn.okyolo.com/api/health',
};

test('parseHttpsUrl only accepts plain https URLs', () => {
  assert.equal(parseHttpsUrl('https://learn.okyolo.com/a')?.origin, 'https://learn.okyolo.com');
  for (const bad of [
    'http://learn.okyolo.com/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https://user:pass@learn.okyolo.com/',
    'not a url',
  ]) {
    assert.equal(parseHttpsUrl(bad), null, bad);
  }
});

test('navigation whitelist allows only the configured origin in production', () => {
  for (const good of [
    'https://learn.okyolo.com/',
    'https://learn.okyolo.com/course/1?x=1',
  ]) {
    assert.equal(isAllowedNavigationUrl(good, production), true, good);
  }

  for (const bad of [
    'http://learn.okyolo.com/',
    'https://evil.com/',
    'https://learn.okyolo.com.evil.com/',
    'https://learn.okyolo.com@evil.com/',
    'https://user:pass@learn.okyolo.com/',
    'https://learn.okyolo.com:444/',
    '//evil.com/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
  ]) {
    assert.equal(isAllowedNavigationUrl(bad, production), false, bad);
  }
});
