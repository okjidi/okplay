/** Explicit local-only acceptance. No .env, production URLs or existing browser profiles. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

if (process.env.OKPLAY_RUN_ISOLATED_RUNTIME !== '1') {
  console.log('Set OKPLAY_RUN_ISOLATED_RUNTIME=1 with the disposable loopback PostgreSQL on port 55493.');
  process.exit(0);
}
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const artifactDir = join(root, 'docs', 'verification-2026-11-05');
await mkdir(artifactDir, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'okplay-ui-verification-'));
const base = 'http://127.0.0.1:55494';
const requireServer = createRequire(join(root, 'server', 'package.json'));
const pg = requireServer('pg');
const dbName = `okplay_test_ui_${Date.now()}`;
const control = new pg.Client({ connectionString: 'postgres://okplay_test@127.0.0.1:55493/postgres' });
await control.connect();
await control.query(`CREATE DATABASE ${dbName}`);
await control.end();
// Override every relevant source of identity/upstream configuration with synthetic values.
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: `postgres://okplay_test@127.0.0.1:55493/${dbName}`,
  MAINTENANCE_DATABASE_URL: `postgres://okplay_test@127.0.0.1:55493/${dbName}`,
  PUBLIC_ORIGIN: base, LOG_LEVEL: 'error', PLAYBACK_STUB_URL: `${base}/fixtures/stream.m3u8`,
  VOLCENGINE_ACCESS_KEY_ID: '', VOLCENGINE_SECRET_ACCESS_KEY: '',
  CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64), UPLOADS_DIR: join(temp, 'uploads'),
});
const source = (rel) => pathToFileURL(join(root, 'server', 'src', rel)).href;
const { migrate } = await import(source('db/migrate.ts'));
const { query, closePool } = await import(source('db/pool.ts'));
const { hashPassword } = await import(source('lib/password.ts'));
const password = 'Synthetic-Only-Login-2026';
const assertions = [];
let app; let browser; let electron;
const record = (name) => { assertions.push(name); console.log(`PASS ${name}`); };
try {
  await migrate();
  const hash = await hashPassword(password);
  await query("INSERT INTO accounts(id,username,password_hash,max_devices) VALUES (1,'test-student',$1,2)", [hash]);
  await query("INSERT INTO admin_users(id,username,password_hash,display_name) VALUES (1,'test-admin',$1,'测试管理员')", [hash]);
  await query("INSERT INTO courses(id,slug,title,status,grant_all) VALUES (1,'isolation-course','隔离课程','published',false)");
  const categories=(await query("INSERT INTO course_categories(name) VALUES ('有课分类'),('空分类') RETURNING id")).rows;
  const emptyCategoryId=categories[1].id;
  await query('UPDATE courses SET category_id=$1 WHERE id=1',[categories[0].id]);
  await query("INSERT INTO chapters(id,course_id,title) VALUES (1,1,'测试章节')");
  await query("INSERT INTO lessons(id,chapter_id,title,video_id,video_status,duration_seconds,notes_markdown) VALUES (1,1,'隔离播放课时','synthetic-vid','ready',30,'## 测试笔记\n安全的课堂内容')");
  await query("INSERT INTO lessons(id,chapter_id,title,video_id,video_status,duration_seconds,position) VALUES (2,1,'隔离下一课时','synthetic-vid','ready',30,1)");
  await query('INSERT INTO course_grants(account_id,course_id) VALUES (1,1)');
  await query("INSERT INTO settings(key,value) VALUES ('auth.settings',$1)", [JSON.stringify({ captchaEnabled: false })]);
  const before = (await query('SELECT id,username,password_hash FROM admin_users ORDER BY id')).rows;

  const fixture = join(temp, 'fixtures');
  await mkdir(fixture);
  await writeFile(join(fixture, 'key.bin'), Buffer.from('0123456789abcdef'));
  await writeFile(join(fixture, 'key.info'), `key.bin\n${join(fixture, 'key.bin')}\n`);
  await writeFile(join(fixture, 'graphic.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#24304d"/><text x="60" y="80" fill="white" font-size="30">SYNTHETIC GRAPHIC LOGIN</text></svg>');
  execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','30','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-b:a','64k','-hls_time','3','-hls_playlist_type','vod','-hls_key_info_file',join(fixture,'key.info'),'-hls_segment_filename',join(fixture,'segment%03d.ts'),join(fixture,'stream.m3u8')], { windowsHide: true, timeout: 30000 });
  const { buildServer } = await import(source('http/server.ts'));
  app = await buildServer();
  for (const [file, fn] of [['student','registerStudentRoutes'],['admin','registerAdminRoutes'],['brand','registerBrandRoutes'],['contact','registerContactRoutes'],['mp','registerMpRoutes'],['uploads','registerUploadRoutes']]) {
    const mod = await import(source(`routes/${file}.ts`)); await mod[fn](app);
  }
  const types = { '.js':'application/javascript', '.css':'text/css', '.html':'text/html', '.m3u8':'application/vnd.apple.mpegurl', '.ts':'video/mp2t', '.bin':'application/octet-stream', '.webp':'image/webp', '.ico':'image/x-icon', '.mp4':'video/mp4', '.svg':'image/svg+xml' };
  app.get('/*', async (request, reply) => {
    const path = new URL(request.url, base).pathname;
    let dir, relative;
    if (path.startsWith('/fixtures/')) { dir=fixture; relative=path.slice('/fixtures/'.length); }
    else if (path.startsWith('/admin/')) { dir=join(root,'admin','dist'); relative=path.slice(7)||'index.html'; }
    else { dir=join(root,'web','dist'); relative=path.slice(1)||'index.html'; }
    let file = resolve(dir, relative);
    if (!file.startsWith(resolve(dir) + '\\') && !file.startsWith(resolve(dir) + '/')) return reply.code(404).send();
    if (!existsSync(file)) {
      if (path.startsWith('/api/') || path.startsWith('/fixtures/')) return reply.code(404).send();
      file=join(dir,'index.html');
    }
    return reply.header('Cache-Control','no-store').type(types[extname(file)]||'application/octet-stream').send(await readFile(file));
  });
  await app.listen({ host:'127.0.0.1', port:55494 });
  const playwrightPath = process.env.OKPLAY_TEST_PLAYWRIGHT ?? join(process.env.APPDATA,'npm','node_modules','@playwright','cli','node_modules','playwright','index.mjs');
  const { chromium, _electron } = await import(pathToFileURL(playwrightPath).href);
  browser = await chromium.launch({ executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe', headless:true });
  const context = await browser.newContext();
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return ['127.0.0.1','localhost'].includes(url.hostname) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const login = async (target, username) => {
    await target.locator('input:not([type="password"]):not([type="checkbox"]):not([type="hidden"])').first().fill(username);
    await target.locator('input[type="password"]').first().fill(password);
    await target.getByRole('button',{ name:'登录', exact:true }).click();
  };
  await page.goto(`${base}/admin/`);
  await login(page,'test-admin');
  await page.getByText('测试管理员',{exact:true}).first().waitFor();
  record('admin existing password login and dashboard');
  await page.reload();
  await page.getByText('测试管理员',{exact:true}).first().waitFor();
  record('admin HttpOnly session survives reload');
  for (const [hashRoute,label] of [['accounts','账号管理'],['courses','课程管理'],['progress','学习进度'],['database','备份与还原']]) {
    await page.goto(`${base}/admin/#/${hashRoute}`);
    await page.getByRole('heading',{name:label,exact:true}).first().waitFor();
  }
  record('admin lazy route navigation');
  await page.goto(`${base}/admin/#/courses/1`);
  await page.getByRole('button',{name:'空分类',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'空分类',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'新建课程',exact:true}).click();
  assert.equal(await page.locator('#cc-category').inputValue(),emptyCategoryId);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  record('admin empty-category selection survives course parameter navigation');
  await page.goto(`${base}/admin/#/logs`);
  await page.getByPlaceholder('管理员账号',{exact:true}).fill('no-such-synthetic-admin');
  await page.getByText('没有匹配的日志',{exact:true}).waitFor();
  await page.getByPlaceholder('管理员账号',{exact:true}).fill('test-admin');
  await page.getByRole('cell',{name:'test-admin',exact:true}).first().waitFor();
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await page.getByRole('cell',{name:'test-admin',exact:true}).first().waitFor();
  record('admin filtered read replacement and manual refresh retain usable loading states');
  await page.screenshot({path:join(artifactDir,'admin.png'),fullPage:true});
  const adminMe = await page.evaluate(async()=>({status:(await fetch('/admin/api/auth/me')).status, cookieVisible:document.cookie.includes('okplay_admin=')}));
  assert.equal(adminMe.status,200); assert.equal(adminMe.cookieVisible,false);
  record('admin cookie remains HttpOnly');

  // Verify the optional second login step using only this new synthetic administrator.
  await page.evaluate(async()=>{await fetch('/admin/api/auth/logout',{method:'POST'});});
  const graphic = await import(source('services/adminGraphicPassword.ts'));
  const points=Array.from({length:24},(_,i)=>({id:`P${String(i+1).padStart(2,'0')}`,x:((i%6)+1)/7,y:(Math.floor(i/6)+1)/5}));
  await graphic.saveAdminGraphicConfig({imageUrl:`${base}/fixtures/graphic.svg`,imageAspect:1.5,radius:0.02,minSteps:2,maxSteps:6,points},'test-admin');
  await graphic.setAdminGraphicPassword('1',['P01','P02'],'test-admin');
  await page.goto(`${base}/admin/`);
  await login(page,'test-admin');
  await page.getByRole('button',{name:'完成登录',exact:true}).waitFor();
  assert.equal(await page.evaluate(async()=>(await fetch('/admin/api/auth/me')).status),401);
  await page.getByRole('button',{name:'点位 P01',exact:true}).click();
  await page.getByRole('button',{name:'点位 P02',exact:true}).click();
  await page.getByRole('button',{name:'完成登录',exact:true}).click();
  await page.getByText('测试管理员',{exact:true}).first().waitFor();
  record('admin graphic-password second step preserves half-authentication boundary');
  await page.screenshot({path:join(artifactDir,'admin-after-graphic-login.png'),fullPage:true});

  await page.goto(base);
  await login(page,'test-student');
  await page.getByText('隔离课程',{exact:true}).first().waitFor();
  await page.getByText('隔离课程',{exact:true}).first().click();
  await page.getByRole('button',{name:/隔离播放课时/}).first().click();
  await page.locator('.video-shell').getByRole('button',{name:'播放',exact:true}).first().click();
  await page.waitForFunction(()=>{const v=document.querySelector('.video-shell video');return v?.duration>0 && v.currentTime>1;},{},{timeout:20000});
  record('browser encrypted HLS decoded and played');
  await page.evaluate(async()=>{const v=document.querySelector('.video-shell video');v.playbackRate=4;await v.play();});
  await page.waitForFunction(()=>{const v=document.querySelector('.video-shell video');return v?.playbackRate===4 && v.currentTime>5;},{},{timeout:10000});
  await page.evaluate(()=>document.querySelector('.video-shell video').pause());
  await page.waitForTimeout(500);
  const progress=(await query('SELECT position_seconds FROM lesson_progress WHERE account_id=1 AND lesson_id=1')).rows[0];
  assert.ok(Number(progress?.position_seconds)>0);
  record('4x playback and persisted progress');
  await page.evaluate(async()=>{const v=document.querySelector('.video-shell video');v.playbackRate=1;await v.play();});
  const playingFrom=await page.locator('.video-shell video').evaluate(v=>v.currentTime);
  await page.waitForFunction((from)=>document.querySelector('.video-shell video')?.currentTime>from+2,playingFrom,{timeout:10000});
  const beforeSwitch=await page.locator('.video-shell video').evaluate(v=>v.currentTime);
  await page.screenshot({path:join(artifactDir,'player.png'),fullPage:true});
  const closeRequests=[];
  const captureClose=(request)=>{
    if(request.url().includes('/api/playback/release')){
      const body=request.postDataJSON();
      closeRequests.push({lessonId:body?.lessonId,grantId:body?.grantId,final:body?.finalProgress && {position:body.finalProgress.positionSeconds,duration:body.finalProgress.durationSeconds,sequence:body.finalProgress.reportSequence}});
    }
  };
  page.on('request',captureClose);
  const finalResponse=page.waitForResponse((response)=>{
    if(new URL(response.url()).pathname!=='/api/playback/release')return false;
    const payload=response.request().postDataJSON();
    return payload?.lessonId==='1' && payload.finalProgress;
  });
  await page.getByRole('button',{name:/隔离下一课时/}).first().click();
  let saved;
  try { saved=await finalResponse; }
  catch(error){console.log('Finalization diagnostic',JSON.stringify(closeRequests));throw error;}
  page.off('request',captureClose);
  assert.equal(saved.status(),200);
  await page.waitForFunction(()=>document.querySelector('.chapter-item[aria-current="true"]')?.textContent.includes('隔离下一课时'));
  const finalized=(await query('SELECT position_seconds FROM lesson_progress WHERE account_id=1 AND lesson_id=1')).rows[0];
  assert.ok(Number(finalized.position_seconds)>=beforeSwitch-0.5);
  record('switching lessons finalizes the latest position before releasing the old grant');
  await page.locator('.video-shell video').waitFor();
  const secondRelease=page.waitForResponse((response)=>new URL(response.url()).pathname==='/api/playback/release' && response.request().postDataJSON()?.lessonId==='2');
  await page.getByText('学习中心',{exact:true}).first().click();
  assert.equal((await secondRelease).status(),200);
  await context.close(); // Do not let the intentionally held second lesson occupy the one playback slot.
  const after = (await query('SELECT id,username,password_hash FROM admin_users ORDER BY id')).rows;
  assert.deepEqual(after,before);
  record('admin username/password hashes unchanged');

  const launchElectron = async (origin, suffix) => {
    const profile=join(temp,suffix);await mkdir(profile);
    const wrapper=join(profile,'entry.cjs');
    await writeFile(wrapper,`const {app}=require('electron');app.setPath('appData',${JSON.stringify(profile)});app.setPath('userData',${JSON.stringify(profile)});require(${JSON.stringify(join(root,'dist','main','index.js'))});`);
    return _electron.launch({executablePath:join(root,'node_modules','electron','dist','electron.exe'),args:[wrapper],env:{...process.env,OKPLAY_ORIGIN:origin},timeout:20000});
  };
  electron=await launchElectron(base,'electron-online');
  let win=await electron.firstWindow();
  await login(win,'test-student');
  await win.getByText('隔离课程',{exact:true}).first().waitFor();
  await win.getByText('隔离课程',{exact:true}).first().click();
  await win.getByRole('button',{name:/隔离播放课时/}).first().click();
  await win.locator('.video-shell video').waitFor();
  // Electron can require an explicit user gesture after the asynchronous grant request.
  if(await win.locator('.video-shell video').evaluate((v)=>v.paused)) await win.locator('.video-shell').getByRole('button',{name:'播放',exact:true}).first().click();
  const electronStart=await win.locator('.video-shell video').evaluate(v=>v.currentTime);
  try {
    await win.waitForFunction((from)=>{const v=document.querySelector('.video-shell video');return v?.currentTime>from+1 && v.duration>0;},electronStart,{timeout:20000});
  } catch(error) {
    await win.screenshot({path:join(artifactDir,'electron-playback-diagnostic.png')});
    console.log('Electron playback diagnostic',await win.evaluate(()=>{const v=document.querySelector('.video-shell video');return {paused:v?.paused,ready:v?.readyState,network:v?.networkState,duration:v?.duration,error:v?.error?.message,status:document.querySelector('.player-status')?.textContent};}));
    throw error;
  }
  record('Electron isolated profile login and encrypted HLS playback');
  await win.screenshot({path:join(artifactDir,'electron-player.png')});
  await electron.close();electron=null;
  electron=await launchElectron('http://127.0.0.1:59998','electron-offline');
  win=await electron.firstWindow();
  await win.getByRole('heading',{name:'无法连接 OKPlay 服务'}).waitFor({timeout:10000});
  await win.screenshot({path:join(artifactDir,'electron-offline.png')});
  assert.equal(await win.evaluate(()=>typeof window.okplay?.quit),'function');
  const exit = new Promise((done)=>electron.process().once('exit',done));
  await win.getByRole('button',{name:/退出/}).click().catch(()=>undefined);
  await Promise.race([exit,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Offline quit did not exit')),5000))]);
  electron=null;
  record('Electron exact offline document bridge can quit');
  await writeFile(join(artifactDir,'runtime-results.json'),JSON.stringify({assertions,temporaryDatabase:dbName,productionAccess:false},null,2));
} finally {
  if(electron) await electron.close().catch(()=>undefined);
  if(browser) await browser.close().catch(()=>undefined);
  if(app) await app.close().catch(()=>undefined);
  await closePool();
}
