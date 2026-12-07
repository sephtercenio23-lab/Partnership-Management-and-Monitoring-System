import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import {injectSpeedInsights} from 'https://esm.sh/@vercel/speed-insights@2.1.1';
injectSpeedInsights();
const $=s=>document.querySelector(s), app=$('#app'), modal=$('#modal');
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const roles={dean:'Dean / Department Head',staff:'Authorized Staff',admin:'Admin',super_admin:'Super Admin'};
let s,profile,records=[],departments=[],days=30,page='Dashboard',filter={q:'',dept:'',category:'',status:''},me=null;
const edit=()=>['staff','super_admin'].includes(profile.role), accounts=()=>['admin','super_admin'].includes(profile.role), superUser=()=>profile.role==='super_admin';
const LOGO='pu-logo.png';
const CREST='pu-crest.png';
const brand=()=>`<div class="brand"><img class="logo" src="${LOGO}" alt="Panpacific University" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><span class="mark" hidden>PU</span><div>Panpacific University<small>Partnership Portal</small></div></div>`;
/* Light lockup for dark backgrounds: the full-colour crest stays legible on navy. */
const lockupLight=()=>`<div class="brand lockup"><span class="badge"><img src="${CREST}" alt="" aria-hidden="true"></span><div>Panpacific University<small>Partnership Portal</small></div></div>`;
/* Lockup used on white surfaces and in the app shell. */
const lockup=()=>`<div class="brand lockup"><span class="badge"><img src="${CREST}" alt="" aria-hidden="true"></span><div>Panpacific University<small>Partnership Portal</small></div></div>`;
function notify(msg){const t=$('#toast');t.textContent=msg;t.style.display='block';clearTimeout(notify.timer);notify.timer=setTimeout(()=>t.style.display='none',4500)}
const check=r=>{if(r.error){const e=Error(r.error.message);e.code=r.error.code;e.details=r.error.details;throw e}return r.data};
// Turn Postgres/PostgREST failures into instructions the operator can act on.
function explain(e){const m=String(e?.message||e||''),c=String(e?.code||'');
 if(c==='42501'||/permission denied for (table|relation|schema|sequence)/i.test(m))return{t:'The database is missing its access rules',h:'Your login is correct, but the Supabase project never received the table privileges. Open Supabase → SQL Editor → paste the whole contents of <b>supabase/schema.sql</b> (or <b>supabase/fix-client-permissions.sql</b>) and press Run, then reload this page.'};
 if(c==='42P01'||/relation .* does not exist|Could not find the table/i.test(m))return{t:'The database tables do not exist yet',h:'Open Supabase → SQL Editor, run the whole <b>supabase/schema.sql</b> file once, then reload this page.'};
 if(c==='PGRST116'||/0 rows|multiple \(or no\) rows|Cannot coerce the result/i.test(m)){const f=profileFix();return{t:'This account has no profile',h:f.h,sql:f.sql}}
 if(/failed to fetch|networkerror|load failed/i.test(m))return{t:'Cannot reach the database',h:'Check your internet connection and verify <b>SUPABASE_URL</b> and <b>SUPABASE_PUBLISHABLE_KEY</b> are set in Vercel, then redeploy.'};
 if(/Missing Supabase environment variables/i.test(m))return{t:'Vercel is missing the Supabase keys',h:'In Vercel → Project → Settings → Environment Variables add <b>SUPABASE_URL</b>, <b>SUPABASE_PUBLISHABLE_KEY</b> and <b>SUPABASE_SECRET_KEY</b>, then redeploy (Production).'};
 if(/Invalid login credentials/i.test(m))return{t:'Wrong email or password',h:'Logins are created by administrators. Contact your Super Admin if you need an account.'};
 return{t:'Something went wrong',h:esc(m)}};
