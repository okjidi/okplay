import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
let n=0;
const read=(p:string)=>readFileSync(new URL(p,import.meta.url),'utf8');
async function load(p:string){const js=ts.transpileModule(read(p),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;return import(`data:text/javascript;base64,${Buffer.from(js+`\n//${n++}`).toString('base64')}`);}
for(const surface of ['web','admin']) {
 test(`${surface}: caller cancellation aborts pending request without retry`,async()=>{
  const api=await load(`../${surface}/src/lib/api.ts`);const previous=globalThis.fetch;let calls=0;let signal:AbortSignal|undefined;
  globalThis.fetch=((_u:any,init:any)=>{calls++;signal=init.signal;return new Promise((_resolve,reject)=>init.signal?.addEventListener('abort',()=>reject(new Error('aborted'))));}) as typeof fetch;
  try {const controller=new AbortController();const result=api.auth.me(controller.signal);const rejection=assert.rejects(result,/取消/);controller.abort();await rejection;assert.equal(signal?.aborted,true);assert.equal(calls,1);}finally{globalThis.fetch=previous;}
 });
}
test('admin current 401 invalidates cache and invokes global handler; login failures remain local',async()=>{
 const api=await load('../admin/src/lib/api.ts');const previous=globalThis.fetch;let count=0;
 api.setUnauthorizedHandler(()=>{count++;});globalThis.fetch=(async()=>new Response('{}',{status:401})) as typeof fetch;
 try{await assert.rejects(api.auth.me());assert.equal(count,1);await assert.rejects(api.auth.login('fake','fake'));assert.equal(count,1);}finally{globalThis.fetch=previous;}
});
test('progress reports share monotonically increasing sequence per grant, old payload stays compatible',async()=>{
 const mod=await load('../web/src/lib/progressSequence.ts');const next=mod.createProgressSequence('123');assert.deepEqual(next(),{playbackGrantId:'123',reportSequence:1});assert.deepEqual(next(),{playbackGrantId:'123',reportSequence:2});assert.deepEqual(mod.createProgressSequence('456')(),{playbackGrantId:'456',reportSequence:1});assert.deepEqual(mod.createProgressSequence()(),{});
});

for (const surface of ['web', 'admin']) {
 test(`${surface}: deadline covers a stalled response body`, async()=>{
  const api=await load(`../${surface}/src/lib/api.ts`);const previousFetch=globalThis.fetch;const previousTimer=globalThis.setTimeout;let calls=0;
  globalThis.setTimeout=((fn:any,_delay:any,...args:any[])=>previousTimer(fn,15,...args)) as typeof setTimeout;
  globalThis.fetch=(async()=>{calls++;return {ok:true,status:200,json:()=>new Promise(()=>{}),text:()=>new Promise(()=>{})} as Response;}) as typeof fetch;
  try{await assert.rejects(api.auth.me(),/超时/);assert.equal(calls,1);}finally{globalThis.fetch=previousFetch;globalThis.setTimeout=previousTimer;}
 });
}
test('route cancellation aborts reads, preserves writes, allows fresh strict-mode read',async()=>{
 const api=await load('../admin/src/lib/api.ts');const previous=globalThis.fetch;let calls=0;const pending:Array<{signal:AbortSignal;resolve:(r:Response)=>void}>=[];
 globalThis.fetch=((_u:any,init:any)=>{calls++;return new Promise(resolve=>pending.push({signal:init.signal,resolve}));}) as typeof fetch;
 try{const read=api.auth.me();const rejected=assert.rejects(read,/取消/);const write=api.auth.logout();api.cancelPageReads();await rejected;assert.equal(pending[0].signal.aborted,true);assert.equal(pending[1].signal.aborted,false);pending[1].resolve(new Response('{}'));await write;const next=api.auth.me();assert.equal(calls,3);pending[2].resolve(new Response('{"admin":{"id":"fake"}}'));assert.deepEqual(await next,{admin:{id:'fake'}});}finally{globalThis.fetch=previous;}
});
test('resume store throttles at five seconds and force flushes pause/end/close, account keys isolate positions',async()=>{
 const mod=await load('../web/src/lib/resume.ts');const entries=new Map<string,string>();let writes=0;const storage={getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{writes++;entries.set(k,v);}};
 const a=mod.createResumeStore(storage,'account:A:lesson:1');a.write(1,false,0);a.write(20,false,4999);assert.equal(writes,1);a.write(21,false,5000);assert.equal(writes,2);a.write(22,true,5001);assert.equal(writes,3);assert.equal(a.read(),22);const b=mod.createResumeStore(storage,'account:B:lesson:1');assert.equal(b.read(),0);a.write(NaN,true,6000);assert.equal(writes,3);
});

test('admin route cancellation preserves an upload that may have committed', async () => {
 const api = await load('../admin/src/lib/api.ts');
 const previous = globalThis.fetch;
 let captured: AbortSignal | undefined;
 let finish!: (response: Response) => void;
 globalThis.fetch = ((_url: unknown, init: RequestInit) => {
  captured = init.signal ?? undefined;
  return new Promise<Response>((resolve) => { finish = resolve; });
 }) as typeof fetch;
 try {
  const upload = api.brand.upload(new File(['fake-image'], 'fake.png', { type: 'image/png' }));
  api.cancelPageReads();
  assert.equal(captured?.aborted, false);
  finish(new Response('{"file":"fake.webp"}'));
  assert.deepEqual(await upload, { file: 'fake.webp' });
 } finally { globalThis.fetch = previous; }
});

test('web detail and note reads accept independent cancellation signals', async () => {
 const api = await load('../web/src/lib/api.ts');
 const previous = globalThis.fetch;
 const signals: AbortSignal[] = [];
 globalThis.fetch = ((_url: unknown, init: RequestInit) => {
  signals.push(init.signal!);
  return new Promise<Response>(() => {});
 }) as typeof fetch;
 try {
  const controller = new AbortController();
  const detail = assert.rejects(api.courses.detail('fake-course', controller.signal), /取消/);
  const notes = assert.rejects(api.courses.notes('fake-lesson', controller.signal), /取消/);
  const item = assert.rejects(api.resources.item('tool', 'fake-item', controller.signal), /取消/);
  controller.abort();
  await Promise.all([detail, notes, item]);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal.aborted));
 } finally { globalThis.fetch = previous; }
});

test('admin filtered reads do not share cancellation with a replacement request', async () => {
 const api = await load('../admin/src/lib/api.ts');
 const previous = globalThis.fetch;
 const pending: Array<{ signal: AbortSignal; resolve: (response: Response) => void }> = [];
 globalThis.fetch = ((_url: unknown, init: RequestInit) => new Promise<Response>((resolve) => {
  pending.push({ signal: init.signal!, resolve });
 })) as typeof fetch;
 try {
  const older = new AbortController();
  const newer = new AbortController();
  const rejection = assert.rejects(api.audit.list({ actor: 'fake' }, older.signal), /取消/);
  const result = api.audit.list({ actor: 'fake' }, newer.signal);
  older.abort();
  await rejection;
  assert.equal(pending[1].signal.aborted, false);
  pending[1].resolve(new Response('{"logs":[]}'));
  assert.deepEqual(await result, { logs: [] });
 } finally { globalThis.fetch = previous; }
});

// Small hook harness executes actual screen code and event handlers without a DOM.
// It checks state transitions only; browser layout remains a separate acceptance check.
async function screenHarness(path: string, api: Record<string, unknown>, extra: Record<string, unknown> = {}) {
 const slots: any[] = [];
 let cursor = 0, dirty = false;
 const effects = new Map<number, () => void>();
 const same = (a: any[], b: any[]) => a?.length === b?.length && a.every((v, i) => Object.is(v, b[i]));
 const react = {
  lazy: () => 'lazy', Suspense: 'Suspense',
  useState(initial: any) {
   const index = cursor++;
   if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
   return [slots[index], (value: any) => {
    const next = typeof value === 'function' ? value(slots[index]) : value;
    if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; }
   }];
  },
  useRef(initial: any) { const index = cursor++; return slots[index] ??= { current: initial }; },
  useCallback(fn: any, deps: any[]) {
   const index = cursor++;
   if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, fn };
   return slots[index].fn;
  },
  useEffect(fn: any, deps: any[]) {
   const index = cursor++;
   if (!slots[index] || !same(slots[index].deps, deps)) {
    const previous = slots[index];
     slots[index] = { deps, cleanup: previous?.cleanup, setup: fn };
    effects.set(index, () => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
   }
  },
 };
 const toast = () => undefined;
 const modules = new Proxy({ react: { ...react, useLayoutEffect: react.useEffect }, '../lib/api': api, './lib/api': api, ...extra, '../lib/toast': {
  useToast: () => toast, toastError: () => undefined,
 } } as Record<string, any>, {
  get(target, key: string) { return target[key] ?? new Proxy({}, { get: (_t, name) => String(name) }); },
 });
 const runtime = { modules, Fragment: 'fragment', jsx: (type: any, props: any, ...children: any[]) => ({ type, props: { ...props, children } }) };
 (globalThis as any).__frontendScreen = runtime;
 let js = ts.transpileModule(read(path), { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React,
  jsxFactory: 'globalThis.__frontendScreen.jsx', jsxFragmentFactory: 'globalThis.__frontendScreen.Fragment',
 } }).outputText;
 js = js.replace(/import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?/g,
  (_all, names: string, source: string) => `const {${names.replace(/\bas\b/g, ':')}} = globalThis.__frontendScreen.modules[${JSON.stringify(source)}];`);
 const mod = await import(`data:text/javascript;base64,${Buffer.from(js + `\n//${n++}`).toString('base64')}`);
 return {
  render(name: string, props: any = {}) {
   let tree: any;
   let limit = 20;
   do { dirty = false; cursor = 0; tree = mod[name](props); assert.ok(limit-- > 0, 'screen render must settle'); } while (dirty);
   const pending = [...effects.values()]; effects.clear(); pending.forEach((run) => run());
   return tree;
  },
  close() { slots.forEach((slot) => slot?.cleanup?.()); delete (globalThis as any).__frontendScreen; },
   replayEffects() { slots.forEach((slot) => { if (slot?.setup) { slot.cleanup?.(); slot.cleanup = slot.setup(); } }); },
 };
}
function nodes(tree: any): any[] {
 if (!tree || typeof tree !== 'object') return [];
 if (Array.isArray(tree)) return tree.flatMap(nodes);
 return [tree, ...nodes(tree.props?.children)];
}
async function settleScreen() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

