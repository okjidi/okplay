import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

let moduleId = 0;
async function load(source: string) {
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(`${js}\n// ${moduleId++}`).toString('base64')}`);
}
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
function storage() {
  const entries = new Map<string, string>();
  return { getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); } };
}
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test('remembered login migrates legacy passwords and only persists the username', async () => {
  const localStorage = storage();
  (globalThis as any).window = { localStorage };
  const source = read('../web/src/screens/LoginScreen.tsx');
  assert.match(source, /migrateRememberedLogin|readRemembered/);
  const helpers = source.slice(source.indexOf('const REMEMBER_KEY'), source.indexOf('export function LoginScreen'));
  localStorage.setItem('okplay.login.remember', JSON.stringify({ username: 'student-a', password: 'fake-legacy-password' }));
  const mod = await load(`${helpers}\nexport { readRemembered, writeRemembered };`);
  assert.deepEqual(JSON.parse(localStorage.getItem('okplay.login.remember')!), { username: 'student-a' }, 'migration also runs while the existing session is still logged in');
  assert.deepEqual(mod.readRemembered(), { username: 'student-a' });
  assert.deepEqual(JSON.parse(localStorage.getItem('okplay.login.remember')!), { username: 'student-a' });
  mod.writeRemembered({ username: 'student-b', password: 'fake-ignored-password' });
  assert.deepEqual(JSON.parse(localStorage.getItem('okplay.login.remember')!), { username: 'student-b' });
  mod.writeRemembered(null);
  assert.equal(localStorage.getItem('okplay.login.remember'), null);
});

test('late old-session 401 cannot log out a newly established web session', async () => {
  const api = await load(read('../web/src/lib/api.ts'));
  const first = deferred();
  const oldFetch = globalThis.fetch;
  let loggedOut = 0;
  api.setUnauthorizedHandler(() => { loggedOut += 1; });
  globalThis.fetch = (() => first.promise) as typeof fetch;
  try {
    const old = api.auth.me();
    const rejected = assert.rejects(old, /失效/);
    api.invalidateApiSession();
    first.resolve(json({ code: 'UNAUTHORIZED' }, 401));
    await rejected;
    assert.equal(loggedOut, 0);
  } finally { globalThis.fetch = oldFetch; }
});

test('admin write invalidation rejects older GETs instead of repopulating their cache', async () => {
  const api = await load(read('../admin/src/lib/api.ts'));
  const first = deferred();
  const oldFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => ++calls === 1 ? first.promise : Promise.resolve(json({ ok: true }))) as typeof fetch;
  try {
    const old = api.auth.me();
    const rejected = assert.rejects(old, /失效/);
    await api.auth.logout();
    first.resolve(json({ admin: { id: 'stale' } }));
    await rejected;
    await api.auth.me();
    assert.equal(calls, 3);
  } finally { globalThis.fetch = oldFetch; }
});

test('admin rejects old session responses and does not let old cleanup remove a new in-flight request', async () => {
  const api = await load(read('../admin/src/lib/api.ts'));
  const first = deferred(); const second = deferred();
  let calls = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (() => (++calls === 1 ? first.promise : second.promise)) as typeof fetch;
  try {
    const old = api.auth.me();
    const rejected = assert.rejects(old, /失效|取消/);
    api.clearApiCache();
    const next = api.auth.me();
    first.resolve(json({ admin: { id: 'A' } }));
    await rejected;
    const shared = api.auth.me();
    assert.equal(calls, 2);
    second.resolve(json({ admin: { id: 'B' } }));
    assert.deepEqual(await next, { admin: { id: 'B' } });
    assert.deepEqual(await shared, { admin: { id: 'B' } });
  } finally { globalThis.fetch = previousFetch; }
});

test('web rejects in-flight old data and restores persistent cache only for its owner', async () => {
  const localStorage = storage();
  (globalThis as any).localStorage = localStorage;
  const apiSource = read('../web/src/lib/api.ts');
  const apiJs = ts.transpileModule(apiSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const apiUrl = `data:text/javascript;base64,${Buffer.from(apiJs).toString('base64')}`;
  const source = read('../web/src/lib/dataSource.ts').replace("'./api'", JSON.stringify(apiUrl)).replace("'./demo'", JSON.stringify('data:text/javascript,export const DEMO_ACCOUNT=null')).replaceAll('import.meta.env.VITE_DEMO', "'0'");
  const mod = await load(source);
  const oldFetch = globalThis.fetch;
  const first = deferred();
  globalThis.fetch = (() => first.promise) as typeof fetch;
  try {
    const old = mod.dataSource.listCourses();
    const rejected = assert.rejects(old, /失效|取消/);
    mod.clearCache();
    first.resolve(json({ courses: [{ id: 'A-course' }] }));
    await rejected;
    assert.equal(mod.dataSource.cachedCourses(), undefined);
    assert.equal(localStorage.getItem('okplay:swr:v1'), null);
    assert.equal(typeof mod.setCacheAccount, 'function');
    mod.setCacheAccount('A');
    globalThis.fetch = (async () => json({ courses: [{ id: 'A-course' }] })) as typeof fetch;
    await mod.dataSource.listCourses();
    await Promise.resolve();
    const reloaded = await load(source);
    assert.equal(reloaded.dataSource.cachedCourses(), undefined);
    reloaded.setCacheAccount('A');
    assert.deepEqual(reloaded.dataSource.cachedCourses(), [{ id: 'A-course' }]);
    reloaded.setCacheAccount('B');
    assert.equal(reloaded.dataSource.cachedCourses(), undefined);
  } finally { globalThis.fetch = oldFetch; }
});