function profileFix(){
 const id=me?.id||'<your-user-uuid>', mail=me?.email||'<your-email>';
 const sql=`insert into public.profiles(id,name,email,role) values ('${id}','System Administrator','${mail}','super_admin') on conflict (id) do update set role='super_admin', active=true;`;
 return {sql,h:`Your login <b>${esc(mail)}</b> is valid, but <code>profiles</code> has no row for it, so the portal has no role to sign you in with.<ol style="margin:8px 0 0;padding-left:20px"><li>Open <b>Supabase → SQL Editor</b>.</li><li>Paste this statement — already filled in with your account — and press <b>Run</b>:<code style="display:block;margin-top:6px">${esc(sql)}</code></li><li>Return here and press <b>Reload page</b>.</li></ol><p style="margin-top:10px"><small>Row level security deliberately blocks creating profiles from the browser, so this one-time step must be done in the SQL Editor.</small></p>`}}
function fail(e){document.body.classList.remove('nav-open','sidebar-collapsed');const x=explain(e);const a=document.getElementById('app');a.className='errpage';a.innerHTML=`<div class="card errcard">${brand()}<h1>${esc(x.t)}</h1><p>${x.h}</p><div class="actions">${x.sql?'<button class="primary" id="copysql">Copy SQL</button>':''}<button class="${x.sql?'':'primary'}" onclick="location.reload()">Reload page</button></div>${e?.code?`<p class="muted"><small>Technical detail: ${esc(String(e.code))} · ${esc(String(e.message||''))}</small></p>`:''}</div>`;$('#toast').style.display='none';const c=$('#copysql');if(c)c.onclick=()=>{navigator.clipboard?.writeText(x.sql).then(()=>notify('SQL copied. Paste it into the Supabase SQL Editor.'),()=>notify('Copy failed — select the SQL text manually.'))}}
const options=(arr,v)=>arr.map(x=>`<option ${x===v?'selected':''}>${esc(x)}</option>`).join('');
function login(){
 const savedEmail=localStorage.getItem('pu.email')||'';
 app.className='';app.innerHTML=`<div class="login"><section class="hero">
  <div class="hero-brand">${lockupLight()}</div>
  <div class="hero-copy"><span class="eyebrow">STRONGER CONNECTIONS</span><h1>Building<br>partnerships.<br>Creating<br>possibilities.</h1><p class="hero-lead">A dedicated space for university partnerships, agreements and monitoring.<br>MOA records. Renewal alerts. Reports.</p></div>
  <small class="hero-foot">Partnership Portal &middot; Panpacific University</small>
 </section><section class="loginform"><form id="login">
  <div class="card-brand">${lockup()}</div>
  <p class="welcome">Welcome to Panpacific University</p>
  <h1 class="signin-title">Welcome back.</h1>
  <p class="intro">Sign in to your partnership portal.</p>
  <div class="notice"><b>One login for everyone</b><span>Every account opens the workspace assigned to its role.</span></div>
  <div class="form-group"><label>University Email</label><input name="email" type="email" required autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(savedEmail)}" placeholder="you@panpacificu.edu.ph"></div>
  ${pwField('loginPassword','password',{autocomplete:'current-password',placeholder:'Enter your password'})}
  <p class="forgot-link"><button type="button" class="linklike" id="forgot">Forgot password?</button></p>
  <button type="submit" class="primary">Log In</button>
  <p class="legal">Accounts are created by administrators, not through public registration.</p>
 </form></section></div>`;
 const f=$('#login');
 f.onsubmit=async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;const fd=new FormData(e.target);
  try{const email=String(fd.get('email')).trim();check(await s.auth.signInWithPassword({email,password:fd.get('password')}));localStorage.setItem('pu.email',email);await start()}
  catch(err){notify(/invalid login/i.test(err.message)?'Wrong email or password. Accounts are made by an administrator.':err.message)}
  finally{b.disabled=false}};
 wirePasswordToggles(f);
 $('#forgot').onclick=()=>forgotDialog(String(new FormData(f).get('email')||'').trim()||savedEmail);
}
/* Password reset by email (Supabase Auth). The reply never reveals whether the
   address exists, so no account information leaks from this dialog. */