test('admin log screen preserves loading on filter changes and cancels the old read', async () => {
 const pending: Array<{ signal: AbortSignal; resolve: (value: any) => void }> = [];
 const screen = await screenHarness('../admin/src/screens/LogsScreen.tsx', { audit: {
  list: (_query: any, signal: AbortSignal) => new Promise((resolve) => pending.push({ signal, resolve })),
 } });
 try {
  let tree = screen.render('LogsScreen');
  assert.ok(nodes(tree).some((node) => node.props.children?.includes('正在载入…')));
  pending[0].resolve({ logs: [] }); await settleScreen();
  tree = screen.render('LogsScreen');
  assert.ok(nodes(tree).some((node) => node.props.children?.includes('没有匹配的日志')));
  nodes(tree).find((node) => node.props.id === 'lg-actor').props.onChange({ target: { value: 'fake-A' } });
  tree = screen.render('LogsScreen');
  assert.ok(nodes(tree).some((node) => node.props.children?.includes('正在载入…')));
  nodes(tree).find((node) => node.props.id === 'lg-actor').props.onChange({ target: { value: 'fake-B' } });
  screen.render('LogsScreen');
  assert.equal(pending[1].signal.aborted, true);
  pending[1].resolve({ logs: [] }); await settleScreen();
  tree = screen.render('LogsScreen');
  assert.ok(nodes(tree).some((node) => node.props.children?.includes('正在载入…')), 'old read must not dismiss new loading');
  pending[2].resolve({ logs: [] }); await settleScreen();
  tree = screen.render('LogsScreen');
  assert.ok(nodes(tree).some((node) => node.props.children?.includes('没有匹配的日志')));
 } finally { screen.close(); }
});

