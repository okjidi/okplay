const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'..','app','app.js'),'utf8');
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
function harness({request=async()=>({}),stopPlayback=async()=>{}}={}){
 let now=1000000,installs=0,downloads=0;
 const timers=[];
 const modal={open:false,register:false,payment:false,classList:{contains:kind=>kind==='register-modal'&&modal.register},querySelector:()=>modal.payment?{}:null};
 const prefix=source.slice(source.indexOf("'use strict';")+13,source.indexOf('const pages='));
 const gateStart=source.indexOf('function automaticInstallIdle()');
 const silentStart=source.indexOf('async function silentAutoUpdate()');
 const gate=gateStart<0?'':source.slice(gateStart,silentStart);
 const silent=source.slice(silentStart,source.indexOf('window.desktop.onUpdateProgress',silentStart));
 const context={modal,document:{querySelector:()=>modal.payment?{}:null},media:null,paymentCreating:false,payPollAbort:null,loginBusy:false,authSubmitting:false,
  window:{okplayApi:{request},desktop:{autoUpdate:async()=>true,downloadUpdate:async()=>{downloads++;return 'ready';},installUpdate:async()=>{installs++;return false;}}},
  Date:{now:()=>now},setTimeout:done=>{timers.push(done);},stopPlayback,stopPaymentPolling:()=>{}};
 vm.runInNewContext(`${prefix}\n${gate}\n${silent}\nglobalThis.subject={api,idle:typeof automaticInstallIdle==='function'?automaticInstallIdle:null,run:silentAutoUpdate};`,context);
 return {context,modal,subject:context.subject,tick:async()=>{now+=15000;timers.shift()?.();await settle();},installs:()=>installs,downloads:()=>downloads};
}
test('automatic installation waits for registration modal and for SMS/register/payment requests after modal closes',async()=>{
 const pending=[];
 const h=harness({request:()=>new Promise(resolve=>pending.push(resolve))});
 assert.equal(typeof h.subject.idle,'function');
 assert.equal(h.subject.idle(),true);
 h.modal.open=true;h.modal.register=true;assert.equal(h.subject.idle(),false);
 h.modal.open=false;
 const sms=h.subject.api('/auth/sms-code',{method:'POST'}),register=h.subject.api('/auth/register',{method:'POST'}),payment=h.subject.api('/pay/orders/order/close',{method:'POST'});
 assert.equal(h.subject.idle(),false);
 pending[0]({});pending[1]({});await Promise.all([sms,register]);assert.equal(h.subject.idle(),false);
 pending[2]({});await payment;assert.equal(h.subject.idle(),true);
});
test('registration blocks both the silent download and automatic installation until closed',async()=>{
 const h=harness();h.modal.open=true;h.modal.register=true;
 const done=h.subject.run();await settle();
 for(let i=0;i<12;i++)await h.tick();
 assert.equal(h.downloads(),0);
 assert.equal(h.installs(),0);
 h.modal.open=false;
 for(let i=0;i<10;i++)await h.tick();
 await done;assert.equal(h.downloads(),1);assert.equal(h.installs(),1);
});
test('password recovery requests keep automatic installation blocked even after the dialog closes',async()=>{
 const pending=[];
 const h=harness({request:()=>new Promise(resolve=>pending.push(resolve))});
 const send=h.subject.api('/auth/password-code',{method:'POST'});
 const reset=h.subject.api('/auth/password-reset',{method:'POST'});
 assert.equal(h.subject.idle(),false);
 pending[0]({});await send;
 assert.equal(h.subject.idle(),false);
 pending[1]({});await reset;
 assert.equal(h.subject.idle(),true);
});
test('automatic installer rechecks busy state after async cleanup and does not install across a last-moment registration',async()=>{
 let finishCleanup,cleanups=0;
 const h=harness({stopPlayback:()=>{cleanups++;return new Promise(resolve=>{finishCleanup=resolve;});}});
 const done=h.subject.run();await settle();
 for(let i=0;i<9;i++)await h.tick();
 assert.equal(cleanups,1);
 h.modal.open=true;h.modal.register=true;finishCleanup();await settle();
 assert.equal(h.installs(),0);
 for(let i=0;i<4;i++)await h.tick();assert.equal(h.installs(),0);
 h.modal.open=false;
 for(let i=0;i<10;i++)await h.tick();
 assert.equal(cleanups,2);finishCleanup();await done;assert.equal(h.installs(),1);
});
test('failed critical requests release their busy reservation and committed auto-install rejects new critical work',async()=>{
 let rejectRequest,finishInstall;
 const h=harness({request:()=>new Promise((_resolve,reject)=>{rejectRequest=reject;})});
 assert.equal(typeof h.subject.idle,'function');
 const pending=h.subject.api('/auth/register',{method:'POST'});
 const rejected=assert.rejects(pending);rejectRequest(Error('synthetic failure'));await rejected;
 assert.equal(h.subject.idle(),true);
 h.context.window.desktop.installUpdate=()=>new Promise(resolve=>{finishInstall=resolve;});
 const done=h.subject.run();await settle();for(let i=0;i<9;i++)await h.tick();
 assert.equal(typeof finishInstall,'function');
 await assert.rejects(h.subject.api('/pay/orders',{method:'POST'}));
 finishInstall(false);await done;assert.equal(h.subject.idle(),true);
});