function forgotDialog(email=''){
 modal.innerHTML=`<form id="forgotForm"><h2>Reset your password</h2>
  <p class="modal-text">Enter your university email. If an account exists for it, we will send a password reset link.</p>
  <div class="modal-alert" id="forgotAlert" hidden></div>
  ${pwEmail(email)}
  <div class="modal-actions"><button type="button" id="close">Close</button><button type="submit" class="primary">Send reset link</button></div>
 </form>`;
 $('#close').onclick=()=>modal.close();
 const form=$('#forgotForm'),alertBox=$('#forgotAlert');
 form.onsubmit=async e=>{e.preventDefault();const btn=e.submitter;btn.disabled=true;const addr=String(new FormData(form).get('email')).trim();
  try{const {error}=await s.auth.resetPasswordForEmail(addr,{redirectTo:location.origin});if(error)throw error;
   form.innerHTML=`<h2>Check your inbox</h2><p class="modal-text">If an account exists for <b>${esc(addr)}</b>, a reset link is on its way. The link expires in one hour.</p><p class="modal-text">Nothing after a few minutes? Check spam, or ask your administrator to reset it from Accounts.</p><div class="modal-actions"><button type="button" class="primary" id="done">Back to sign in</button></div>`;
   $('#done').onclick=()=>modal.close();
  }catch(err){alertBox.hidden=false;alertBox.textContent=/rate|too many/i.test(err.message)?'Too many attempts. Please wait a minute and try again.':(err.message||'Could not send the reset email.');btn.disabled=false}
 };
 modal.showModal();
}
function pwEmail(email=''){return `<div class="form-group"><label for="forgotEmail">University Email</label><div class="password-wrap"><input id="forgotEmail" name="email" type="email" required autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(email)}" placeholder="you@panpacificu.edu.ph"></div></div>`}

async function signOut(){try{await s.auth.signOut()}catch(e){}records=[];profile=null;me=null;document.body.classList.remove('open','sidebar-collapsed');login()}

async function start(){try{const {data:{session}}=await s.auth.getSession();if(!session){login();return}me=session.user;profile=check(await s.from('profiles').select('*').eq('id',session.user.id).single());if(!profile.active){await s.auth.signOut();login();throw Error('Account deactivated')}page=profile.role==='admin'?'Accounts':'Dashboard';await render()}catch(e){fail(e)}}
async function load(){if(profile.role==='admin')return;[records,departments]=await Promise.all([s.from('moa_status').select('*').order('id',{ascending:false}).then(check),s.from('departments').select('*').order('name').then(check)]);days=check(await s.from('settings').select('days').eq('id',1).single()).days;departments=departments.map(x=>x.name)}
const PAGES={
 Dashboard:{icon:'dashboard'},Partnerships:{icon:'award'},Alerts:{icon:'bell'},Reports:{icon:'report'},Archives:{icon:'archive'},
 Accounts:{icon:'users'},'Activity logs':{icon:'history'},Settings:{icon:'settings'}};