test('admin course route derives the selected category after asynchronous lists arrive', async () => {
 const screen = await screenHarness('../admin/src/screens/CoursesScreen.tsx', {
  courses: { list: async () => ({ courses: [{ id: 'fake-course', categoryId: 'second', title: 'fake' }] }), chapters: async () => ({ chapters: [] }) },
  courseCategories: { list: async () => ({ categories: [{ id: 'first', name: 'first' }, { id: 'second', name: 'second' }] }) },
  catalogSettingsApi: { get: async () => ({ settings: { showAvailableCourses: true } }) },
 });
 try {
  screen.render('CoursesScreen', { initialCourseId: 'fake-course', navigate: () => undefined });
  await settleScreen();
  const tree = screen.render('CoursesScreen', { initialCourseId: 'fake-course', navigate: () => undefined });
  const categories = nodes(tree).filter((node) => node.type === 'CategoryChip');
  assert.equal(categories.find((node) => node.props.name === 'second').props.active, true);
  assert.equal(categories.find((node) => node.props.name === 'first').props.active, false);
 } finally { screen.close(); }
});

test('admin course boundary key survives selection and empty-category navigation', async () => {
 let route = { name: 'courses', params: ['fake-course'] };
 const navigate = () => undefined;
 const screen = await screenHarness('../admin/src/App.tsx', {
  auth: { me: async () => ({ admin: { id: 'fake', isOwner: true, permissions: [] } }) },
  cancelPageReads: () => undefined, setUnauthorizedHandler: () => undefined,
 }, { './lib/router': { useRoute: () => [route, navigate] } });
 try {
  screen.render('default'); await settleScreen();
  let tree = screen.render('default');
  const first = nodes(tree).find((node) => node.type === 'ScreenBoundary').props.key;
  route = { name: 'courses', params: [] };
  tree = screen.render('default');
  const second = nodes(tree).find((node) => node.type === 'ScreenBoundary').props.key;
  assert.equal(first, second, 'course params must not remount category selection');
 } finally { screen.close(); }
});

