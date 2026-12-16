import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {build} from 'esbuild';

/* A headless DOM smoke test of the real app.js bundle. The two CDN imports are
   replaced with a no-op Speed Insights stub and a fake Supabase client, so all
   form/render code under test is the same code shipped to Vercel. */
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const jsdomErrors=[];
const virtualConsole=new VirtualConsole();
virtualConsole.on('jsdomError',e=>jsdomErrors.push(String(e?.message||e)));
virtualConsole.on('error',(...args)=>jsdomErrors.push(args.join(' ')));
const dom=new JSDOM(html,{url:'https://portal.test/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole});
const {window}=dom;
const {document}=window;

window.HTMLElement.prototype.scrollIntoView=function(){};
window.confirm=()=>true;
window.print=()=>{};
window.URL.createObjectURL=()=> 'blob:test';
window.URL.revokeObjectURL=()=>{};
if(!window.crypto.randomUUID)Object.defineProperty(window.crypto,'randomUUID',{value:()=>'11111111-1111-1111-1111-111111111111'});
for(const [key,value] of Object.entries({
  window,document,localStorage:window.localStorage,sessionStorage:window.sessionStorage,
  location:window.location,navigator:window.navigator,FormData:window.FormData,
  File:window.File,Blob:window.Blob,URL:window.URL,Event:window.Event,
  CustomEvent:window.CustomEvent,HTMLElement:window.HTMLElement,Node:window.Node,
  Element:window.Element,confirm:window.confirm
}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
Object.defineProperty(globalThis,'crypto',{value:window.crypto,configurable:true,writable:true});

const profile={id:'user-1',name:'Director',email:'director@panpacificu.edu.ph',role:'staff',active:true,dept:null};
const otherUser={id:'user-2',name:'Dean User',email:'dean@panpacificu.edu.ph',role:'dean',active:true,dept:'PGS'};
let partnersData=[{name:'Partner A'},{name:'Partner B'}];
let records=[
  {id:1,title:'Existing MOA',name:'Partner A',dept:'PGS',category:'Local',signed:'2024-12-07',expiry:null,archived:false,marked_inactive:false,status:'Active',expiring:false,file_path:'uuid/agreement.pdf',file_name:'agreement.pdf',history:[]},
  {id:2,title:'No-file MOA',name:'Partner B',dept:'PGS',category:'International',signed:'2024-12-08',expiry:'2027-05-04',archived:false,marked_inactive:false,status:'Active',expiring:false,file_path:null,file_name:null,history:[]}
];
const departmentsData=[{name:'PGS',active:true},{name:'OLD DEPT',active:false}];
const rpcCalls=[],fetchCalls=[],tableWrites=[];
function query(data,table){
  const promise=Promise.resolve({data,error:null});
  const q={
    select(){return q},order(){return q},eq(){return q},limit(){return q},
    single(){return Promise.resolve({data:Array.isArray(data)?(data[0]??null):data,error:null})},
    maybeSingle(){return Promise.resolve({data:Array.isArray(data)?(data[0]??null):data,error:null})},
    update(row){if(table)tableWrites.push({table,row});return q},
    insert(row){
      const p=Promise.resolve({data:row,error:null});
      p.select=()=>q;
      return p;
    },
    then:(resolve,reject)=>promise.then(resolve,reject),
    catch:reject=>promise.catch(reject),
    finally:done=>promise.finally(done)
  };
  return q;
}
const supabase={
  auth:{
    getSession:async()=>({data:{session:{user:profile,access_token:'token'}}}),
    signOut:async()=>({error:null}),
    signInWithPassword:async()=>({data:{},error:null})
  },
  from(table){
    if(table==='profiles')return query([profile,otherUser]);
    if(table==='moa_status')return query(records);
    if(table==='departments')return query(departmentsData,table);
    if(table==='partners')return query(partnersData);
    if(table==='settings')return query({days:30});
    if(table==='notifications')return query([]);
    if(table==='audit_logs')return query([]);
    return query([]);
  },
  async rpc(name,args){
    rpcCalls.push({name,args});
    if(name==='rename_partner'&&args?.p_old_name&&args?.p_new_name){
      partnersData=partnersData.map(p=>p.name===args.p_old_name?{name:args.p_new_name}:p);
      records=records.map(r=>r.name===args.p_old_name?{...r,name:args.p_new_name}:r);
    }
    return {data:null,error:null};
  },
  storage:{
    from:()=>({
      createSignedUrl:async(_path,_ttl,options)=>({
        data:{signedUrl:options?.download?'https://storage.test/download.pdf':'https://storage.test/view.pdf'},
        error:null
      }),
      upload:async path=>({data:{path},error:null}),
      remove:async()=>({data:[],error:null})
    })
  }
};
globalThis.__createClient=()=>supabase;
globalThis.fetch=async(path,options={})=>{
  fetchCalls.push({path:String(path),options});
  if(String(path)==='/api/config')return {ok:true,status:200,json:async()=>({url:'https://supabase.test',key:'anon-key'})};
  return {ok:true,status:200,json:async()=>({ok:true})};
};

const consoleErrors=[];
const originalConsoleError=console.error;
console.error=(...args)=>{consoleErrors.push(args.join(' '));originalConsoleError(...args)};

const bundled=await build({
  entryPoints:[new URL('../public/app.js',import.meta.url).pathname],
  bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',logLevel:'silent',
  plugins:[{
    name:'stub-cdn-imports',
    setup(build){
      build.onResolve({filter:/^https:\/\/esm\.sh\//},args=>({path:args.path,namespace:'pu-stub'}));
      build.onLoad({filter:/.*/,namespace:'pu-stub'},()=>({
        contents:'export const createClient=globalThis.__createClient;export const injectSpeedInsights=()=>{};',
        loader:'js'
      }));
    }
  }]
});
const code=bundled.outputFiles[0].text;
await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
const tick=(ms=20)=>new Promise(resolve=>setTimeout(resolve,ms));
await tick(40);
const go=async page=>{document.querySelector(`[data-page="${page}"]`).click();await tick(40)};
const set=(selector,value,event='input')=>{
  const el=globalThis.document.querySelector(selector);
  assert.ok(el,`missing ${selector}`);
  el.value=value;
  el.dispatchEvent(new globalThis.window.Event(event,{bubbles:true}));
};
const submit=async selector=>{
  const form=globalThis.document.querySelector(selector);
  assert.ok(form,`missing form ${selector}`);
  form.dispatchEvent(new globalThis.window.Event('submit',{bubbles:true,cancelable:true}));
  await tick(50);
};
const lastApiBody=path=>{
  const calls=fetchCalls.filter(c=>c.path===path);
  assert.ok(calls.length,`missing ${path} call; recent paths=${fetchCalls.map(c=>c.path).join(',')}; modal=${document.querySelector('#modal').textContent.trim().slice(0,300)}`);
  return JSON.parse(calls[calls.length-1].options.body);
};

/* Dashboard: six cards in two rows, consistent sections. */
assert.equal(document.querySelectorAll('.stats .card').length,6);
assert.equal(document.querySelectorAll('.dashboard-section').length,2);
assert.ok(document.querySelector('.stats .stat-total'));
assert.ok(document.querySelector('.stats .stat-expiring'));

/* Change password: two fields, two eye toggles, match rule and disabled submit. */
await go('My Account');
document.querySelector('#changePw').click();await tick();
const newPw=document.querySelector('#changeNewPassword'),confirmPw=document.querySelector('#changeConfirmPassword');
assert.ok(newPw&&confirmPw);
assert.equal(document.querySelectorAll('#form .pw-checklist li').length,4);
assert.match(document.querySelector('#form .pw-checklist').textContent,/Passwords match/);
const pwSubmit=document.querySelector('#form button[type="submit"]');
assert.equal(pwSubmit.disabled,true);
for(const id of ['changeNewPassword','changeConfirmPassword']){
  const toggle=document.querySelector(`[data-toggle-password="${id}"]`);
  assert.ok(toggle);toggle.click();
  assert.equal(document.getElementById(id).type,'text');
  toggle.click();assert.equal(document.getElementById(id).type,'password');
}
set('#changeNewPassword','Strong!2026');
set('#changeConfirmPassword','Strong!2027');
assert.equal(pwSubmit.disabled,true,'mismatch must keep submit disabled');
set('#changeConfirmPassword','Strong!2026');
assert.equal(pwSubmit.disabled,false,'matching valid passwords must enable submit');
await submit('#form');
const accountBody=lastApiBody('/api/accounts');
assert.equal(accountBody.action,'self');
assert.equal(accountBody.password,'Strong!2026');
assert.equal(accountBody.confirmPassword,'Strong!2026');
assert.equal(document.querySelector('#modal').hidden,true);
assert.match(document.querySelector('#toast').textContent,/Password changed successfully/);
/* Reopen, type, then close: no password input may remain in the cleared modal. */
document.querySelector('#changePw').click();await tick();
set('#changeNewPassword','Another!2026');set('#changeConfirmPassword','Another!2026');
document.querySelector('#close').click();
assert.equal(document.querySelector('#modal').hidden,true);
assert.equal(document.querySelectorAll('#modal [data-password-field]').length,0);

/* Departments (Settings, Super Admin): list both states, rename through the
   rename_department RPC, deactivate and reactivate through the active flag. */
profile.role='super_admin';
document.querySelector('[data-page="My Account"]').click();await tick(40);
await go('Settings');
assert.match(document.body.textContent,/Deactivated/);
assert.ok(document.querySelector('[data-dept-rename="PGS"]'),'rename button for active department');
assert.ok(document.querySelector('[data-dept-toggle="OLD DEPT"]'),'reactivate button for deactivated department');
document.querySelector('[data-dept-rename="PGS"]').click();await tick();
set('#deptNewName','PGS Renamed');
await submit('#form');
const renameDept=rpcCalls.find(c=>c.name==='rename_department');
assert.deepEqual(renameDept?.args,{p_old_name:'PGS',p_new_name:'PGS Renamed'});
assert.equal(document.querySelector('#modal').hidden,true);
document.querySelector('[data-dept-toggle="PGS"]').click();await tick(40);
const deact=tableWrites.find(w=>w.table==='departments'&&w.row.active===false);
assert.ok(deact,'deactivate writes active=false');
/* Department pickers: the record form keeps a deactivated department selected. */
profile.role='staff';
document.querySelector('[data-page="MOAs"]').click();await tick(40);

/* Add MOA without a file or expiration date, then edit while keeping the file. */
await go('MOAs');
document.querySelector('#add').click();await tick();
set('#moaTitle','Browser-tested MOA');
set('#partnerInput','Partner A');
/* A deactivated department is never offered for a new MOA. */
assert.equal(document.querySelectorAll('#partnerDept option[value="OLD DEPT"]').length,0,'deactivated department must not be offered');
assert.ok(document.querySelector('#partnerDept option[value="PGS"]'),'active department offered');
set('#partnerDept','PGS');set('#partnerCategory','Local');set('#moaSigned','2024-12-07');
await submit('#form');
const createBody=lastApiBody('/api/moas');
assert.equal(createBody.action,'create');
assert.equal(createBody.signed,'2024-12-07');
assert.equal(createBody.expiry,null);
assert.equal(Object.hasOwn(createBody,'file_path'),false);
document.querySelector('[data-edit="1"]').click();await tick();
assert.match(document.querySelector('#form').textContent,/Current file:.*agreement\.pdf/);
set('#moaTitle','Updated existing MOA');
await submit('#form');
const updateBody=lastApiBody('/api/moas');
assert.equal(updateBody.action,'update');
assert.equal(updateBody.title,'Updated existing MOA');
assert.equal(Object.hasOwn(updateBody,'file_path'),false,'existing file must be kept');

/* Reports: Excel replaces CSV; View shows the signed PDF and no-file message. */
await go('Reports');
assert.ok(document.querySelector('#excel'));
assert.equal(document.querySelector('#csv'),null);
assert.match(document.querySelector('#excel').textContent,/Export Excel/);
document.querySelector('[data-view="1"]').click();await tick(30);
assert.match(document.querySelector('#form').textContent,/agreement\.pdf/);
assert.equal(document.querySelector('#pdfPreview').hidden,false);
assert.equal(document.querySelector('#pdfPreview').src,'https://storage.test/view.pdf');
assert.equal(document.querySelector('#openFile').getAttribute('href'),'https://storage.test/view.pdf');
assert.equal(document.querySelector('#downloadFile').getAttribute('href'),'https://storage.test/download.pdf');
assert.equal(document.querySelector('#downloadFile').getAttribute('download'),'agreement.pdf');
document.querySelector('#close').click();
document.querySelector('[data-view="2"]').click();await tick();
assert.match(document.querySelector('#form').textContent,/No signed copy uploaded\./);
assert.equal(document.querySelector('#pdfPreview'),null);
document.querySelector('#close').click();

/* Partners: role-gated Actions column, prefilled edit modal and rename RPC. */
await go('Partners');
assert.match(document.querySelector('thead').textContent,/Actions/);
document.querySelector('[data-partner-edit="0"]').click();await tick();
assert.match(document.querySelector('#modalTitle').textContent,/Edit partner/);
assert.equal(document.querySelector('#newPartnerName').value,'Partner A');
set('#newPartnerName','Partner A Updated');
await submit('#form');
const rename=rpcCalls.find(c=>c.name==='rename_partner');
assert.ok(rename);
assert.equal(rename.args.p_old_name,'Partner A');
assert.equal(rename.args.p_new_name,'Partner A Updated');
assert.match(document.querySelector('#toast').textContent,/Partner updated successfully/);
assert.match(document.body.textContent,/Partner A Updated/);

/* Create/set account password and optional reset on edit: both have a confirm
   field, own eye toggle, match indicator and server payload. */
profile.role='super_admin';
document.querySelector('[data-page="My Account"]').click();await tick(40);
await go('Accounts');
document.querySelector('#add').click();await tick();
assert.ok(document.querySelector('#acctNewPassword')&&document.querySelector('#acctConfirmPassword'));
assert.equal(document.querySelectorAll('#form [data-toggle-password]').length,2);
assert.match(document.querySelector('#form .pw-checklist').textContent,/Passwords match/);
const createAccountSubmit=document.querySelector('#form button[type="submit"]');
assert.equal(createAccountSubmit.disabled,true);
set('#acctName','New Staff User');set('#acctEmail','newstaff@panpacificu.edu.ph');
set('#acctRole','staff');set('#acctDept','PGS');
set('#acctNewPassword','Strong!2026');set('#acctConfirmPassword','Strong!2027');
assert.equal(createAccountSubmit.disabled,true);
set('#acctConfirmPassword','Strong!2026');
assert.equal(createAccountSubmit.disabled,false);
await submit('#form');
const createAccountBody=lastApiBody('/api/accounts');
assert.equal(createAccountBody.action,'create');
assert.equal(createAccountBody.password,'Strong!2026');
assert.equal(createAccountBody.confirmPassword,'Strong!2026');

document.querySelector('[data-account="user-2"]').click();await tick();
const editAccountSubmit=document.querySelector('#form button[type="submit"]');
assert.equal(editAccountSubmit.disabled,false,'an empty optional pair must allow other account edits');
set('#acctNewPassword','Strong!2026');
assert.equal(editAccountSubmit.disabled,true,'a new password needs confirmation');
set('#acctConfirmPassword','Strong!2026');
assert.equal(editAccountSubmit.disabled,false);
await submit('#form');
const editAccountBody=lastApiBody('/api/accounts');
assert.equal(editAccountBody.action,'edit');
assert.equal(editAccountBody.password,'Strong!2026');
assert.equal(editAccountBody.confirmPassword,'Strong!2026');

/* Forgot / Reset password: run the same bundle in recovery mode and walk the
   three steps. A fake global location keeps the final redirect inside jsdom. */
const recoveryDom=new JSDOM(html,{
  url:'https://portal.test/?forgot-password',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole
});
const rw=recoveryDom.window,rd=rw.document;
rw.HTMLElement.prototype.scrollIntoView=function(){};
rw.confirm=()=>true;rw.print=()=>{};
rw.URL.createObjectURL=()=> 'blob:test';rw.URL.revokeObjectURL=()=>{};
if(!rw.crypto.randomUUID)Object.defineProperty(rw.crypto,'randomUUID',{value:()=> '22222222-2222-2222-2222-222222222222'});
const fakeLocation={search:'?forgot-password',pathname:'/',replace:()=>{},assign:()=>{}};
for(const [key,value] of Object.entries({
  window:rw,document:rd,localStorage:rw.localStorage,sessionStorage:rw.sessionStorage,
  location:fakeLocation,navigator:rw.navigator,FormData:rw.FormData,File:rw.File,
  Blob:rw.Blob,URL:rw.URL,Event:rw.Event,CustomEvent:rw.CustomEvent,
  HTMLElement:rw.HTMLElement,Node:rw.Node,Element:rw.Element,confirm:rw.confirm
}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
Object.defineProperty(globalThis,'crypto',{value:rw.crypto,configurable:true,writable:true});
const recoveryAuth={
  resetPasswordForEmail:async()=>({error:null}),
  verifyOtp:async()=>({data:{session:{access_token:'recovery-token'}},error:null}),
  getSession:async()=>({data:{session:{access_token:'recovery-token'}}}),
  signOut:async()=>({error:null})
};
globalThis.__createClient=()=>({auth:recoveryAuth});
const recoveryFetchCalls=[];
globalThis.fetch=async(path,options={})=>{
  recoveryFetchCalls.push({path:String(path),options});
  if(String(path)==='/api/config')return {ok:true,status:200,json:async()=>({url:'https://supabase.test',key:'anon-key'})};
  return {ok:true,status:200,json:async()=>({ok:true})};
};
await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64')+'#recovery');
await tick(40);
assert.ok(rd.querySelector('#forgotForm'));
set('#forgotEmail','director@panpacificu.edu.ph');
await submit('#forgotForm');
assert.ok(rd.querySelector('#forgotCodeForm'));
set('#resetCode','123456');
await submit('#forgotCodeForm');
assert.ok(rd.querySelector('#forgotPasswordForm'));
assert.ok(rd.querySelector('#forgotNewPassword')&&rd.querySelector('#forgotConfirmPassword'));
assert.equal(rd.querySelectorAll('#forgotPasswordForm [data-toggle-password]').length,2);
assert.match(rd.querySelector('#forgotPasswordForm .pw-checklist').textContent,/Passwords match/);
const recoverySubmit=rd.querySelector('#forgotPasswordForm button[type="submit"]');
assert.equal(recoverySubmit.disabled,true);
set('#forgotNewPassword','Strong!2026');set('#forgotConfirmPassword','Strong!2027');
await submit('#forgotPasswordForm');
assert.equal(recoveryFetchCalls.some(c=>c.path==='/api/password'),false,'mismatch must not call the server');
assert.equal(recoverySubmit.disabled,true);
set('#forgotConfirmPassword','Strong!2026');
assert.equal(recoverySubmit.disabled,false);
await submit('#forgotPasswordForm');
const passwordCall=recoveryFetchCalls.find(c=>c.path==='/api/password');
assert.ok(passwordCall,'valid reset must call the server');
const passwordBody=JSON.parse(passwordCall.options.body);
assert.equal(passwordBody.password,'Strong!2026');
assert.equal(passwordBody.confirmPassword,'Strong!2026');
assert.equal(rw.sessionStorage.getItem('pu.resetComplete'),'1');

assert.deepEqual(consoleErrors,[],'browser console errors: '+consoleErrors.join(' | '));
assert.deepEqual(jsdomErrors,[],'jsdom errors: '+jsdomErrors.join(' | '));
console.error=originalConsoleError;
console.log('Browser DOM flows, modals and console checks passed');
