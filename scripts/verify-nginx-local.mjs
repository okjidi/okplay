/** Validate the actual vhost template with only environment paths/ports adapted to Windows TEMP. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';

if(process.env.OKPLAY_RUN_ISOLATED_RUNTIME!=='1') {console.log('Set OKPLAY_RUN_ISOLATED_RUNTIME=1 for TEMP-only Nginx validation.');process.exit(0);}
const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const temp=await mkdtemp(join(tmpdir(),'okplay-nginx-verification-'));
const forward=(p)=>p.replaceAll('\\','/');
const nginxRoot=join(tmpdir(),'okplay-verification-tools','nginx-1.30.6');
const nginx=join(nginxRoot,'nginx.exe');
const openssl='C:/Program Files/Git/usr/bin/openssl.exe';
await mkdir(join(temp,'logs'));await mkdir(join(temp,'web'));
await mkdir(join(temp,'temp'));
await writeFile(join(temp,'empty.conf'),'');
await writeFile(join(temp,'web','index.html'),'local test');
await writeFile(join(temp,'admin.htpasswd'),'');
execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-keyout',join(temp,'test.key'),'-out',join(temp,'test.pem')],{windowsHide:true,stdio:'ignore'});
let source=await readFile(join(root,'server','deploy','nginx-learn.okyolo.com.conf'),'utf8');
source=source.replace(/^\s*include\s+[^;]+;/gm,`    include ${forward(join(temp,'empty.conf'))};`)
 .replaceAll('/opt/okplay/web-dist',forward(join(temp,'web')))
 .replaceAll('/opt/okplay/admin.htpasswd',forward(join(temp,'admin.htpasswd')))
 .replaceAll('/www/wwwlogs/learn.okyolo.com.log',forward(join(temp,'logs','access.log')))
 .replaceAll('/www/wwwlogs/learn.okyolo.com.error.log',forward(join(temp,'logs','error.log')))
 .replaceAll('/www/server/panel/vhost/cert/learn.okyolo.com/fullchain.pem',forward(join(temp,'test.pem')))
 .replaceAll('/www/server/panel/vhost/cert/learn.okyolo.com/privkey.pem',forward(join(temp,'test.key')))
 .replaceAll('/dev/null',forward(join(temp,'logs','sensitive-errors.log')))
 .replaceAll('listen 80;','listen 127.0.0.1:55495;')
 .replaceAll('listen 443 ssl;','listen 127.0.0.1:55496 ssl;')
 .replaceAll('proxy_pass http://127.0.0.1:3002;','proxy_pass http://127.0.0.1:55497;');
await writeFile(join(temp,'vhost.conf'),source);
const config=join(temp,'nginx.conf');
await writeFile(config,`worker_processes 1;\npid ${forward(join(temp,'nginx.pid'))};\nerror_log ${forward(join(temp,'logs','bootstrap.log'))};\nevents { worker_connections 128; }\nhttp { include ${forward(join(nginxRoot,'conf','mime.types'))}; include ${forward(join(temp,'vhost.conf'))}; }\n`);
const args=['-p',forward(temp)+'/', '-c',forward(config)];
const syntax=execFileSync(nginx,['-t',...args],{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']});
const backend=http.createServer((request,response)=>{
 if(request.url.includes('force_upstream_error')) return request.socket.destroy();
 response.writeHead(401,{'Content-Type':'application/json','x-request-id':'fake-request-id'});response.end('{"code":"UNAUTHORIZED"}');
});
await new Promise((done)=>backend.listen(55497,'127.0.0.1',done));
const child=spawn(nginx,args,{windowsHide:true,stdio:'ignore'});
const get=(path,tls=true)=>new Promise((done,reject)=>{
 const req=(tls?https:http).get({hostname:'127.0.0.1',port:tls?55496:55495,path,rejectUnauthorized:false,timeout:5000},response=>{response.resume();response.on('end',()=>done(response.statusCode));});
 req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('test request timeout')));
});
try{
 let ready=false;
 for(let i=0;i<30;i++){try{await get('/api/health');ready=true;break;}catch{await new Promise(done=>setTimeout(done,100));}}
 assert.equal(ready,true);
 const marker='SYNTHETIC_SECRET_MUST_NOT_BE_LOGGED';
 assert.equal(await get(`/kds/api/v1/keys?DrmAuthToken=${marker}&mpt=${marker}`),401);
 assert.equal(await get(`/api/mp/hls/7?t=${marker}&force_upstream_error=1`),502);
 assert.equal(await get(`/kds/api/v1/keys?mpt=${marker}`,false),301);
 execFileSync(nginx,['-s','quit',...args],{windowsHide:true,stdio:'ignore'});
 await new Promise(done=>setTimeout(done,700));
 const logs=await Promise.all((await readdir(join(temp,'logs'))).map(name=>readFile(join(temp,'logs',name),'utf8')));
 assert.equal(logs.some(text=>text.includes(marker)),false);
 const access=await readFile(join(temp,'logs','access.log'),'utf8');
 assert.match(access, /\/kds\/api\/v1\/keys/);
 for(const line of access.trim().split('\n')) JSON.parse(line);
 const result={syntax:'pass',requests:[401,502,301],credentialMarkerInLogs:false,environmentAdaptations:['Windows file paths','loopback ports','temporary self-signed certificate','empty panel includes','Windows null-log file']};
 const out=join(root,'docs','verification-2026-11-05');await mkdir(out,{recursive:true});await writeFile(join(out,'nginx-results.json'),JSON.stringify(result,null,2));
 console.log('PASS native nginx -t and credential-free access/error logs for 401, 502 and redirect');
}finally{
 try{execFileSync(nginx,['-s','quit',...args],{windowsHide:true,stdio:'ignore'});}catch{}
 child.unref();await new Promise(done=>backend.close(done));
}