async function lifecycleDataSource() {
 const api = ts.transpileModule(read('../web/src/lib/api.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
 const apiUrl = `data:text/javascript;base64,${Buffer.from(api + `\n//${n++}`).toString('base64')}`;
 const source = read('../web/src/lib/dataSource.ts').replace("'./api'", JSON.stringify(apiUrl))
  .replace("'./demo'", JSON.stringify('data:text/javascript,export const DEMO_ACCOUNT=null'))
  .replaceAll('import.meta.env.VITE_DEMO', "'0'");
 const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
 return (await import(`data:text/javascript;base64,${Buffer.from(js + `\n//${n++}`).toString('base64')}`)).dataSource;
}

test('final save/release gates both next lesson and next video authorization and deduplicates a grant', async () => {
 const ds = await lifecycleDataSource();
 const previous = globalThis.fetch;
 const calls: Array<{ url: string; body: any }> = [];
 let acceptRelease!: (response: Response) => void;
 globalThis.fetch = ((url: unknown, init: RequestInit) => {
  calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
  if (String(url).includes('/playback/release')) return new Promise<Response>((resolve) => { acceptRelease = resolve; });
  return Promise.resolve(new Response('{"grantId":"new-grant","url":"https://example.invalid/fake.m3u8"}'));
 }) as typeof fetch;
 try {
  const payload = { lessonId: 'old', playbackGrantId: 'old-grant', reportSequence: 9, positionSeconds: 42.37, durationSeconds: 100, completed: false };
  const final = ds.finalizePlayback('old', 'old-grant', payload);
  assert.equal(ds.finalizePlayback('old', 'old-grant', payload), final);
  const nextLesson = ds.playback('next'); const nextVideo = ds.videoPlayback('next-video');
  await settleScreen();
  assert.equal(calls.length, 1, 'new grants must wait for atomic final save/release acknowledgement');
  assert.equal(calls[0].body.finalProgress.positionSeconds, 42.37);
  assert.equal(calls[0].body.grantId, 'old-grant');
  acceptRelease(new Response('{"released":1}'));
  await Promise.all([final, nextLesson, nextVideo]);
  assert.equal(calls.length, 3);
 } finally { globalThis.fetch = previous; }
});

test('StrictMode layout replay reserves the gate but does not revoke a remounted player', async () => {
 const ds = await lifecycleDataSource();
 const previous = globalThis.fetch; let calls = 0;
 globalThis.fetch = (async () => { calls++; return new Response('{"grantId":"new"}'); }) as typeof fetch;
 try {
  const final = ds.finalizePlayback('old', 'old-grant', undefined, () => false);
  const next = ds.playback('next');
  await Promise.all([final, next]);
  assert.equal(calls, 1, 'only the next authorization is sent; replay must not release');
 } finally { globalThis.fetch = previous; }
});

test('player layout cleanup captures exact final video time and identifies StrictMode replay', async () => {
 const source = read('../web/src/components/VideoPlayer.tsx');
 const start = source.indexOf('  useLayoutEffect(() => {');
 const end = source.indexOf('// 按需把 hls.js', start);
 const block = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
 const media = { currentTime: 10, duration: 100 };
 const captures: any[][] = []; const cleanups: Array<() => void> = [];
 const generation = { current: 0 };
 const run = new Function('useLayoutEffect', 'videoRef', 'layoutGeneration', 'onDisposeRef', 'saveLocal', 'report', 'getProgressState', block);
 const setup = () => run((fn: any) => cleanups.push(fn()), { current: media }, generation,
  { current: (...args: any[]) => captures.push(args) }, () => undefined, () => assert.fail('atomic disposal replaces ordinary final POST'),
  (position: number, duration: number) => ({ completed: position >= duration }));
 setup(); media.currentTime = 42.37; cleanups[0]();
 assert.equal(captures[0][0], 42.37);
 assert.equal(captures[0][3](), true);
 setup(); assert.equal(captures[0][3](), false, 'same component setup replay cancels the earlier disposal');
});

test('close sends one grant-scoped Beacon containing final progress before release', async () => {
 const api = await load('../web/src/lib/api.ts');
 const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const calls: Array<{ url: string; body: Blob }> = [];
 Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { sendBeacon: (url: string, body: Blob) => { calls.push({ url, body }); return true; } } });
 try {
  const payload = { lessonId: 'old', playbackGrantId: 'old-grant', reportSequence: 10, positionSeconds: 43, durationSeconds: 100, completed: false };
  assert.equal(api.playback.releaseBeacon('old', 'old-grant', payload), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/playback/release');
  assert.deepEqual(JSON.parse(await calls[0].body.text()), { lessonId: 'old', grantId: 'old-grant', finalProgress: payload });
 } finally {
  if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
  else delete (globalThis as any).navigator;
 }
});

test('standalone video heartbeat and close carry the exact grant without a progress report', async () => {
 const api = await load('../web/src/lib/api.ts');
 const previous = globalThis.fetch;
 const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const calls: any[] = [];
 globalThis.fetch = (async (url: unknown, init: RequestInit) => {
  calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
  return new Response('{"renew":false}');
 }) as typeof fetch;
 Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { sendBeacon: (url: string, body: Blob) => { calls.push({ url, blob: body }); return true; } } });
 try {
  await api.videos.heartbeat('7', '101');
  assert.deepEqual(calls[0], { url: '/api/videos/7/heartbeat', body: { grantId: '101' } });
  assert.equal(api.playback.releaseVideoBeacon('7', '101'), true);
  assert.deepEqual(JSON.parse(await calls[1].blob.text()), { videoId: '7', grantId: '101' });
  assert.equal(api.playback.releaseVideoBeacon('7'), false, 'new video lifecycle must never fall back to releasing all grants');
 } finally {
  globalThis.fetch = previous;
  if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
  else delete (globalThis as any).navigator;
 }
});

test('standalone video screen wires renewal and grant-scoped activity without learning progress', async () => {
 const grants = [{ grantId: '101', url: 'https://example.invalid/one.m3u8' }, { grantId: '102', url: 'https://example.invalid/two.m3u8' }];
 const calls: any[] = []; let closed: () => void = () => undefined;
 const ds = {
  cachedVideos: () => [{ id: '7', title: 'synthetic' }], listVideos: async () => [],
  videoPlayback: async () => { calls.push(['acquire']); return grants.shift(); },
  heartbeatVideoPlayback: async (...args: any[]) => { calls.push(['heartbeat', ...args]); return { renew: false }; },
  releaseVideoPlayback: async (...args: any[]) => { calls.push(['release', ...args]); },
  releaseVideoPlaybackBeacon: (...args: any[]) => { calls.push(['beacon', ...args]); },
 };
 const screen = await screenHarness('../web/src/screens/VideoScreen.tsx', {}, {
  '../lib/dataSource': { dataSource: ds }, '../lib/useBeforeUnload': { useBeforeUnload: (fn: () => void) => { closed = fn; } },
 });
 const props = { videoId: '7', account: { id: 'acct' }, nav: {}, current: 'home' };
 try {
  screen.render('VideoScreen', props); await settleScreen();
  let player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  assert.equal(typeof player.props.onAuthExpired, 'function');
  assert.equal(typeof player.props.onPlaybackState, 'function');
  assert.equal(player.props.onProgress, undefined);
  player.props.onPlaybackState({ playing: true, currentTime: 1, duration: 100 }); await settleScreen();
  assert.ok(calls.some(call => call[0] === 'heartbeat' && call[1] === '7' && call[2] === '101'));
  player.props.onAuthExpired(); player.props.onAuthExpired(); await settleScreen();
  player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  assert.equal(calls.filter(call => call[0] === 'acquire').length, 2, 'parallel expiry notifications share one renewal');
  assert.equal(player.props.src, 'https://example.invalid/two.m3u8');
  closed();
  assert.ok(calls.some(call => call[0] === 'beacon' && call[1] === '7' && call[2] === '102'));
 } finally { screen.close(); }
});

test('standalone video heartbeats across three minutes, skips pauses and ignores late failures after renewal', async () => {
 const previousNow = Date.now; let now = 1_000_000; Date.now = () => now;
 const beats: any[] = []; let rejectOld!: (error: Error) => void; let acquisitions = 0;
 const ds = {
  cachedVideos: () => [{ id: '7', title: 'synthetic' }], listVideos: async () => [],
  videoPlayback: async () => ({ grantId: String(++acquisitions), url: `https://example.invalid/${acquisitions}.m3u8` }),
  heartbeatVideoPlayback: async (_id: string, grantId: string) => {
   beats.push([now, grantId]);
   if (beats.length === 5) return new Promise((_resolve, reject) => { rejectOld = reject; });
   return { renew: false };
  }, releaseVideoPlayback: async () => undefined, releaseVideoPlaybackBeacon: () => undefined,
 };
 const screen = await screenHarness('../web/src/screens/VideoScreen.tsx', {}, { '../lib/dataSource': { dataSource: ds }, '../lib/useBeforeUnload': { useBeforeUnload: () => undefined } });
 const props = { videoId: '7', account: { id: 'acct' }, nav: {}, current: 'home' };
 try {
  screen.render('VideoScreen', props); await settleScreen();
  let player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  for (let i = 0; i < 4; i++) { player.props.onPlaybackState({ playing: true }); await settleScreen(); now += 60_000; }
  assert.equal(beats.length, 4, 'persistent playback retains the slot beyond three minutes');
  player.props.onPlaybackState({ playing: false }); now += 240_000;
  player.props.onPlaybackState({ playing: false }); await settleScreen(); assert.equal(beats.length, 4);
  player.props.onPlaybackState({ playing: true }); await settleScreen(); assert.equal(beats.length, 5, 'resume immediately checks the reclaimed slot');
  player.props.onAuthExpired(); await settleScreen();
  assert.equal(acquisitions, 2);
  rejectOld(Object.assign(new Error('old revoked grant'), { status: 403 })); await settleScreen();
  player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  assert.ok(player, 'late old-grant heartbeat must not remove the renewed player');
  assert.match(player.props.src, /2\.m3u8$/);
 } finally { screen.close(); Date.now = previousNow; }
});

test('standalone video StrictMode replay ignores old grants and only releases its exact current grant', async () => {
 const pending: any[] = []; const releases: any[] = [];
 const ds = { cachedVideos: () => [{ id: '7', title: 'synthetic' }], listVideos: async () => [],
  videoPlayback: (_id: string, isCurrent: () => boolean) => new Promise(resolve => pending.push({ resolve, isCurrent })),
  releaseVideoPlayback: async (...args: any[]) => { releases.push(args); }, releaseVideoPlaybackBeacon: () => undefined,
 };
 const screen = await screenHarness('../web/src/screens/VideoScreen.tsx', {}, { '../lib/dataSource': { dataSource: ds }, '../lib/useBeforeUnload': { useBeforeUnload: () => undefined } });
 const props = { videoId: '7', account: { id: 'acct' }, nav: {}, current: 'home' };
 try {
  screen.render('VideoScreen', props); screen.replayEffects(); await settleScreen();
  assert.equal(pending.length, 2);
  assert.equal(pending[0].isCurrent(), false); assert.equal(pending[1].isCurrent(), true);
  pending[1].resolve({ grantId: '202', url: 'https://example.invalid/new.m3u8' }); await settleScreen();
  pending[0].resolve({ grantId: '201', url: 'https://example.invalid/old.m3u8' }); await settleScreen();
  const player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  assert.match(player.props.src, /new\.m3u8$/);
  assert.equal(releases.length, 0, 'replay cannot issue a target-wide release');
 } finally { screen.close(); }
 assert.deepEqual(releases, [['7', '202']]);
});

test('standalone video expired heartbeat renews once, while a revoked grant cannot steal a replacement', async () => {
 let acquisitions = 0, mode = 'expired';
 const ds = { cachedVideos: () => [{ id: '7', title: 'synthetic' }], listVideos: async () => [],
  videoPlayback: async () => ({ grantId: String(++acquisitions), url: `https://example.invalid/${acquisitions}.m3u8` }),
  heartbeatVideoPlayback: async () => {
   if (mode === 'revoked') throw Object.assign(new Error('已撤销，重新打开'), { status: 403 });
   return { renew: true };
  }, releaseVideoPlayback: async () => undefined, releaseVideoPlaybackBeacon: () => undefined,
 };
 const screen = await screenHarness('../web/src/screens/VideoScreen.tsx', {}, { '../lib/dataSource': { dataSource: ds }, '../lib/useBeforeUnload': { useBeforeUnload: () => undefined } });
 const props = { videoId: '7', account: { id: 'acct' }, nav: {}, current: 'home' };
 try {
  screen.render('VideoScreen', props); await settleScreen();
  let player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  player.props.onPlaybackState({ playing: true }); await settleScreen();
  assert.equal(acquisitions, 2);
  player = nodes(screen.render('VideoScreen', props)).find(node => node.type === 'VideoPlayer');
  mode = 'revoked'; player.props.onAuthExpired(); await settleScreen();
  assert.equal(acquisitions, 2, 'revocation is terminal rather than automatically reclaiming the target');
  assert.equal(nodes(screen.render('VideoScreen', props)).some(node => node.type === 'VideoPlayer'), false);
 } finally { screen.close(); }
});

test('player preserves exact position and prior playing intent across signed-source refresh', async () => {
 const source = read('../web/src/components/VideoPlayer.tsx');
 const ast = ts.createSourceFile('VideoPlayer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
 let metadata = '';
 function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'onLoadedMetadata') metadata = node.initializer!.getText(ast);
  ts.forEachChild(node, visit);
 }
 visit(ast); assert.ok(metadata);
 const js = ts.transpileModule(`const callback = ${metadata};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
 let plays = 0;
 const media = { currentTime: 0, duration: 100, play: () => { plays++; return Promise.resolve(); } };
 const intent = { current: true };
 const callback = new Function('video', 'setDuration', 'getResumePosition', 'readSaved', 'resumeAfterRefresh', 'syncState', `${js}; return callback;`)(media, () => undefined, (saved: number) => saved, () => 42.37, intent, () => undefined);
 callback(); assert.equal(media.currentTime, 42.37); assert.equal(plays, 1); assert.equal(intent.current, false);
 callback(); assert.equal(plays, 1, 'a paused refresh must not force playback');
 const refreshBranch = source.slice(source.indexOf('if (looksLikeAuth)'), source.indexOf('// 真的只是网络抖动'));
 assert.match(refreshBranch, /saveLocal\(true, video\)/);
 assert.match(refreshBranch, /resumeAfterRefresh\.current = !video\.paused/);
 const cleanupStart = source.lastIndexOf('    return () => {', source.indexOf('// ERROR分支'));
 const cleanupEnd = source.indexOf('  }, [src, drmAuthToken', cleanupStart);
 assert.ok(cleanupStart >= 0 && cleanupEnd > cleanupStart);
 const cleanupJs = ts.transpileModule(`function setup() { ${source.slice(cleanupStart, cleanupEnd)} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
 let saves = 0;
 const cleanup = new Function('hlsRef', 'saveLocal', 'video', 'resumeAfterRefresh', `${cleanupJs}; return setup();`)({ current: null }, () => { saves++; }, { currentTime: 0, paused: true }, intent);
 cleanup(); assert.equal(saves, 0, 'destroyed hls cleanup cannot overwrite the saved position with a reset media time');
});