const ICONS={
 dashboard:'<path d="M3 3h7v7H3zM14 3h7v4h-7zM14 10h7v11h-7zM3 13h7v8H3z"/>',
 award:'<circle cx="12" cy="9" r="5.5"/><path d="M8.2 13.4 7 21l5-2.6L17 21l-1.2-7.6"/>',
 bell:'<path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6"/><path d="M10.5 20a2 2 0 0 0 3 0"/>',
 report:'<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5"/><path d="M9 13v4M12 11v6M15 14v3"/>',
 archive:'<path d="M3 8h18v12H3z"/><path d="M2 3h20v5H2zM10 12h4"/>',
 users:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M17 5.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
 history:'<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3 3v5h5"/><path d="M12 8v4.5l3 1.8"/>',
 settings:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-2.9 1.2v.17a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 3.5 15a1.7 1.7 0 0 0-1.55-1H1.8a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 3.5 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 8 4.6a1.7 1.7 0 0 0 1-1.55V2.8a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 14 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1h.17a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.63 1z"/>',
 logout:'<path d="M9 21H5.5A1.5 1.5 0 0 1 4 19.5v-15A1.5 1.5 0 0 1 5.5 3H9"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>',
 menu:'<path d="M3 6h18M3 12h18M3 18h18"/>',
 close:'<path d="M18 6 6 18M6 6l12 12"/>',
 sidebar:'<path d="M3 4h18v16H3z"/><path d="M9 4v16"/>',
 key:'<circle cx="8" cy="16" r="4.5"/><path d="m11.5 12.5 8-8M17 7l2.5 2.5M19.5 4.5 22 7"/>',
 user:'<circle cx="12" cy="8" r="4"/><path d="M4.5 21a7.5 7.5 0 0 1 15 0"/>',
 refresh:'<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3 3v5h5"/>',
 eye:'<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3.2"/>',
 eyeOff:'<path d="M2 12s3.6-6.5 10-6.5c1.6 0 3 .4 4.2 1M22 12s-3.6 6.5-10 6.5c-1.6 0-3-.4-4.2-1"/><path d="M9.9 9.9a3.2 3.2 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/>'};
/* Show/hide control for every password field (login, create account, reset). */
function pwField(id,name,{label='Password',autocomplete='current-password',required=true,placeholder=''}={}){
  return `<div class="form-group"><label for="${id}">${label}</label><div class="password-wrap">`+
    `<input id="${id}" name="${name}" type="password"${required?' required':''} autocomplete="${autocomplete}" placeholder="${placeholder}">`+
    `<button type="button" class="password-toggle" data-toggle-password="${id}" aria-label="Show password" aria-pressed="false" title="Show password">${icon('eye')}</button>`+
    `</div></div>`}
function wirePasswordToggles(root=document){
  root.querySelectorAll('[data-toggle-password]').forEach(b=>{b.onclick=()=>{
    const input=document.getElementById(b.dataset.togglePassword);if(!input)return;
    const show=input.type==='password';input.type=show?'text':'password';
    b.innerHTML=icon(show?'eyeOff':'eye');b.classList.toggle('on',show);
    b.setAttribute('aria-pressed',String(show));b.setAttribute('aria-label',show?'Hide password':'Show password');
    b.title=show?'Hide password':'Show password';input.focus({preventScroll:true});
  }});
}
const icon=(n,cls='')=>`<svg class="ico${cls?' '+cls:''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n]||''}</svg>`;
function nav(){return [...(profile.role==='admin'?[]:['Dashboard','Partnerships','Alerts','Reports',...(edit()?['Archives']:[])]),...(accounts()?['Accounts','Activity logs']:[]),...(superUser()?['Settings']:[])]}
const initials=n=>String(n||'?').trim().split(/\s+/).slice(0,2).map(w=>w[0]||'').join('').toUpperCase()||'?'
async function render(){try{await load();app.className='';
 const links=nav().map(n=>`<button type="button" class="sidebar-link${page===n?' active':''}" data-page="${n}" title="${n}">${icon(PAGES[n]?.icon||'dashboard')}<span class="nav-label">${n}</span></button>`).join('');
 const collapsed=localStorage.getItem('pu.nav')==='collapsed';
 document.body.classList.toggle('sidebar-collapsed',collapsed);
 app.innerHTML=`<div class="shell"><nav class="sidebar" id="sidebar" aria-label="Main navigation">
  <div class="sidebar-top"><a class="sidebar-brand" href="#" id="home">${lockup()}</a><button type="button" class="sidebar-mobile-close" id="sidebarClose" aria-label="Close menu">${icon('close')}</button></div>
  <div class="sidebar-nav">${links}</div>
  <div class="sidebar-bottom"><button type="button" class="nav-user signout" id="logout" title="Sign out"><span class="nav-avatar">${esc(initials(profile.name))}</span><span class="nav-user-text"><b class="nav-user-name">${esc(profile.name)}</b><small>${esc(roles[profile.role])}</small></span>${icon('logout','chevron')}</button></div>
 </nav>
 <button type="button" class="sidebar-toggle" id="sidebarToggle" aria-label="Collapse navigation">${icon('sidebar')}</button>
 <div class="sidebar-toggle-bar"><div class="brand-mini">${icon('award')}<span>Partnership Portal</span></div><button type="button" class="sidebar-toggle" id="sidebarToggleMobile" aria-label="Open navigation">${icon('menu')}</button></div>
 <main class="page-main"><div class="page-top"><div><div class="eyebrow">Panpacific University partnership portal</div><h1>${page}</h1></div></div><section class="content"><div id="view"></div></section></main></div>`;
 document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>{page=b.dataset.page;document.body.classList.remove('nav-open');render()});
 $('#menu')&&($('#menu').onclick=()=>document.body.classList.toggle('open'));
 $('#home').onclick=e=>{e.preventDefault();page=profile.role==='admin'?'Accounts':'Dashboard';render()};
 $('#logout').onclick=()=>{if(confirm('Sign out of the partnership portal?'))signOut()};
 $('#sidebarToggle').onclick=()=>{const c=document.body.classList.toggle('sidebar-collapsed');localStorage.setItem('pu.nav',c?'collapsed':'open');document.getElementById('sidebar').classList.toggle('collapsed',c)};
 document.getElementById('sidebar').classList.toggle('collapsed',collapsed);
 const openNav=()=>{document.getElementById('sidebar').classList.add('mobile-open');document.body.classList.add('nav-open')};
 const closeNav=()=>{document.getElementById('sidebar').classList.remove('mobile-open');document.body.classList.remove('nav-open')};
 $('#sidebarToggleMobile').onclick=openNav;
 $('#sidebarClose').onclick=closeNav;
 document.body.onclick=e=>{if(e.target===document.body&&document.body.classList.contains('nav-open'))closeNav()};
 await view()}catch(e){if(document.getElementById('startup'))fail(e);else notify(e.message)}}
function dialog(title,body,submit){modal.innerHTML=`<form id="form"><h2>${title}</h2>${body}<div class="actions"><button type="button" id="close">Close</button>${submit?'<button type="submit" class="primary">Save</button>':''}</div></form>`;wirePasswordToggles(modal);$('#close').onclick=()=>modal.close();$('#form').onsubmit=async e=>{e.preventDefault();if(!submit)return;const b=e.submitter;b.disabled=true;try{await submit(new FormData(e.target));modal.close();await render();notify('Saved successfully')}catch(err){notify(err.message)}finally{b.disabled=false}};modal.showModal()}
function recordForm(r={}){dialog(r.id?'Update agreement':'Add agreement',`<label>Partner name<input name="name" required value="${esc(r.name)}"></label><label>Department<select name="dept">${options(departments,r.dept)}</select></label><label>Category<select name="category">${options(['Local','International'],r.category)}</select></label><label>Date signed<input type="date" name="signed" required value="${esc(r.signed)}"></label><label>Expiration date<input type="date" name="expiry" required value="${esc(r.expiry)}"></label><label>Optional signed MOA (PDF, max 10 MB)<input type="file" name="file" accept="application/pdf"></label>`,async f=>{const data=Object.fromEntries(f);const file=data.file;delete data.file;if(file?.size){const path=crypto.randomUUID()+'.pdf';check(await s.storage.from('moa-documents').upload(path,file,{contentType:'application/pdf'}));data.file_path=path}check(await (r.id?s.from('moas').update(data).eq('id',r.id):s.from('moas').insert(data)))})}
function detail(r){dialog('Agreement details',`<p><b>${esc(r.name)}</b></p><p>${esc(r.dept)} · ${esc(r.category)}</p><p>Signed: ${esc(r.signed)} | Expires: ${esc(r.expiry)}</p><p>Status: ${r.status}</p><h3>Renewal history</h3>${(r.history||[]).map(h=>`<p>${esc(h.signed)} – ${esc(h.expiry)}</p>`).join('')||'<p>No previous dates.</p>'}${r.file_path?'<button type="button" id="file">Open signed MOA</button>':''}`);if(r.file_path)$('#file').onclick=async()=>{try{const a=check(await s.storage.from('moa-documents').createSignedUrl(r.file_path,60));location.href=a.signedUrl}catch(e){notify(e.message)}}}
const visible=()=>records.filter(r=>(page==='Archives'?r.archived:!r.archived)&&(page!=='Alerts'||r.expiring)&&(!filter.q||r.name.toLowerCase().includes(filter.q.toLowerCase()))&&(!filter.dept||r.dept===filter.dept)&&(!filter.category||r.category===filter.category)&&(!filter.status||r.status===filter.status));
function table(rows){return `<div class="table-wrap"><table><thead><tr><th>Partner</th><th>Department</th><th>Category</th><th>Signed</th><th>Expires</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(r.dept)}</td><td>${esc(r.category)}</td><td>${esc(r.signed)}</td><td>${esc(r.expiry)}</td><td><span class="pill ${r.status}">${r.status}</span>${r.expiring?' <span class="pill warning">Expiring soon</span>':''}</td><td><button data-view="${r.id}">View</button>${edit()&&!r.archived&&page!=='Reports'?` <button data-edit="${r.id}">Edit</button> <button data-archive="${r.id}">Archive</button>`:''}</td></tr>`).join('')||'<tr><td colspan="7">No records found.</td></tr>'}</tbody></table></div>`}
function bindRows(){for(const [key,fn] of [['view',detail],['edit',recordForm],['archive',async r=>{if(confirm('Archive this agreement?')){try{check(await s.from('moas').update({archived:true}).eq('id',r.id));await render()}catch(e){notify(e.message)}}}]])document.querySelectorAll(`[data-${key}]`).forEach(b=>b.onclick=()=>fn(records.find(r=>String(r.id)===b.dataset[key])))}
async function api(body){const {data:{session}}=await s.auth.getSession();const r=await fetch('/api/accounts',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error(d.error)}
async function view(){const v=$('#view');if(page==='Dashboard'){const live=records.filter(r=>!r.archived);v.innerHTML=`<div class="stats">${[['Total partnerships',live.length],['Active',live.filter(r=>r.status==='Active').length],['Inactive',live.filter(r=>r.status==='Inactive').length],['Expiring soon',live.filter(r=>r.expiring).length]].map(([a,b])=>`<div class="card"><small>${a}</small><h1>${b}</h1></div>`).join('')}</div><h2>Upcoming expiration</h2>${table(live.filter(r=>r.expiring).slice(0,10))}`;bindRows();return}
if(page==='Accounts'){const users=check(await s.from('profiles').select('*').order('name'));v.innerHTML=`<button class="primary" id="add">Create account</button><div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead><tbody>${users.map(u=>`<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${roles[u.role]}</td><td>${u.active?'Active':'Deactivated'}</td><td>${u.id!==profile.id&&(superUser()||u.role!=='super_admin')?`<button data-account="${u.id}">Edit</button> <button data-reset="${u.id}">Reset password</button>`:''}</td></tr>`).join('')||'<tr><td colspan="5">No accounts visible.</td></tr>'}</tbody></table></div>`;const form=(u={})=>dialog(u.id?'Edit account':'Create account',`<label>Name<input name="name" required value="${esc(u.name)}"></label>${u.id?'':`<label>Email<input type="email" name="email" required></label>${pwField('acctPassword','password',{label:'Temporary password',autocomplete:'new-password',placeholder:'At least 12 characters'})}`}<label>Role<select name="role">${Object.entries(roles).filter(([k])=>superUser()||k!=='super_admin').map(([k,n])=>`<option value="${k}" ${k===u.role?'selected':''}>${n}</option>`).join('')}</select></label>${u.id?`<label>Status<select name="active"><option value="true" ${u.active?'selected':''}>Active</option><option value="false" ${!u.active?'selected':''}>Deactivated</option></select></label>`:''}`,f=>api({...Object.fromEntries(f),id:u.id,action:u.id?'edit':'create',active:f.get('active')==='true'}));$('#add').onclick=()=>form();document.querySelectorAll('[data-account]').forEach(b=>b.onclick=()=>form(users.find(u=>u.id===b.dataset.account)));document.querySelectorAll('[data-reset]').forEach(b=>b.onclick=()=>dialog('Reset password',pwField('newPassword','password',{label:'New temporary password',autocomplete:'new-password',placeholder:'At least 12 characters'})+'<p class="form-hint">Minimum 12 characters. Tell the user to change it after signing in.</p>',f=>api({action:'password',id:b.dataset.reset,password:f.get('password')})));return}
if(page==='Activity logs'){const logs=check(await s.from('audit_logs').select('*').order('created_at',{ascending:false}).limit(200));v.innerHTML=`<div class="table-wrap"><table><thead><tr><th>Time</th><th>Actor ID</th><th>Action</th><th>Module</th><th>Detail</th></tr></thead><tbody>${logs.map(l=>`<tr><td>${esc(l.created_at)}</td><td>${esc(l.actor)}</td><td>${esc(l.action)}</td><td>${esc(l.kind)}</td><td>${esc(l.detail)}</td></tr>`).join('')}</tbody></table></div>`;return}
if(page==='Settings'){v.innerHTML=`<div class="card"><form id="settings"><label>Expiration warning period (days)<input name="days" type="number" min="1" max="365" value="${days}" required></label><button class="primary">Save</button></form></div><div class="card"><h2>Departments</h2><p>${departments.map(esc).join(' · ')}</p><form id="dept"><label>Add department<input name="name" required></label><button>Add</button></form></div>`;$('#settings').onsubmit=async e=>{e.preventDefault();try{check(await s.from('settings').update({days:Number(new FormData(e.target).get('days'))}).eq('id',1));await render()}catch(e){notify(e.message)}};$('#dept').onsubmit=async e=>{e.preventDefault();try{check(await s.from('departments').insert({name:new FormData(e.target).get('name')}));await render()}catch(e){notify(e.message)}};return}
v.innerHTML=`<div class="filters"><input id="q" placeholder="Search partner" value="${esc(filter.q)}"><select id="dept"><option value="">All departments</option>${options(departments,filter.dept)}</select><select id="category"><option value="">All categories</option>${options(['Local','International'],filter.category)}</select><select id="status"><option value="">All statuses</option>${options(['Active','Inactive'],filter.status)}</select></div><div class="actions">${edit()&&page==='Partnerships'?'<button class="primary" id="add">Add agreement</button>':''}${page==='Reports'?'<button id="csv">Export CSV</button><button id="print">Print / Save PDF</button>':''}</div><p id="count"></p><div id="rows"></div>`;const refresh=()=>{const rows=visible();$('#count').textContent=rows.length+' records';$('#rows').innerHTML=table(rows);bindRows()};for(const k of ['q','dept','category','status'])$('#'+k).oninput=e=>{filter[k]=e.target.value;refresh()};refresh();if($('#add'))$('#add').onclick=()=>recordForm();if($('#csv'))$('#csv').onclick=async()=>{try{check(await s.rpc('log_report'));const cell=x=>'"'+String(x??'').replace(/^[=+@\-]/,"'$&").replaceAll('"','""')+'"';const csv=[['Partner','Department','Category','Signed','Expires','Status'],...visible().map(r=>[r.name,r.dept,r.category,r.signed,r.expiry,r.status])].map(r=>r.map(cell).join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));const a=document.createElement('a');a.href=url;a.download='partnership-report.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}catch(e){notify(e.message)}};if($('#print'))$('#print').onclick=async()=>{try{check(await s.rpc('log_report'));window.print()}catch(e){notify(e.message)}}}
try{const cfg=await fetch('/api/config').then(r=>r.json()).catch(()=>({}));if(!cfg.url||!cfg.key)throw Error('Missing Supabase environment variables. See README.');s=createClient(cfg.url,cfg.key);await start()}catch(e){fail(e)}
