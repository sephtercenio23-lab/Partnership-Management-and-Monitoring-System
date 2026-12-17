import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import {injectSpeedInsights} from 'https://esm.sh/@vercel/speed-insights@2.1.1';
import {isDate,todayPH} from './date-utils.js';
import {createMoaWorkbook,reportFileName} from './report-export.js';
injectSpeedInsights();
const $=s=>document.querySelector(s), app=$('#app'), modalEl=$('#modal');
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const roles={dean:'Dean / Department Head',staff:'Partnership Office Director / Authorized Staff',admin:'Admin',super_admin:'Super Admin'};
let s,profile,records=[],deptRows=[],departments=[],partners=[],days=30,page='Dashboard',filter={q:'',dept:'',category:'',status:''},me=null,notifications=[],unread=0;
const edit=()=>['staff','super_admin'].includes(profile.role), accounts=()=>['admin','super_admin'].includes(profile.role), superUser=()=>profile.role==='super_admin';
const LOGO='pu-logo.png';
const CREST='pu-crest.png';
/* White silhouette of the crest: the full-colour logo is unreadable on the
   dark green panel, and the brief forbids putting it back inside a white box. */
const CREST_LIGHT='pu-crest-light.png';

/* ============================================================================
   Shared validation rules.
   The same rules are enforced again on the server (api/accounts.js) and in the
   database (see supabase/schema.sql), because client checks are only for UX.
   ============================================================================ */
const EMAIL_RE=/^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const EMAIL_MSG='Only @panpacificu.edu.ph email addresses are accepted.';
const NAME_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ .'-]*$/;
const PW_RULES=[
  ['length',/^.{8,}$/,'8+ characters'],
  ['upper',/[A-Z]/,'1 uppercase letter'],
  ['special',/[^A-Za-z0-9]/,'1 special character']
];
const PW_MATCH_MSG='Passwords do not match.';
const MAX_MOA_FILE_SIZE=10*1024*1024;
const emailOk=v=>EMAIL_RE.test(String(v||'').trim());
const pwOk=v=>PW_RULES.every(r=>r[1].test(String(v||'')));
const pwMessage=v=>{const m=PW_RULES.filter(r=>!r[1].test(String(v||''))).map(r=>r[2]);return m.length?`Password needs ${m.join(', ')}.`:''};
/* Trim, collapse whitespace and drop control characters / angle brackets. */
const clean=v=>String(v??'').replace(/[\u0000-\u001f\u007f<>]/g,'').trim().replace(/\s+/g,' ');
const ALLOWED_TEXT=/[^\wÀ-ÖØ-öø-ÿ .,'&()\/#+-]/g;
const ALLOWED_LETTERS=/[^A-Za-zÀ-ÖØ-öø-ÿ .'-]/g;
/* Partner names / addresses: letters and numbers plus the usual separators. */
const PARTNER_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&()\/#+-]*$/;
const ALLOWED_PARTNER=/[^A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&()\/#+-]/g;
/* Current Philippine date comes from date-utils.js. Status stays computed by
   the database view; it is never stored on the MOA row. */
function moaFileError(file){
  if(!file||typeof file.name!=='string'||!file.name)return '';
  const type=String(file.type||'').toLowerCase();
  if((type&&type!=='application/pdf')||!/\.pdf$/i.test(file.name))return 'Attach the signed MOA as a PDF file.';
  if(!Number.isFinite(file.size)||file.size<=0)return 'Choose a valid PDF file.';
  if(file.size>MAX_MOA_FILE_SIZE)return 'The PDF must be 10 MB or smaller.';
  return '';
}
/* Keep storage paths safe and predictable while preserving a readable file name
   for the View MOA dialog and the download button. */
function storageFileName(name){
  const safe=String(name||'').replace(/[\\/]/g,'_').replace(/[\u0000-\u001f\u007f]/g,'')
    .replace(/\.\.+/g,'.').replace(/[^A-Za-z0-9 .,_'&()#+-]/g,'_')
    .replace(/\s+/g,' ').trim().slice(0,180)||'signed-moa.pdf';
  return /\.pdf$/i.test(safe)?safe:`${safe}.pdf`;
}
const fileNameFromPath=path=>String(path||'').split('/').pop()||'signed-moa.pdf';

/* ---------- brand lockups ---------- */
const brand=()=>`<div class="brand"><img class="logo" src="${LOGO}" alt="Panpacific University" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><span class="mark" hidden>PU</span><div>Panpacific University<small>Partnership Portal</small></div></div>`;
/* Light lockup for dark backgrounds: the full-colour crest stays legible on navy. */
/* Lockup used on white surfaces and in the app shell. */
const lockup=()=>`<div class="brand lockup"><span class="badge"><img src="${CREST}" alt="" aria-hidden="true"></span><div>Panpacific University<small>Partnership Portal</small></div></div>`;
/* Sign-in lockup: the logo image only — no white tile, border, shadow or padding. */
const signinLogo=(src,extra='')=>`<div class="brand lockup signin-brand${extra?' '+extra:''}"><img class="logo-plain" src="${src}" alt="Panpacific University crest" onerror="this.src='${CREST}'"><div>Panpacific University<small>Partnership Portal</small></div></div>`;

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
 /* Quotes are doubled so an unusual address cannot break the statement. */
 const q=v=>String(v).replace(/'/g,"''");
 const sql=`insert into public.profiles(id,name,email,role) values ('${q(id)}','System Administrator','${q(mail)}','super_admin') on conflict (id) do update set role='super_admin', active=true;`;
 return {sql,h:`Your login <b>${esc(mail)}</b> is valid, but <code>profiles</code> has no row for it, so the portal has no role to sign you in with.<ol style="margin:8px 0 0;padding-left:20px"><li>Open <b>Supabase → SQL Editor</b>.</li><li>Paste this statement — already filled in with your account — and press <b>Run</b>:<code style="display:block;margin-top:6px">${esc(sql)}</code></li><li>Return here and press <b>Reload page</b>.</li></ol><p style="margin-top:10px"><small>Row level security deliberately blocks creating profiles from the browser, so this one-time step must be done in the SQL Editor.</small></p>`}}
function fail(e){document.body.classList.remove('nav-open','sidebar-collapsed');const x=explain(e);const a=document.getElementById('app');a.className='errpage';a.innerHTML=`<div class="card errcard">${brand()}<h1>${esc(x.t)}</h1><p>${x.h}</p><div class="actions">${x.sql?'<button class="primary" id="copysql">Copy SQL</button>':''}<button class="${x.sql?'':'primary'}" onclick="location.reload()">Reload page</button></div>${e?.code?`<p class="muted"><small>Technical detail: ${esc(String(e.code))} · ${esc(String(e.message||''))}</small></p>`:''}</div>`;$('#toast').style.display='none';const c=$('#copysql');if(c)c.onclick=()=>{navigator.clipboard?.writeText(x.sql).then(()=>notify('SQL copied. Paste it into the Supabase SQL Editor.'),()=>notify('Copy failed — select the SQL text manually.'))}}
const options=(arr,v)=>arr.map(x=>`<option ${x===v?'selected':''}>${esc(x)}</option>`).join('');

/* ============================================================================
   Field validation (inline error + red border + disabled submit)
   ============================================================================ */
function errEl(inp){
  const group=inp.closest('.form-group')||inp.parentElement;
  if(!group)return null;
  let e=group.querySelector(':scope > .field-error');
  if(!e){e=document.createElement('p');e.className='field-error';e.hidden=true;group.appendChild(e)}
  return e;
}
function showErr(inp,msg){
  const e=errEl(inp);if(!e)return;
  if(msg&&!e.id)e.id=(inp.id||inp.name||'field')+'-error';
  if(msg)inp.setAttribute('aria-describedby',e.id);
  e.hidden=!msg;e.textContent=msg||'';
  inp.classList.toggle('invalid',!!msg);
  inp.setAttribute('aria-invalid',msg?'true':'false');
}
const isRequired=inp=>inp.required||inp.dataset.required==='1';
function fieldMessage(inp){
  const raw=String(inp.value??''), val=raw.trim(), type=inp.dataset.validate||'text';
  if(inp.type==='file')return moaFileError(inp.files&&inp.files[0]);
  if(type==='checkbox')return inp.checked?'':'Please tick this box.';
  if(type==='confirm'){
    const source=inp.dataset.match?document.getElementById(inp.dataset.match):null;
    const other=source?source.value:'';
    const optional=inp.dataset.optionalConfirm==='1';
    if(!raw&&!other&&optional)return '';
    if(!raw)return 'Confirm the new password.';
    if(!pwOk(raw))return pwMessage(raw);
    return raw===other?'':PW_MATCH_MSG;
  }
  if(!val)return isRequired(inp)?(inp.dataset.msgRequired||'This field is required.'):'';
  switch(type){
    case 'email': return emailOk(val)?'':EMAIL_MSG;
    case 'password': return pwOk(raw)?'':pwMessage(raw);
    case 'required': return '';
    case 'name': return NAME_RE.test(val)?'':'Letters only — numbers and symbols are not allowed.';
    case 'number': {
      if(!/^\d+$/.test(val))return 'Numbers only.';
      const n=Number(val), min=inp.min!==''?Number(inp.min):null, max=inp.max!==''?Number(inp.max):null;
      if(min!==null&&n<min)return `Enter a value from ${min}${max!==null?' to '+max:''}.`;
      if(max!==null&&n>max)return `Enter a value from ${min!==null?min+' to ':''}${max}.`;
      return '';
    }
    case 'date': {
      /* Date inputs send ISO yyyy-mm-dd even when displayed as dd/mm/yyyy. */
      if(!isDate(val))return 'Choose a valid date.';
      if(inp.dataset.noFuture==='1'&&val>todayPH())return 'The date signed cannot be in the future.';
      if(inp.dataset.expiry==='1'){
        const signed=$('#moaSigned')?.value;
        if(signed&&val<signed)return 'Expiration date cannot be earlier than the date signed.';
      }
      return '';
    }
    case 'select': return val?'':'Please choose an option.';
    default:
      if(/[<>]/.test(raw))return 'Remove the < or > characters.';
      return '';
  }
}
function validateField(inp){const msg=fieldMessage(inp);showErr(inp,msg);return !msg}
function updateChecklist(root=document){
  const scope=root.querySelectorAll?root:document;
  scope.querySelectorAll('[data-pw-checklist]').forEach(list=>{
    const inp=document.getElementById(list.dataset.pwChecklist);
    const v=inp?inp.value:'';
    const confirm=list.dataset.pwMatch?document.getElementById(list.dataset.pwMatch):null;
    list.querySelectorAll('[data-pw-rule]').forEach(li=>{
      if(li.dataset.pwRule==='match'){
        li.classList.toggle('ok',!!confirm&&!!v&&v===confirm.value);
        return;
      }
      const rule=PW_RULES.find(r=>r[0]===li.dataset.pwRule);
      li.classList.toggle('ok',!!rule&&rule[1].test(v));
    });
  });
}
/* "Disable submit while invalid" — but only once the user has touched the form,
   so a freshly opened dialog does not show a dead button. */
function refreshSubmitState(form){
  if(!form)return;
  /* Password forms start disabled: all rules and the match must pass. Other
     forms keep the existing "only after first interaction" behaviour. */
  const passwordForm=!!form.querySelector('[data-validate="confirm"]');
  if(form.dataset.touched!=='1'&&!passwordForm)return;
  const bad=[...form.querySelectorAll('[data-validate]')].some(i=>fieldMessage(i));
  form.querySelectorAll('button[type="submit"]').forEach(b=>{if(!b.classList.contains('busy'))b.disabled=bad});
}
function checkForm(form){
  let ok=true, first=null;
  form.querySelectorAll('[data-validate]').forEach(inp=>{
    if(inp.disabled)return;
    if(!validateField(inp)){ok=false;first=first||inp}
  });
  form.dataset.touched='1';
  refreshSubmitState(form);
  if(first&&first.focus)first.focus({preventScroll:true});
  return ok;
}
function sanitizeInput(inp){
  const rule=inp.dataset.rule;
  if(!rule)return;
  if(rule==='digits')inp.value=inp.value.replace(/[^\d]/g,'');
  else if(rule==='letters')inp.value=inp.value.replace(ALLOWED_LETTERS,'');
  else if(rule==='alnum')inp.value=inp.value.replace(ALLOWED_TEXT,'');
  else if(rule==='partner')inp.value=inp.value.replace(ALLOWED_PARTNER,'');
  else if(rule==='date')inp.value=inp.value.trim();
}
function attachValidation(root=document){
  root.querySelectorAll('[data-validate]').forEach(inp=>{
    if(inp.dataset.wired==='1')return;
    inp.dataset.wired='1';
    const form=inp.closest('form');
    const after=()=>{
      showErr(inp,fieldMessage(inp));
      if(form){
        updateChecklist(form);form.dataset.touched='1';refreshSubmitState(form);
        form.querySelectorAll('[data-validate="confirm"]').forEach(c=>showErr(c,fieldMessage(c)));
      }
      if(inp.dataset.expiry==='1'){const ex=$('#moaExpiry');if(ex&&ex!==inp)showErr(ex,fieldMessage(ex))}
      if(inp.id==='moaSigned'){
        const ex=$('#moaExpiry');
        if(ex){ex.min=inp.value;showErr(ex,fieldMessage(ex))}
      }
    };
    inp.addEventListener('input',()=>{sanitizeInput(inp);after()});
    inp.addEventListener('paste',()=>setTimeout(()=>{sanitizeInput(inp);after()},0));
    inp.addEventListener('change',after);
    inp.addEventListener('blur',()=>{if(inp.value!==''||form?.dataset.touched==='1')after()});
  });
  updateChecklist(root);
  const forms=new Set(root.querySelectorAll?[...root.querySelectorAll('form')]:[]);
  if(root.matches?.('form'))forms.add(root);
  forms.forEach(form=>{if(form.querySelector('[data-validate="confirm"]'))refreshSubmitState(form)});
}

/* ---------- loading spinner on submit buttons ---------- */
function busy(btn,label){
  if(!btn)return()=>{};
  const html=btn.innerHTML;
  btn.dataset.busy='1';btn.classList.add('busy');btn.disabled=true;
  btn.innerHTML=`<span class="btn-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
  return()=>{btn.classList.remove('busy');delete btn.dataset.busy;btn.innerHTML=html;btn.disabled=false};
}

/* ============================================================================
   Overlay dialog: fixed, centred on every screen size, closes on Esc/backdrop.
   ============================================================================ */
let modalOpen=false, modalReturnFocus=null;
function openModal(html){
  if(!modalEl)return;
  modalReturnFocus=document.activeElement;
  modalEl.innerHTML=`<div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modalTitle">${html}</div>`;
  modalEl.hidden=false;
  modalEl.classList.add('open');
  document.body.classList.add('modal-open');
  modalOpen=true;
  const first=modalEl.querySelector('input:not([type=hidden]):not([disabled]),select,textarea,button');
  if(first)setTimeout(()=>{try{first.focus({preventScroll:true})}catch(e){}},40);
}
function closeModal(){
  if(!modalEl||!modalOpen)return;
  /* Password values must never survive a closed dialog, including when an eye
     toggle left an input as type="text". */
  modalEl.querySelectorAll('[data-password-field]').forEach(i=>{i.value='';i.type='password'});
  modalOpen=false;
  modalEl.classList.remove('open');
  modalEl.hidden=true;
  modalEl.innerHTML='';
  document.body.classList.remove('modal-open');
  if(modalReturnFocus&&modalReturnFocus.isConnected){try{modalReturnFocus.focus({preventScroll:true})}catch(e){}}
}
if(modalEl){
  modalEl.addEventListener('mousedown',e=>{if(e.target===modalEl)closeModal()});
  modalEl.addEventListener('click',e=>{if(e.target===modalEl)closeModal()});
}
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&modalOpen){e.preventDefault();e.stopPropagation();closeModal()}
});

/* ============================================================================
   Sign-in screen
   ============================================================================ */
function login(){
 const savedEmail=localStorage.getItem('pu.email')||'';
 app.className='';app.innerHTML=`<div class="login"><section class="hero">
  <div class="hero-brand">${signinLogo(CREST_LIGHT,'on-dark')}</div>
  <div class="hero-copy"><span class="eyebrow">STRONGER CONNECTIONS</span><h1>Building<br>partnerships.<br>Creating<br>possibilities.</h1><p class="hero-lead">A dedicated space for university partnerships, agreements and monitoring.<br>MOA records. Renewal alerts. Reports.</p></div>
  <small class="hero-foot">Partnership Portal &middot; Panpacific University</small>
 </section><section class="loginform"><form id="login" novalidate>
  <p class="welcome">Welcome to Panpacific University</p>
  <h1 class="signin-title">Welcome back.</h1>
  <p class="intro">Sign in to your partnership portal.</p>
  <div class="notice"><b>One login for everyone</b><span>Every account opens the workspace assigned to its role.</span></div>
  <div class="form-group"><label for="loginEmail">University Email</label><input id="loginEmail" name="email" type="email" inputmode="email" required data-required="1" data-validate="email" data-msg-required="Enter your university email." autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(savedEmail)}" placeholder="you@panpacificu.edu.ph"><p class="field-error" hidden></p></div>
  ${pwField('loginPassword','password',{autocomplete:'current-password',placeholder:'Enter your password',msgRequired:'Enter your password.'})}
  <p class="forgot-link"><button type="button" class="linklike" id="forgot">Forgot password?</button></p>
  <button type="submit" class="primary">Log In</button>
  <p class="legal">Accounts are created by administrators, not through public registration.</p>
 </form></section></div>`;
 attachValidation(app);
 const f=$('#login');
 f.onsubmit=async e=>{
  e.preventDefault();
  if(f.dataset.busy==='1')return;
  if(!checkForm(f))return;
  const fd=new FormData(f);
  const email=String(fd.get('email')).trim().toLowerCase();
  if(!emailOk(email)){showErr($('#loginEmail'),EMAIL_MSG);return}
  f.dataset.busy='1';
  const btn=f.querySelector('button[type="submit"]');
  const restore=busy(btn,'Logging in...');
  try{
   check(await s.auth.signInWithPassword({email,password:fd.get('password')}));
   localStorage.setItem('pu.email',email);
   try{await s.rpc('log_login')}catch(ignore){}
   await start();
  }catch(err){
   const invalid=/invalid login/i.test(err?.message);
   if(invalid){try{await s.rpc('log_failed_login',{p_email:email})}catch(ignore){}}
   notify(invalid?'Invalid email or password.':(err?.message||'Could not sign in.'));
  }finally{
   delete f.dataset.busy;
   if(btn.isConnected)restore();
  }
 };
 wirePasswordToggles(f);
 $('#forgot').onclick=()=>{
  sessionStorage.setItem('pu.resetEmail',$('#loginEmail').value.trim()||savedEmail);
  location.assign('?forgot-password');
 };
}
function forgotPage(auth){
 const email=sessionStorage.getItem('pu.resetEmail')||'';
 sessionStorage.removeItem('pu.resetEmail');
 const requestResetCode=async address=>{
  const {error}=await auth.resetPasswordForEmail(address);
  if(error)throw error;
 };
 app.className='';
 app.innerHTML=`<div class="login" id="forgotPage"><section class="hero">
  <div class="hero-brand">${signinLogo(CREST_LIGHT,'on-dark')}</div>
  <div class="hero-copy"><span class="eyebrow">ACCOUNT SECURITY</span><h1>Forgot your<br>password?</h1><p class="hero-lead">Verify your university email to choose a new password.</p></div>
  <small class="hero-foot">Partnership Portal &middot; Panpacific University</small>
 </section><section class="loginform"><div id="resetStep"></div>
  <p class="legal"><button type="button" class="linklike" id="backToLogin">Back to sign in</button></p>
 </section></div>`;
 const step=$('#resetStep');
 const back=()=>location.replace(location.pathname);
 $('#backToLogin').onclick=async()=>{
  try{await auth.signOut({scope:'local'})}finally{back()}
 };
 const setStep=html=>{
  step.querySelectorAll('[data-password-field]').forEach(i=>{i.value='';i.type='password'});
  step.innerHTML=html;
  attachValidation(step);
  step.querySelector('input').focus();
 };
 const showEmailStep=(value='')=>{
  setStep(`<form id="forgotForm" novalidate><h1 class="signin-title">Reset your password</h1>
   <p class="notice">Enter your university email. If an account exists for it, we will send a reset code.</p>
   <div role="alert" class="modal-alert" id="forgotAlert" hidden></div>
   <div class="form-group"><label for="forgotEmail">University Email</label><input id="forgotEmail" name="email" type="email" inputmode="email" required data-required="1" data-validate="email" data-msg-required="Enter your university email." autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(value)}" placeholder="you@panpacificu.edu.ph"><p class="field-error" hidden></p></div>
   <div class="modal-actions"><button type="submit" class="primary">Send reset code</button></div>
  </form>`);
  const form=$('#forgotForm');
  form.onsubmit=async e=>{
   e.preventDefault();
   if(form.dataset.busy==='1'||!checkForm(form))return;
   const addr=String(new FormData(form).get('email')).trim().toLowerCase();
   if(!emailOk(addr)){showErr($('#forgotEmail'),EMAIL_MSG);return}
   form.dataset.busy='1';
   const btn=form.querySelector('button[type="submit"]'),restore=busy(btn,'Sending...');
   try{
    await requestResetCode(addr);
    if(!btn.isConnected)return;
    showCodeStep(addr);
   }catch(err){
    if(!btn.isConnected)return;
    const alertBox=$('#forgotAlert');alertBox.hidden=false;
    alertBox.textContent=/rate|too many/i.test(err.message)?'Too many attempts. Please wait a minute and try again.':(err.message||'Could not send the reset code.');
   }finally{delete form.dataset.busy;if(btn.isConnected)restore()}
  };
 };
 const showCodeStep=addr=>{
  setStep(`<form id="forgotCodeForm" novalidate><h1 class="signin-title">Enter your reset code</h1>
   <p class="notice">If an account exists for <b>${esc(addr)}</b>, we sent a reset code. Enter it below to continue.</p>
   <div role="alert" class="modal-alert" id="forgotCodeAlert" hidden></div>
   <div class="form-group"><label for="resetCode">Reset code</label><input id="resetCode" name="token" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="10" pattern="[0-9]{6,10}" required data-required="1" data-validate="required" data-rule="digits" data-msg-required="Enter the reset code." placeholder="000000"><p class="field-error" hidden></p></div>
   <div class="modal-actions"><button type="button" id="changeEmail">Change email</button><button type="button" id="resendCode">Resend code</button><button type="submit" class="primary">Verify code</button></div>
  </form>`);
  $('#changeEmail').onclick=()=>showEmailStep(addr);
  $('#resendCode').onclick=async()=>{
   const btn=$('#resendCode'),restore=busy(btn,'Sending...');
   try{
    await requestResetCode(addr);
    if(!btn.isConnected)return;
    const alertBox=$('#forgotCodeAlert');alertBox.hidden=false;
    alertBox.textContent='Use the latest code in your inbox. Allow a minute between requests.';
   }catch(err){
    if(!btn.isConnected)return;
    const alertBox=$('#forgotCodeAlert');alertBox.hidden=false;
    alertBox.textContent=/rate|too many/i.test(err.message)?'Too many attempts. Wait before requesting another code.':(err.message||'Could not resend the code.');
   }finally{restore()}
  };
  const form=$('#forgotCodeForm');
  form.onsubmit=async e=>{
   e.preventDefault();
   if(form.dataset.busy==='1'||!checkForm(form))return;
   const token=String(new FormData(form).get('token')||'').trim();
   if(!/^\d{6,10}$/.test(token)){
    const input=$('#resetCode');showErr(input,'Enter the reset code from your email.');input.focus();return;
   }
   form.dataset.busy='1';
   const btn=form.querySelector('button[type="submit"]'),restore=busy(btn,'Checking...');
   try{
    const {data,error}=await auth.verifyOtp({email:addr,token,type:'recovery'});
    if(error||!data.session)throw error||Error('Verification failed');
    if(!form.isConnected){await auth.signOut({scope:'local'});return}
    showPasswordStep(addr);
   }catch(err){
    if(!btn.isConnected)return;
    const alertBox=$('#forgotCodeAlert');alertBox.hidden=false;
    alertBox.textContent=/rate|too many/i.test(err.message)?'Too many attempts. Wait a minute and try again.':'That code is incorrect or expired. Check it, request a new code if needed, and try again.';
   }finally{delete form.dataset.busy;if(btn.isConnected)restore()}
  };
 };
 const showPasswordStep=addr=>{
  setStep(`<form id="forgotPasswordForm" novalidate><h1 class="signin-title">Choose a new password</h1>
   <p class="notice">The code was verified for <b>${esc(addr)}</b>. Enter and confirm your new password.</p>
   <div role="alert" class="modal-alert" id="forgotPasswordAlert" hidden></div>
   ${passwordSet('forgot',{confirmLabel:'Confirm password'})}
   <div class="modal-actions"><button type="submit" class="primary">Save new password</button></div>
  </form>`);
  wirePasswordToggles(step);
  const form=$('#forgotPasswordForm');
  form.onsubmit=async e=>{
   e.preventDefault();
   if(form.dataset.busy==='1'||!checkForm(form))return;
   const data=new FormData(form),password=String(data.get('password')||''),confirm=String(data.get('confirmPassword')||'');
   if(password!==confirm){const alertBox=$('#forgotPasswordAlert');alertBox.hidden=false;alertBox.textContent=PW_MATCH_MSG;return}
   form.dataset.busy='1';
   const btn=form.querySelector('button[type="submit"]'),restore=busy(btn,'Saving...');
   try{
    /* The server verifies the recovery token, both fields and every password
       rule before changing the account. Never send a password to a log. */
    const {data:{session}}=await auth.getSession();
    if(!session?.access_token)throw Error('Your reset session expired. Request a new code.');
    const response=await fetch('/api/password',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},
      body:JSON.stringify({password,confirmPassword:confirm})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(result.error||'Could not update your password. Request a new reset code and try again.');
    await auth.signOut();
    if(!form.isConnected)return;
    sessionStorage.setItem('pu.resetComplete','1');
    back();
   }catch(err){
    if(!btn.isConnected)return;
    const alertBox=$('#forgotPasswordAlert');alertBox.hidden=false;
    alertBox.textContent=err.message||'Could not update your password. Request a new reset code and try again.';
   }finally{delete form.dataset.busy;if(btn.isConnected){restore();refreshSubmitState(form)}}
  };
 };
 showEmailStep(email);
}
async function signOut(){try{await s.auth.signOut()}catch(e){}records=[];notifications=[];unread=0;notifUnavailable=false;profile=null;me=null;document.body.classList.remove('open','sidebar-collapsed');login()}

async function start(){try{
 const {data:{session}}=await s.auth.getSession();
 if(!session){
  login();
  if(sessionStorage.getItem('pu.resetComplete')){
   sessionStorage.removeItem('pu.resetComplete');
   notify('Password updated. Sign in with your new password.');
  }
  return;
 }
 me=session.user;profile=check(await s.from('profiles').select('*').eq('id',session.user.id).single());if(!profile.active){await s.auth.signOut();login();notify('This account is deactivated. Ask a Super Admin to reactivate it.');return}page=profile.role==='admin'?'Accounts':'Dashboard';await render()
 }catch(e){fail(e)}}
async function load(){
 if(profile.role==='admin'){
  deptRows=check(await s.from('departments').select('*').order('name'));
  departments=deptRows.filter(x=>x.active).map(x=>x.name);
  return;
 }
 [records,deptRows]=await Promise.all([s.from('moa_status').select('*').order('id',{ascending:false}).then(check),s.from('departments').select('*').order('name').then(check)]);
 /* Only active departments are offered for new MOAs and accounts. */
 departments=deptRows.filter(x=>x.active).map(x=>x.name);
 /* Partner dropdown source: the partners table, with the names already stored
    on MOA records as a fallback, sorted A-Z and de-duplicated. */
 const known=new Set();
 try{(check(await s.from('partners').select('name'))||[]).forEach(p=>{if(p&&p.name)known.add(p.name)})}catch(e){}
 records.forEach(r=>{if(r&&r.name)known.add(r.name)});
 partners=[...known].sort((a,b)=>a.localeCompare(b,'en',{sensitivity:'base'}));
 days=check(await s.from('settings').select('days').eq('id',1).single()).days;
}
const PAGES={
 Dashboard:{icon:'dashboard'},Partners:{icon:'users'},MOAs:{icon:'award'},Reports:{icon:'report'},Archive:{icon:'archive'},
 Notifications:{icon:'bell'},Accounts:{icon:'users'},'My Account':{icon:'user'},
 'Audit log':{icon:'history'},Settings:{icon:'settings'}};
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
const icon=(n,cls='')=>`<svg class="ico${cls?' '+cls:''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n]||''}</svg>`;
/* Live password checklist — turns green as each rule is met. When a confirm
   field is supplied, "Passwords match" joins the same checklist. */
const pwChecklist=(id,confirmId='')=>`<ul class="pw-checklist" data-pw-checklist="${id}"${confirmId?` data-pw-match="${confirmId}"`:''} aria-live="polite">${PW_RULES.map(r=>`<li data-pw-rule="${r[0]}"><span class="tick" aria-hidden="true"></span>${r[2]}</li>`).join('')}${confirmId?'<li data-pw-rule="match"><span class="tick" aria-hidden="true"></span>Passwords match</li>':''}</ul>`;
/* Show/hide control for every password field (login, create account, reset). */
function pwField(id,name,{label='Password',autocomplete='current-password',required=true,placeholder='',rules=false,matchId='',confirmId='',optionalConfirm=false,msgRequired='' }={}){
  const validation=rules?'password':(matchId?'confirm':'required');
  const matchAttrs=matchId?` data-match="${matchId}"${optionalConfirm?' data-optional-confirm="1"':''}`:'';
  return `<div class="form-group"><label for="${id}">${label}</label><div class="password-wrap">`+
    `<input id="${id}" name="${name}" type="password" data-password-field="1"${required?' required data-required="1"':''} autocomplete="${autocomplete}" placeholder="${placeholder}" data-validate="${validation}"${matchAttrs}${msgRequired?` data-msg-required="${esc(msgRequired)}"`:''}>`+
    `<button type="button" class="password-toggle" data-toggle-password="${id}" aria-label="Show password" aria-pressed="false" title="Show password">${icon('eye')}</button>`+
    `</div>${rules?pwChecklist(id,confirmId):''}<p class="field-error" hidden></p></div>`}
/* A matched pair used by every set/change/reset password screen. Both fields
   get their own eye toggle; only the first field carries the rules checklist. */
function passwordSet(prefix,{required=true,optionalConfirm=false,newLabel='New password',confirmLabel='Confirm password',newPlaceholder='Enter a new password',confirmPlaceholder='Enter the password again'}={}){
  const newId=`${prefix}NewPassword`, confirmId=`${prefix}ConfirmPassword`;
  return pwField(newId,'password',{
    label:newLabel,autocomplete:'new-password',placeholder:newPlaceholder,rules:true,confirmId,
    required,msgRequired:required?'Enter your new password.':''
  })+pwField(confirmId,'confirmPassword',{
    label:confirmLabel,autocomplete:'new-password',placeholder:confirmPlaceholder,
    matchId:newId,required,optionalConfirm,msgRequired:required?'Confirm the new password.':''
  });
}
function wirePasswordToggles(root=document){
  root.querySelectorAll('[data-toggle-password]').forEach(b=>{b.onclick=()=>{
    const input=document.getElementById(b.dataset.togglePassword);if(!input)return;
    const show=input.type==='password';input.type=show?'text':'password';
    b.innerHTML=icon(show?'eyeOff':'eye');b.classList.toggle('on',show);
    b.setAttribute('aria-pressed',String(show));b.setAttribute('aria-label',show?'Hide password':'Show password');
    b.title=show?'Hide password':'Show password';input.focus({preventScroll:true});
  }});
}
function nav(){
 if(profile.role==='admin')return ['Accounts','Notifications','My Account','Audit log'];
 if(profile.role==='dean')return ['Dashboard','Partners','MOAs','Reports','Notifications','My Account'];
 if(profile.role==='staff')return ['Dashboard','Partners','MOAs','Reports','Archive','Notifications','My Account'];
 return ['Dashboard','Partners','MOAs','Reports','Archive','Notifications','Accounts','My Account','Audit log','Settings'];
}
const initials=n=>String(n||'?').trim().split(/\s+/).slice(0,2).map(w=>w[0]||'').join('').toUpperCase()||'?';
const when=d=>{const x=new Date(d);return Number.isNaN(x.getTime())?'':x.toLocaleString()};
function notifItem(n){
 return `<div class="notif-item${n.read_at?'':' unread'}"><div><b>${esc(n.title)}</b><p>${esc(n.detail||'')}</p><small>${esc(when(n.created_at))}</small></div></div>`;
}
function paintBell(){
 const count=$('#bellCount');
 if(count){count.textContent=String(unread);count.hidden=unread===0}
 const list=$('#notifList');
 if(list)list.innerHTML=notifications.slice(0,8).map(notifItem).join('')||'<p class="notif-empty">No notifications.</p>';
}
/* Notifications need the `notifications` table + `sync_notifications()` RPC
   in Supabase. If the deployed project is missing them PostgREST answers 404
   (PGRST202/PGRST205). Cache that failure for the session so navigating the
   sidebar does not spam the console with the same 404 on every render, and
   log one actionable warning instead. The real fix is running
   supabase/fix-notifications-404.sql in Supabase -> SQL Editor. */
let notifUnavailable=false;
/* Any of these means the deployed Supabase project is missing schema the app
   expects: 42P01 missing table, 42703 missing column (e.g. profiles.dept),
   42883 missing function, PGRST202/PGRST205 not in PostgREST's cache. They all
   disappear once the repair SQL has been run, so they are cached as one
   condition instead of spamming the console on every render. */
const isMissingDbObject=e=>{
  const code=String(e?.code||''), msg=String(e?.message||e||'');
  return ['PGRST202','PGRST205','42P01','42703','42883','404'].includes(code)
    ||/could not find (the )?(table|function)|has no field|does not exist|404/i.test(msg);
};
const NOTIF_FIX_HINT='Notifications need part of the Supabase schema that this project is missing (the notifications table, sync_notifications(), or profiles.dept). Fix: Supabase -> SQL Editor -> run supabase/fix-notifications-404.sql -> reload the page.';
async function loadNotifications(){
 if(notifUnavailable){notifications=[];unread=0;return}
 try{
  const sync=await s.rpc('sync_notifications');
  if(sync.error)throw sync.error;
  const res=await s.from('notifications').select('*').order('created_at',{ascending:false}).order('id',{ascending:false}).limit(50);
  if(res.error)throw res.error;
  notifications=res.data||[];
  unread=notifications.filter(n=>!n.read_at).length;
 }catch(e){
  notifications=[];unread=0;
  if(isMissingDbObject(e)){
    notifUnavailable=true;
    console.warn('[PU] '+NOTIF_FIX_HINT);
  }else{
    console.warn('[PU] Could not load notifications:',e?.message||e);
  }
 }
}
async function markAllRead(){
 if(notifUnavailable){notify('Notifications are unavailable. Run supabase/fix-notifications-404.sql in Supabase, then reload.');return}
 try{
  const res=await s.rpc('mark_notifications_read',{p_ids:null});
  if(res.error)throw res.error;
  const stamp=new Date().toISOString();
  notifications=notifications.map(n=>n.read_at?n:{...n,read_at:stamp});
  unread=0;
 }catch(e){
  if(isMissingDbObject(e)){
    notifUnavailable=true;
    console.warn('[PU] '+NOTIF_FIX_HINT);
    notify('Notifications are unavailable. Run supabase/fix-notifications-404.sql in Supabase, then reload.');
  }else{
    notify(e.message||'Could not mark notifications as read.');
  }
 }
}
document.addEventListener('click',e=>{
 const p=$('#notifPanel');
 if(p&&!p.hidden&&!e.target.closest('.notif-wrap'))p.hidden=true;
});
async function render(){try{await load();await loadNotifications();app.className='';
 const links=nav().map(n=>`<button type="button" class="sidebar-link${page===n?' active':''}" data-page="${n}" title="${n}">${icon(PAGES[n]?.icon||'dashboard')}<span class="nav-label">${n}</span></button>`).join('');
 const collapsed=localStorage.getItem('pu.nav')==='collapsed';
 document.body.classList.toggle('sidebar-collapsed',collapsed);
 app.innerHTML=`<div class="shell"><nav class="sidebar" id="sidebar" aria-label="Main navigation">
  <div class="sidebar-top"><a class="sidebar-brand" href="#" id="home">${lockup()}</a><button type="button" class="sidebar-mobile-close" id="sidebarClose" aria-label="Close menu">${icon('close')}</button></div>
  <div class="sidebar-nav">${links}</div>
  <div class="sidebar-bottom"><button type="button" class="nav-user signout" id="logout" title="Sign out"><span class="nav-avatar">${esc(initials(profile.name))}</span><span class="nav-user-text"><b class="nav-user-name">${esc(profile.name)}</b><small>${esc(roles[profile.role])}</small></span>${icon('logout','chevron')}</button></div>
 </nav>
 <button type="button" class="sidebar-toggle" id="sidebarToggle" aria-label="Collapse navigation">${icon('sidebar')}</button>
 <div class="sidebar-toggle-bar"><div class="brand-mini"><img class="brand-mini-logo" src="${CREST_LIGHT}" alt="" aria-hidden="true"><span>Partnership Portal</span></div><button type="button" class="sidebar-toggle" id="sidebarToggleMobile" aria-label="Open navigation">${icon('menu')}</button></div>
 <main class="page-main"><div class="page-top"><div><div class="eyebrow">Panpacific University partnership portal</div><h1>${page}</h1></div>
  <div class="notif-wrap">
   <button type="button" class="bell-btn" id="bell" aria-label="Notifications" aria-expanded="false">${icon('bell')}<span class="bell-count" id="bellCount" hidden>0</span></button>
   <div class="notif-panel" id="notifPanel" hidden>
    <div class="notif-head"><b>Notifications</b><button type="button" class="linklike" id="markAll">Mark all read</button></div>
    <div class="notif-list" id="notifList"></div>
    <button type="button" class="notif-all" id="viewAllNotif">View all notifications</button>
   </div>
  </div></div><section class="content"><div id="view"></div></section></main></div>`;
 document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>{page=b.dataset.page;document.body.classList.remove('nav-open');render()});
 $('#home').onclick=e=>{e.preventDefault();page=profile.role==='admin'?'Accounts':'Dashboard';render()};
 const bell=$('#bell'),panel=$('#notifPanel');
 if(bell&&panel){
  paintBell();
  bell.onclick=async e=>{e.stopPropagation();const open=panel.hidden;panel.hidden=!open;bell.setAttribute('aria-expanded',String(open));if(open){await markAllRead();paintBell();}};
  panel.onclick=e=>e.stopPropagation();
  $('#markAll').onclick=async e=>{e.stopPropagation();await markAllRead();paintBell();};
  $('#viewAllNotif').onclick=()=>{panel.hidden=true;page='Notifications';render();};
 }
 $('#logout').onclick=()=>{if(confirm('Sign out of the partnership portal?'))signOut()};
 $('#sidebarToggle').onclick=()=>{const c=document.body.classList.toggle('sidebar-collapsed');localStorage.setItem('pu.nav',c?'collapsed':'open');document.getElementById('sidebar').classList.toggle('collapsed',c)};
 document.getElementById('sidebar').classList.toggle('collapsed',collapsed);
 const openNav=()=>{document.getElementById('sidebar').classList.add('mobile-open');document.body.classList.add('nav-open')};
 const closeNav=()=>{document.getElementById('sidebar').classList.remove('mobile-open');document.body.classList.remove('nav-open')};
 $('#sidebarToggleMobile').onclick=openNav;
 $('#sidebarClose').onclick=closeNav;
 document.body.onclick=e=>{if(e.target===document.body&&document.body.classList.contains('nav-open'))closeNav()};
 await view()}catch(e){if(document.getElementById('startup'))fail(e);else notify(e.message)}}

/* ---------- generic dialog used by MOA/account forms ---------- */
/* Inline, modal-visible error banner. Used instead of a toast whenever the
   failure happens while a dialog is open. */
function formError(form,message){
 if(!form)return notify(message);
 let box=form.querySelector(':scope > .form-error-banner');
 if(!box){
   box=document.createElement('div');
   box.className='form-error-banner';
   box.setAttribute('role','alert');
   form.insertBefore(box,form.querySelector('.modal-actions'));
 }
 box.textContent=String(message||'Could not save.');
 box.hidden=false;
 try{box.scrollIntoView?.({block:'nearest'})}catch(ignore){}
 return box;
}
function dialog(title,body,submit,{label='Save',success='Saved successfully'}={}){
 openModal(`<form id="form" novalidate><h2 id="modalTitle">${title}</h2>${body}<div class="modal-actions"><button type="button" id="close">Close</button>${submit?`<button type="submit" class="primary">${label}</button>`:''}</div></form>`);
 attachValidation(modalEl);wirePasswordToggles(modalEl);
 const form=$('#form');
 $('#close').onclick=()=>closeModal();
 form.onsubmit=async e=>{
  e.preventDefault();
  if(!submit||form.dataset.busy==='1')return;
  if(!checkForm(form))return;
  form.dataset.busy='1';
  const btn=form.querySelector('button[type="submit"]');
  const restore=busy(btn,'Saving...');
  try{const result=await submit(new FormData(form));if(result===false)return;closeModal();await render();notify(success)}
  /* Show the failure inside the open dialog: #toast sits below the modal
     overlay (z-index 3000 vs 4000), so a toast raised while the form is open is
     hidden behind it and the form looks like it silently did nothing. */
  catch(err){formError(form,err?.message||'Could not save the record.')}
  finally{delete form.dataset.busy;if(btn.isConnected){restore();refreshSubmitState(form)}}
 };
}

/* ============================================================================
   MOA form: partner combobox, department, category, date signed, optional
   expiration, optional PDF. Status is never an input.
   ============================================================================ */
async function ensurePartner(name){
  /* A new partner is stored together with its first MOA. Failure here is not
     fatal: the MOA still gets the partner name and the list is rebuilt from it. */
  const {error}=await s.from('partners').insert({name});
  if(error&&!/duplicate key|unique|already exists/i.test(String(error.message))&&!['42P01','42501'].includes(String(error.code)))throw error;
}
function wirePartnerCombo(){
 const input=$('#partnerInput'), hidden=$('#partnerValue'), list=$('#partnerList'), hint=$('#partnerHint');
 if(!input||!hidden||!list)return;
 const base=[...partners];
 let opts=[], active=-1;
 const close=()=>{list.hidden=true;input.setAttribute('aria-expanded','false');active=-1};
 const paint=()=>{
  const q=input.value.trim(), lower=q.toLowerCase();
  opts=base.filter(p=>!q||p.toLowerCase().includes(lower)).map(p=>({kind:'partner',value:p,label:p}));
  const exact=base.find(p=>p.toLowerCase()===lower);
  if(q&&!exact)opts.push({kind:'new',value:q,label:`+ Add “${q}” as new partner`});
  if(q&&exact){hint.textContent=`“${exact}” is already in the list — the saved spelling will be used.`;hint.classList.remove('new')}
  else if(q){
   const sim=similarPartners(q);
   if(sim.length){hint.textContent=`Similar saved partner: “${sim[0]}”. Check the spelling before adding a new one.`;hint.classList.add('new')}
   else{hint.textContent=`New partner “${q}” will be added to the list with this MOA.`;hint.classList.add('new')}
  }
  else{hint.textContent=`Type to search the ${base.length} saved partners, or add a new one.`;hint.classList.remove('new')}
  list.innerHTML=opts.length
    ?opts.map((o,i)=>`<li role="option" id="partner-opt-${i}" data-index="${i}" aria-selected="false" class="combo-option${o.kind==='new'?' combo-new':''}">${esc(o.label)}</li>`).join('')
    :'<li class="combo-empty" aria-disabled="true">No partners match your search.</li>';
  active=-1;
  list.hidden=false;
  input.setAttribute('aria-expanded','true');
 };
 const choose=i=>{
  const o=opts[i];if(!o)return;
  input.value=o.value;hidden.value=o.value;
  showErr(input,fieldMessage(input));
  hint.textContent=o.kind==='new'?`New partner “${o.value}” will be added to the list with this MOA.`:`Selected “${o.value}”.`;
  hint.classList.toggle('new',o.kind==='new');
  close();
 };
 const setActive=i=>{
  const items=[...list.querySelectorAll('[data-index]')];
  if(!items.length)return;
  active=(i+items.length)%items.length;
  items.forEach((li,n)=>{li.classList.toggle('active',n===active);li.setAttribute('aria-selected',String(n===active))});
  input.setAttribute('aria-activedescendant',items[active].id);
  items[active].scrollIntoView({block:'nearest'});
 };
 input.addEventListener('focus',paint);
 input.addEventListener('input',()=>{hidden.value=input.value.trim();paint();showErr(input,fieldMessage(input))});
 input.addEventListener('keydown',e=>{
  if(e.key==='ArrowDown'){e.preventDefault();if(list.hidden)paint();setActive(active+1);return}
  if(e.key==='ArrowUp'){e.preventDefault();if(list.hidden)paint();setActive(active<=0?list.querySelectorAll('[data-index]').length-1:active-1);return}
  if(e.key==='Enter'&&!list.hidden){e.preventDefault();choose(active>=0?active:(opts.length===1?0:0));return}
  if(e.key==='Escape'){if(!list.hidden){e.stopPropagation();close()}return}
  if(e.key==='Tab')close();
 });
 list.addEventListener('click',e=>{const li=e.target.closest('[data-index]');if(li)choose(Number(li.dataset.index))});
 list.addEventListener('mousemove',e=>{const li=e.target.closest('[data-index]');if(li)setActive(Number(li.dataset.index))});
 input.addEventListener('blur',()=>setTimeout(close,140));
}
const normPartner=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,' ').trim();
function editDistance(a,b){
 const m=a.length,n=b.length;
 if(!m)return n;if(!n)return m;
 let prev=Array.from({length:n+1},(_,i)=>i);
 for(let i=1;i<=m;i++){
  const cur=[i];
  for(let j=1;j<=n;j++)cur[j]=Math.min(prev[j]+1,cur[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));
  prev=cur;
 }
 return prev[n];
}
function similarPartners(name){
 const n=normPartner(name);
 if(n.length<3)return[];
 return partners.filter(p=>{
  const q=normPartner(p);
  if(!q)return false;
  if(q===n)return true;
  const min=Math.min(n.length,q.length);
  return q.includes(n)||n.includes(q)||editDistance(n,q)<=(min<5?1:2);
 }).sort((a,b)=>editDistance(n,normPartner(a))-editDistance(n,normPartner(b))).slice(0,3);
}
function partnerForm(currentName=''){
 const isEdit=!!currentName;
 dialog(isEdit?'Edit partner':'Add partner',`
  <div class="form-group">
    <label for="newPartnerName">Partner name</label>
    <input id="newPartnerName" name="name" type="text" required data-required="1" data-validate="text" data-rule="partner" maxlength="160" autocomplete="off" value="${esc(currentName)}" placeholder="e.g. Panpacific University">
    <p class="form-hint">${isEdit?'The new name is saved on the partner and all of its existing MOAs.':'Add a partner to the directory before recording its MOA.'}</p>
    <p class="field-error" hidden></p>
  </div>
 `,async f=>{
  const name=clean(f.get('name'));
  if(!name)throw Error('Enter the partner name.');
  if(name.length>160)throw Error('Partner name is too long.');
  if(!PARTNER_RE.test(name))throw Error('Partner name can only use letters, numbers, spaces and . , \' & ( ) / # + - .');
  const existing=partners.find(p=>p.toLowerCase()===name.toLowerCase()&&p!==currentName);
  if(existing)throw Error(`“${existing}” is already in the partner list.`);
  if(isEdit){
   if(name===currentName)return;
   /* The RPC renames the directory row and every MOA with the old name in one
      transaction. It also re-checks the role and duplicate name server-side. */
   const result=await s.rpc('rename_partner',{p_old_name:currentName,p_new_name:name});
   if(result.error){
    const m=String(result.error.message||result.error);
    if(result.error.code==='PGRST202'||(/could not find the function/i.test(m)&&/rename_partner/i.test(m)))throw Error('Partner editing needs a database update. Run supabase/fix-partner-rename.sql in the Supabase SQL Editor, then retry.');
    throw result.error;
   }
  }else{
   const {error}=await s.from('partners').insert({name});
   if(error){
    if(String(error.code)==='23505'||/duplicate key|unique|already exists/i.test(String(error.message)))throw Error('That partner is already in the list.');
    throw error;
   }
   partners.push(name);
   partners.sort((a,b)=>a.localeCompare(b,'en',{sensitivity:'base'}));
  }
 },{label:isEdit?'Save changes':'Add partner',success:isEdit?'Partner updated successfully.':'Partner added successfully.'});
}
/* Department pickers: active departments only, but a record or account that
   still points at a deactivated department keeps that value selected, so
   saving the form cannot silently move it to another department. */
const deptChoices=current=>{
 const list=departments.map(d=>({value:d,label:d}));
 if(current&&!departments.includes(current))list.push({value:current,label:`${current} (deactivated)`});
 return list;
};
const deptOption=(o,current)=>`<option value="${esc(o.value)}" ${o.value===current?'selected':''}>${esc(o.label)}</option>`;
function deptTable(){
 return `<div class="table-wrap"><table><thead><tr><th>Department</th><th>Status</th><th>Actions</th></tr></thead><tbody>${deptRows.map(d=>`<tr><td data-label="Department">${esc(d.name)}</td><td data-label="Status"><span class="pill ${d.active?'Active':'Inactive'}">${d.active?'Active':'Deactivated'}</span></td><td data-label="Actions"><button type="button" data-dept-rename="${esc(d.name)}">Rename</button> <button type="button" data-dept-toggle="${esc(d.name)}" data-active="${d.active?'1':'0'}">${d.active?'Deactivate':'Reactivate'}</button></td></tr>`).join('')}</tbody></table></div>`;
}
function wireDepartments(){
 document.querySelectorAll('[data-dept-rename]').forEach(b=>b.onclick=()=>renameDepartment(b.dataset.deptRename));
 document.querySelectorAll('[data-dept-toggle]').forEach(b=>b.onclick=()=>toggleDepartment(b.dataset.deptToggle,b.dataset.active==='1'));
}
function renameDepartment(name){
 dialog('Rename department',`
  <p>Every MOA and account that uses <b>${esc(name)}</b> will use the new name.</p>
  <div class="form-group"><label for="deptNewName">New name</label><input id="deptNewName" name="name" required data-required="1" data-validate="text" data-rule="alnum" maxlength="80" value="${esc(name)}"><p class="field-error" hidden></p></div>
 `,async f=>{
  const next=clean(f.get('name'));
  if(!next||next===name)throw Error('Enter a different department name.');
  try{check(await s.rpc('rename_department',{p_old_name:name,p_new_name:next}))}
  catch(e){
   if(e.code==='PGRST202'||/rename_department/i.test(e.message||''))throw Error('Renaming needs a database update. Run supabase/schema.sql in the Supabase SQL Editor, then try again.');
   throw e;
  }
 },{label:'Rename',success:'Department renamed'});
}
async function toggleDepartment(name,isActive){
 const msg=isActive?`Deactivate ${name}? Its MOAs stay as they are, but no new MOA or account can use it.`:`Reactivate ${name}?`;
 if(!confirm(msg))return;
 try{check(await s.from('departments').update({active:!isActive}).eq('name',name));await render();notify(isActive?'Department deactivated':'Department reactivated')}
 catch(e){notify(e.message)}
}
function recordForm(r={}){
 const isNew=!r.id;
 const deptOptions=`<option value="">Select department</option>`+deptChoices(r.dept).map(o=>deptOption(o,r.dept)).join('');
 const catOptions=`<option value="">Select category</option>`+['Local','International'].map(c=>`<option ${c===r.category?'selected':''}>${esc(c)}</option>`).join('');
 dialog(isNew?'Add MOA':'Edit MOA',`
  <div class="form-group">
    <label for="moaTitle">MOA title</label>
    <input id="moaTitle" name="title" type="text" required data-required="1" data-validate="text" maxlength="200" autocomplete="off" value="${esc(r.title||'')}" placeholder="e.g. Academic Partnership Agreement 2026">
    <p class="form-hint">Type the title of the MOA while uploading the signed copy.</p>
    <p class="field-error" hidden></p>
  </div>
  <div class="form-group">
    <label for="partnerInput">Partner name</label>
    <div class="combo" id="partnerCombo">
      <input id="partnerInput" type="text" role="combobox" aria-expanded="false" aria-controls="partnerList" aria-autocomplete="list" autocomplete="off" autocapitalize="words" spellcheck="false" placeholder="Search or type a partner name" value="${esc(r.name||'')}" required data-required="1" data-validate="text" data-rule="partner">
      <input type="hidden" name="name" id="partnerValue" value="${esc(r.name||'')}">
      <ul class="combo-list" id="partnerList" role="listbox" aria-label="Partner names" hidden></ul>
    </div>
    <p class="form-hint" id="partnerHint">${r.name?`“${esc(r.name)}” is an existing partner — the saved spelling will be used.`:`Type to search the ${partners.length} saved partners, or add a new one.`}</p>
    <p class="field-error" hidden></p>
  </div>
  <div class="form-group"><label for="partnerDept">Department</label><select id="partnerDept" name="dept" required data-required="1" data-validate="select">${deptOptions}</select><p class="field-error" hidden></p></div>
  <div class="form-group"><label for="partnerCategory">Category</label><select id="partnerCategory" name="category" required data-required="1" data-validate="select">${catOptions}</select><p class="field-error" hidden></p></div>
  <div class="form-group"><label for="moaSigned">Date signed</label><input id="moaSigned" type="date" name="signed" required data-required="1" data-validate="date" data-rule="date" data-no-future="1" value="${esc(r.signed||'')}" max="${todayPH()}"><p class="field-error" hidden></p></div>
  <div class="form-group"><label for="moaExpiry">Expiration date <span class="optional">(optional)</span></label><input id="moaExpiry" type="date" name="expiry" data-validate="date" data-rule="date" data-expiry="1" value="${esc(r.expiry||'')}" min="${esc(r.signed||'')}"><p class="form-hint">Leave empty if the MOA has no expiration date.</p><p class="field-error" hidden></p></div>
  <div class="form-group"><label for="moaFile">Signed MOA copy <span class="optional">(optional PDF, max 10 MB)</span></label><input id="moaFile" type="file" name="file" accept="application/pdf" data-validate="file">${r.file_path?`<p class="form-hint">Current file: <b>${esc(r.file_name||fileNameFromPath(r.file_path))}</b>. Choose a PDF only to replace it; leave empty to keep it.</p>`:''}<p class="field-error" hidden></p></div>
  <p class="form-hint">Status is not entered here. It is computed from the current Philippine date: Active until the expiration date passes, then Inactive. An MOA without an expiration date stays Active until the Authorized Staff mark it Inactive.</p>
 `,async f=>{
  const title=clean(f.get('title'));
  if(!title)throw Error('Enter the MOA title.');
  if(title.length>200)throw Error('MOA title is too long.');
  const typed=clean(f.get('name'));
  if(!typed)throw Error('Choose or type a partner name.');
  if(typed.length>160)throw Error('Partner name is too long.');
  if(!PARTNER_RE.test(typed))throw Error('Partner name can only use letters, numbers, spaces and . , \' & ( ) / # + - .');
  const known=partners.find(p=>p.toLowerCase()===typed.toLowerCase());
  /* FormData reads an <input type="date"> as ISO yyyy-mm-dd regardless of the
     dd/mm/yyyy shown by the browser. Empty optional expiration stays null. */
  const signed=String(f.get('signed')||'').trim();
  const expiry=String(f.get('expiry')||'').trim();
  const dept=String(f.get('dept')||'').trim();
  const category=String(f.get('category')||'').trim();
  if(!dept||!category||!signed)throw Error('Complete the required fields.');
  if(!isDate(signed)||signed>todayPH())throw Error('Choose a valid date signed that is not in the future.');
  if(expiry&&!isDate(expiry))throw Error('Choose a valid expiration date.');
  if(expiry&&expiry<signed)throw Error('Expiration date cannot be earlier than the date signed.');
  const payload={title,name:known||typed,dept,category,signed,expiry:expiry||null};
  const similar=known?[]:similarPartners(payload.name);
  if(similar.length&&!confirm(`This partner name looks like an existing one:\n\n${similar.join('\n')}\n\nSave “${payload.name}” as a new partner anyway?`))return false;
  let uploadedPath=null;
  try{
   const file=f.get('file');
   if(file&&typeof file.name==='string'&&file.name){
    const fileMessage=moaFileError(file);
    if(fileMessage)throw Error(fileMessage);
    const fileName=storageFileName(file.name);
    const path=`${crypto.randomUUID()}/${fileName}`;
    check(await s.storage.from('moa-documents').upload(path,file,{contentType:'application/pdf',upsert:false}));
    uploadedPath=path;
    payload.file_path=path;
    let displayName=clean(file.name).replace(/[\\/]/g,'_').slice(0,255);
    if(!/\.pdf$/i.test(displayName))displayName=fileName;
    payload.file_name=displayName||fileName;
   }
   if(!known)await ensurePartner(payload.name);
   await api('/api/moas',{...payload,id:r.id,action:r.id?'update':'create'});
   if(!known&&!partners.some(p=>p.toLowerCase()===payload.name.toLowerCase())){
    partners.push(payload.name);
    partners.sort((a,b)=>a.localeCompare(b,'en',{sensitivity:'base'}));
   }
  }catch(err){
   /* Remove only the newly uploaded object if the record was not saved; the
      server does the same and removes the replaced old file after a success. */
   if(uploadedPath)try{await s.storage.from('moa-documents').remove([uploadedPath])}catch(ignore){}
   throw err;
  }
 },{label:isNew?'Save MOA':'Update MOA'});
 wirePartnerCombo();
}
async function wireSignedCopy(r){
 const status=$('#fileStatus');
 try{
  const name=r.file_name||fileNameFromPath(r.file_path);
  const bucket=s.storage.from('moa-documents');
  const view=check(await bucket.createSignedUrl(r.file_path,60*60));
  const download=check(await bucket.createSignedUrl(r.file_path,60*60,{download:name}));
  const open=$('#openFile'), save=$('#downloadFile'), frame=$('#pdfPreview');
  if(!open||!save||!frame)return;
  open.href=view.signedUrl;open.removeAttribute('aria-disabled');
  save.href=download.signedUrl;save.setAttribute('download',name);save.removeAttribute('aria-disabled');
  frame.src=view.signedUrl;frame.hidden=false;
  if(status)status.hidden=true;
 }catch(e){
  if(status){status.className='field-error';status.hidden=false;status.textContent=e.message||'Could not open the signed copy.'}
 }
}
function detail(r){
 const hasFile=!!r.file_path;
 const name=r.file_name||fileNameFromPath(r.file_path);
 dialog('Agreement details',`<div class="detail-grid">
  <p><span>MOA title</span><b>${esc(r.title||'—')}</b></p>
  <p><span>Partner</span><b>${esc(r.name)}</b></p>
  <p><span>Department</span><b>${esc(r.dept)}</b></p>
  <p><span>Category</span><b>${esc(r.category)}</b></p>
  <p><span>Date signed</span><b>${esc(r.signed)}</b></p>
  <p><span>Expiration</span><b>${esc(r.expiry||'No expiration date')}</b></p>
  <p><span>Status</span><b><span class="pill ${r.status}">${esc(r.status)}</span>${r.marked_inactive?' <span class="pill manual">Marked inactive</span>':''}</b></p>
  ${r.marked_inactive?`<p><span>Inactive reason</span><b>${esc(r.inactive_reason||'—')}</b></p><p><span>Inactive date</span><b>${esc(r.inactive_date||'—')}</b></p>`:''}
 </div>
 <h3>Renewal history</h3>${(r.history||[]).map(h=>`<p>${esc(h.signed)} – ${esc(h.expiry)}</p>`).join('')||'<p class="muted">No previous dates.</p>'}
 <section class="signed-file" aria-labelledby="signedFileTitle"><h3 id="signedFileTitle">Signed MOA copy</h3>
  ${hasFile?`<p class="file-name"><b>${esc(name)}</b></p>
   <div class="file-actions">
    <a id="openFile" class="btn btn-outline" target="_blank" rel="noopener noreferrer" aria-disabled="true">Open in new tab</a>
    <a id="downloadFile" class="btn btn-outline" aria-disabled="true">Download</a>
   </div>
   <iframe id="pdfPreview" class="pdf-frame" title="Signed MOA PDF preview" hidden></iframe>
   <p id="fileStatus" class="form-hint" role="status">Preparing secure preview…</p>`:'<p class="muted">No signed copy uploaded.</p>'}
 </section>`,null);
 if(hasFile)wireSignedCopy(r);
}
const visible=()=>records.filter(r=>(page==='Archive'?r.archived:!r.archived)&&(!filter.q||`${r.title||''} ${r.name}`.toLowerCase().includes(filter.q.toLowerCase()))&&(!filter.dept||r.dept===filter.dept)&&(!filter.category||r.category===filter.category)&&(!filter.status||(filter.status==='Expiring soon'?r.expiring:r.status===filter.status)));
function rowActions(r){
 let a=`<button data-view="${r.id}">View</button>`;
 if(!edit())return a;
 if(r.archived)return a+` <button data-restore="${r.id}">Restore</button>`;
 if(page==='Reports')return a;
 return a+` <button data-edit="${r.id}">Edit</button>${r.marked_inactive?` <button data-activate="${r.id}">Set active</button>`:` <button data-inactivate="${r.id}">Mark inactive</button>`} <button data-archive="${r.id}">Archive</button>`;
}
function table(rows){return `<div class="table-wrap"><table><thead><tr><th>MOA title</th><th>Partner</th><th>Department</th><th>Category</th><th>Signed</th><th>Expires</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows.map(r=>`<tr><td data-label="MOA title">${esc(r.title||'—')}</td><td data-label="Partner">${esc(r.name)}</td><td data-label="Department">${esc(r.dept)}</td><td data-label="Category">${esc(r.category)}</td><td data-label="Signed">${esc(r.signed)}</td><td data-label="Expires">${esc(r.expiry||'—')}</td><td data-label="Status"><span class="pill ${r.status}">${r.status}</span>${r.archived?' <span class="pill manual">Archived</span>':''}${r.marked_inactive?' <span class="pill manual">Marked</span>':''}${r.expiring?' <span class="pill warning">Expiring soon</span>':''}</td><td data-label="Actions">${rowActions(r)}</td></tr>`).join('')||'<tr><td colspan="8">No records found.</td></tr>'}</tbody></table></div>`}
function bindRows(){
 const actions=[
  ['view',detail],
  ['edit',recordForm],
  ['inactivate',r=>{
   dialog('Mark MOA inactive',`
    <p>Tell why this MOA is being marked Inactive. The record itself is kept.</p>
    <div class="form-group"><label for="inactiveReason">Reason</label><textarea id="inactiveReason" name="reason" rows="3" required data-required="1" data-validate="text" maxlength="500"></textarea><p class="field-error" hidden></p></div>
    <div class="form-group"><label for="inactiveDate">Date marked inactive</label><input id="inactiveDate" name="inactive_date" type="date" required data-required="1" data-validate="date" data-rule="date" value="${todayPH()}" max="${todayPH()}"><p class="field-error" hidden></p></div>
   `,async f=>{
    const reason=clean(f.get('reason')), date=String(f.get('inactive_date')||'').trim();
    if(!reason)throw Error('Enter the reason for marking this MOA inactive.');
    if(!date)throw Error('Choose the date this MOA was marked inactive.');
    check(await s.from('moas').update({marked_inactive:true,inactive_reason:reason,inactive_date:date}).eq('id',r.id));
   },{label:'Mark inactive'});
  }],
  ['activate',async r=>{if(!confirm('Set this MOA back to Active?'))return;try{check(await s.from('moas').update({marked_inactive:false}).eq('id',r.id));await render();notify('MOA set to Active')}catch(e){notify(e.message)}}],
  ['archive',async r=>{if(confirm('Archive this agreement? It stays stored but leaves the active lists.')){try{check(await s.from('moas').update({archived:true}).eq('id',r.id));await render()}catch(e){notify(e.message)}}}],
  ['restore',async r=>{if(!confirm('Restore this agreement to the active lists?'))return;try{await api('/api/moas',{action:'restore',id:r.id});await render();notify('Record restored')}catch(e){notify(e.message)}}]
 ];
 for(const [key,fn] of actions)document.querySelectorAll(`[data-${key}]`).forEach(b=>b.onclick=()=>fn(records.find(r=>String(r.id)===b.dataset[key])));
}
async function api(path,body){
 const {data:{session}}=await s.auth.getSession();
 if(!session)throw Error('Your session expired. Sign in again and retry.');
 const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},body:JSON.stringify(body)});
 /* The API can answer with an HTML error page (bad deployment, proxy timeout),
    so never assume the body is JSON - a parse failure would hide the real cause. */
 let d=null;
 try{d=await r.json()}catch(parseError){
   const e=Error('The server did not return a usable response (HTTP '+r.status+'). Check the Vercel function logs, then retry.');
   e.status=r.status;throw e;
 }
 if(!r.ok){
   const e=Error(d?.error||'Request failed (HTTP '+r.status+')');
   e.status=r.status;e.detail=d?.detail;
   throw e;
 }
 return d;
}
let excelJsPromise=null;
function loadExcelJS(){
 if(window.ExcelJS?.Workbook)return Promise.resolve(window.ExcelJS);
 if(!excelJsPromise)excelJsPromise=new Promise((resolve,reject)=>{
  const script=document.createElement('script');
  script.src='vendor/exceljs.min.js';
  script.async=true;
  script.onload=()=>window.ExcelJS?.Workbook?resolve(window.ExcelJS):reject(Error('Excel export library did not load.'));
  script.onerror=()=>{excelJsPromise=null;reject(Error('Excel export library did not load.'))};
  document.head.appendChild(script);
 });
 return excelJsPromise;
}
async function exportExcelReport(){
 /* visible() applies the search, department, category and status filters. */
 check(await s.rpc('log_report'));
 const ExcelJS=await loadExcelJS();
 const {buffer}=await createMoaWorkbook(ExcelJS,visible());
 const url=URL.createObjectURL(new Blob([buffer],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
 const a=document.createElement('a');
 a.href=url;a.download=reportFileName(todayPH());document.body.appendChild(a);a.click();a.remove();
 setTimeout(()=>URL.revokeObjectURL(url),1000);
}
let dashboardCharts=[];
function drawDashboardCharts(live,perDept){if(!window.Chart)return;dashboardCharts.forEach(c=>c.destroy());dashboardCharts=[];
 const make=(id,emptyId,labels,datasets,type)=>{const has=datasets.some(d=>d.data.some(n=>n>0));document.getElementById(id).hidden=!has;document.getElementById(emptyId).hidden=has;if(!has)return;dashboardCharts.push(new Chart(document.getElementById(id),{type,data:{labels,datasets},options:{responsive:true,plugins:{legend:{position:'bottom'}}}}))};
 make('deptChart','deptNoData',perDept.map(d=>d.dept),[{label:'Active',data:perDept.map(d=>d.active),backgroundColor:'#32805a'},{label:'Inactive',data:perDept.map(d=>d.inactive),backgroundColor:'#8b9298'}],'bar');
 make('categoryChart','categoryNoData',['Local','International'],[{data:['Local','International'].map(c=>live.filter(r=>r.category===c).length),backgroundColor:['#32805a','#1b4557']}],'doughnut');
 const start=new Date(`${todayPH()}T00:00:00`),labels=[],counts=[];for(let i=0;i<12;i++){const d=new Date(start.getFullYear(),start.getMonth()+i,1);labels.push(d.toLocaleString('en',{month:'short',year:'2-digit'}));counts.push(live.filter(r=>r.status==='Active'&&r.expiry&&String(r.expiry).slice(0,7)===`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`).length)}
 make('expiryChart','expiryNoData',labels,[{label:'Active MOAs expiring',data:counts,backgroundColor:'#d68d37'}],'bar');}
async function openMoaImport(){
 if(!window.XLSX)return notify('Excel reader did not load. Reload and try again.');
 const input=document.createElement('input');input.type='file';input.accept='.xlsx,.xls';input.onchange=async()=>{
  const file=input.files?.[0];if(!file)return;
  try{const data=await file.arrayBuffer(),wb=XLSX.read(data,{type:'array',cellDates:false}),sheet=wb.Sheets[wb.SheetNames[0]],rows=XLSX.utils.sheet_to_json(sheet,{defval:'',raw:false});
   const keys=['MOA Title','Partner Name','Department','Category','Date Signed','Expiration Date (optional)'];
   const mapped=rows.map(x=>({title:x[keys[0]],name:x[keys[1]],dept:x[keys[2]],category:x[keys[3]],signed:excelDate(x[keys[4]]),expiry:excelDate(x[keys[5]])}));
   const preview=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${(await s.auth.getSession()).data.session?.access_token||''}`},body:JSON.stringify({rows:mapped,preview:true})});
   const payload=await preview.json();if(!preview.ok&& !payload.results)throw Error(payload.error||'Could not validate workbook.');
   const results=payload.results||[];const html=results.map(r=>`<tr><td>${r.row}</td><td>${esc(mapped[r.row-2]?.title)}</td><td>${esc(mapped[r.row-2]?.name)}</td><td>${esc(r.status)}</td><td>${esc(r.message)}</td></tr>`).join('');
   modalEl.hidden=false;modalEl.innerHTML=`<div class="modal-card"><h2>Import preview</h2><p>Review every row. Rows with errors must be corrected and uploaded again.</p><div class="table-wrap"><table><thead><tr><th>Row</th><th>MOA Title</th><th>Partner</th><th>Status</th><th>Message</th></tr></thead><tbody>${html}</tbody></table></div><div class="form-actions"><button id="cancelImport">Cancel</button><button class="primary" id="confirmImport" ${results.some(x=>x.status==='Error')?'disabled':''}>Import valid rows</button></div></div>`;
   $('#cancelImport').onclick=()=>{modalEl.hidden=true};$('#confirmImport').onclick=async()=>{try{const out=await api('/api/import',{rows:mapped});downloadImportErrors(out.results||[]);modalEl.hidden=true;notify(`${out.imported} imported, ${out.skipped} skipped`);await render()}catch(e){notify(e.message)}};
  }catch(e){notify(e.message||'Could not read workbook.')}
 };input.click();
}
function excelDate(v){if(v==null||v==='')return '';if(/^\\d{4}-\\d{2}-\\d{2}$/.test(String(v)))return String(v);if(window.XLSX?.SSF){const n=Number(v);if(Number.isFinite(n)){const d=XLSX.SSF.parse_date_code(n);if(d)return `${d.y}-${String(d.m).padStart(2,'0')}-${String(d.d).padStart(2,'0')}`}}const d=new Date(v);return Number.isNaN(d.getTime())?'':`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`}
function downloadImportErrors(rows){const errors=rows.filter(r=>r.status!=='Valid');if(!errors.length)return;const csv='Row,Status,Message\\n'+errors.map(r=>`${r.row},${JSON.stringify(r.status)},${JSON.stringify(r.message)}`).join('\\n');const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='moa-import-errors.csv';a.click();URL.revokeObjectURL(a.href)}
async function view(){const v=$('#view');
 if(page==='Dashboard'){
  const live=records.filter(r=>!r.archived);
  const perDept=deptRows.map(x=>x.name).map(d=>{
   const rows=live.filter(r=>r.dept===d);
   return {dept:d,total:rows.length,active:rows.filter(r=>r.status==='Active').length,inactive:rows.filter(r=>r.status==='Inactive').length};
  });
  v.innerHTML=`<div class="stats">${[
    ['Total partnerships',live.length,'total'],
    ['Active',live.filter(r=>r.status==='Active').length,'active'],
    ['Inactive',live.filter(r=>r.status==='Inactive').length,'inactive'],
    ['Local',live.filter(r=>r.category==='Local').length,'local'],
    ['International',live.filter(r=>r.category==='International').length,'international'],
    ['Expiring soon',live.filter(r=>r.expiring).length,'expiring']
   ].map(([label,value,token])=>`<div class="card stat-card stat-${token}"><small>${esc(label)}</small><h1>${value}</h1></div>`).join('')}</div>
   <div class="dashboard-section import-tools">${edit()?'<button class="primary" id="importMoa">Import from Excel</button>':''}<button type="button" id="downloadImportTemplate">Download template</button></div>
   <section class="dashboard-section"><h2>Agreement charts (MOAs)</h2><div class="chart-grid"><div><canvas id="deptChart"></canvas><p id="deptNoData" hidden>No data</p></div><div><canvas id="categoryChart"></canvas><p id="categoryNoData" hidden>No data</p></div><div><canvas id="expiryChart"></canvas><p id="expiryNoData" hidden>No data</p></div></div></section>
   <section class="dashboard-section"><h2>MOAs per department</h2><div class="table-wrap"><table><thead><tr><th>Department</th><th>Total</th><th>Active</th><th>Inactive</th></tr></thead><tbody>${perDept.map(d=>`<tr><td data-label="Department">${esc(d.dept)}</td><td data-label="Total">${d.total}</td><td data-label="Active">${d.active}</td><td data-label="Inactive">${d.inactive}</td></tr>`).join('')}</tbody></table></div></section>
   <section class="dashboard-section"><h2>Upcoming expiration</h2>${table(live.filter(r=>r.expiring).slice(0,10))}</section>`;
  drawDashboardCharts(live,perDept);
  bindRows();
  $('#downloadImportTemplate').onclick=()=>{if(!window.XLSX)return notify('Excel template library did not load.');const ws=XLSX.utils.aoa_to_sheet([['MOA Title','Partner Name','Department','Category','Date Signed','Expiration Date (optional)']]);const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'MOA Import');XLSX.writeFile(wb,'moa-import-template.xlsx')};
  if(edit())$('#importMoa').onclick=()=>openMoaImport();
  return;
 }
if(page==='Partners'){
  const canEdit=edit(), cols=canEdit?4:3;
  v.innerHTML=`<div class="partners-toolbar"><input id="q" placeholder="Search partner" value="${esc(filter.q)}">${canEdit?'<button class="primary" id="addPartner">Add partner</button>':''}</div><p id="count"></p><div class="table-wrap"><table><thead><tr><th>Partner</th><th>MOAs</th><th>Departments</th>${canEdit?'<th>Actions</th>':''}</tr></thead><tbody id="partnerRows"></tbody></table></div>`;
  let currentRows=[];
  const draw=()=>{
   const q=filter.q.trim().toLowerCase();
   currentRows=partners.filter(p=>!q||p.toLowerCase().includes(q)).map(name=>{
    const mine=records.filter(r=>r.name===name);
    return {name,total:mine.length,depts:[...new Set(mine.map(r=>r.dept))].sort().join(', ')||'—'};
   });
   $('#count').textContent=currentRows.length+' partners';
   $('#partnerRows').innerHTML=currentRows.map((r,i)=>`<tr><td data-label="Partner">${esc(r.name)}</td><td data-label="MOAs">${r.total}</td><td data-label="Departments">${esc(r.depts)}</td>${canEdit?`<td data-label="Actions"><button data-partner-edit="${i}">Edit</button></td>`:''}</tr>`).join('')||`<tr><td colspan="${cols}">No partners found.</td></tr>`;
  };
  $('#q').oninput=e=>{filter.q=e.target.value;draw()};
  if($('#addPartner'))$('#addPartner').onclick=()=>partnerForm();
  if(canEdit)$('#partnerRows').onclick=e=>{
   const button=e.target.closest('[data-partner-edit]');
   if(!button)return;
   const row=currentRows[Number(button.dataset.partnerEdit)];
   if(row)partnerForm(row.name);
  };
  draw();return;
 }
 if(page==='Notifications'){
  v.innerHTML=`<div class="actions"><button id="markAllPage">Mark all as read</button></div>${notifications.length?`<div class="notif-page">${notifications.map(notifItem).join('')}</div>`:'<div class="card"><p class="muted">No notifications.</p></div>'}`;
  $('#markAllPage').onclick=async()=>{await markAllRead();await render()};
  return;
 }
 if(page==='My Account'){
  v.innerHTML=`<div class="card"><div class="detail-grid">
   <p><span>Name</span><b>${esc(profile.name)}</b></p>
   <p><span>Email</span><b>${esc(profile.email)}</b></p>
   <p><span>Role</span><b>${esc(roles[profile.role])}</b></p>
   ${profile.dept?`<p><span>Department</span><b>${esc(profile.dept)}</b></p>`:''}
   <p><span>Status</span><b>${profile.active?'Active':'Deactivated'}</b></p>
  </div></div>
  <div class="actions"><button class="primary" id="editName">Edit name</button><button id="changePw">Change password</button></div>`;
  /* Both dialogs call /api/accounts action "self": the browser only has SELECT
     on profiles (RLS), so the name and password writes run on the server and
     only ever against the signed-in account's own id. */
  $('#editName').onclick=()=>dialog('Edit your name',`
   <div class="form-group"><label for="myName">Name</label><input id="myName" name="name" type="text" required data-required="1" data-validate="name" data-rule="letters" autocomplete="name" value="${esc(profile.name)}" placeholder="Juan Dela Cruz"><p class="form-hint">Letters only, including space, hyphen, apostrophe and period.</p><p class="field-error" hidden></p></div>
  `,async f=>{
    const name=clean(f.get('name'));
    if(!name)throw Error('Enter your name.');
    if(!NAME_RE.test(name))throw Error('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
    check(await api('/api/accounts',{action:'self',id:profile.id,name}));
    profile.name=name;
   },{label:'Save name'});
  $('#changePw').onclick=()=>dialog('Change your password',
   passwordSet('change',{confirmLabel:'Confirm password'})+
   '<p class="form-hint">Minimum 8 characters with at least 1 uppercase letter and 1 special character. You stay signed in on this device.</p>',
   async f=>{
    const password=String(f.get('password')||''),confirmPassword=String(f.get('confirmPassword')||'');
    if(password!==confirmPassword)throw Error(PW_MATCH_MSG);
    check(await api('/api/accounts',{action:'self',id:profile.id,password,confirmPassword}));
   },{label:'Change password',success:'Password changed successfully.'});
  return;
 }
 if(page==='Accounts'){
  const users=check(await s.from('profiles').select('*').order('name'));
  const canEdit=u=>u.id!==profile.id&&(superUser()||u.role!=='super_admin');
  v.innerHTML=`<div class="actions"><button class="primary" id="add">Create account</button></div><div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead><tbody>${users.map(u=>`<tr><td data-label="Name">${esc(u.name)}</td><td data-label="Email">${esc(u.email)}</td><td data-label="Role">${roles[u.role]||esc(u.role)}</td><td data-label="Status">${u.active?'Active':'Deactivated'}</td><td data-label="Actions">${canEdit(u)?`<button data-account="${u.id}">Edit</button>`:''}</td></tr>`).join('')||'<tr><td colspan="5">No accounts visible.</td></tr>'}</tbody></table></div>`;
  const form=(u={})=>dialog(u.id?'Edit account':'Create account',`<div class="form-group"><label for="acctName">Name</label><input id="acctName" name="name" required data-required="1" data-validate="name" data-rule="letters" autocomplete="off" value="${esc(u.name||'')}" placeholder="Juan Dela Cruz"><p class="form-hint">Letters only, including space, hyphen, apostrophe and period.</p><p class="field-error" hidden></p></div><div class="form-group"><label for="acctEmail">University Email</label><input id="acctEmail" name="email" type="email" inputmode="email" required data-required="1" data-validate="email" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(u.email||'')}" placeholder="you@panpacificu.edu.ph"><p class="field-error" hidden></p></div>${passwordSet('acct',{
    required:!u.id,optionalConfirm:!!u.id,
    newLabel:u.id?'New password <span class="optional">(optional)</span>':'New password',
    confirmLabel:u.id?'Confirm password <span class="optional">(optional)</span>':'Confirm password',
    newPlaceholder:u.id?'Leave empty to keep the current password':'Set a temporary password',
    confirmPlaceholder:u.id?'Enter the new password again only if resetting':'Enter the temporary password again'
  })}${u.id?'<p class="form-hint">Fill both password fields only to give the account a new temporary password. Tell the user to change it after signing in.</p>':''}<div class="form-group"><label for="acctRole">Role</label><select id="acctRole" name="role" required data-required="1" data-validate="select">${Object.entries(roles).filter(([k])=>superUser()||k!=='super_admin').map(([k,n])=>`<option value="${k}" ${k===u.role?'selected':''}>${n}</option>`).join('')}</select><p class="field-error" hidden></p></div><div class="form-group"><label for="acctDept">Department <span class="optional">(required for Dean)</span></label><select id="acctDept" name="dept"><option value="">No department</option>${deptChoices(u.dept).map(o=>deptOption(o,u.dept)).join('')}</select><p class="form-hint">Used for the Dean's department notifications.</p><p class="field-error" hidden></p></div>${u.id?`<div class="form-group"><label for="acctActive">Status</label><select id="acctActive" name="active" data-validate="select"><option value="true" ${u.active?'selected':''}>Active</option><option value="false" ${!u.active?'selected':''}>Deactivated</option></select><p class="field-error" hidden></p></div>`:''}`,async f=>{
   const payload=Object.fromEntries(f);
   if(String(payload.password||'')!==String(payload.confirmPassword||''))throw Error(PW_MATCH_MSG);
   return api('/api/accounts',{...payload,id:u.id,action:u.id?'edit':'create',active:f.get('active')==='true'});
  },{label:u.id?'Save changes':'Create account'});
  $('#add').onclick=()=>form();
  document.querySelectorAll('[data-account]').forEach(b=>b.onclick=()=>form(users.find(u=>u.id===b.dataset.account)));
  return;
 }
if(page==='Audit log'){const logs=check(await s.from('audit_logs').select('*').order('created_at',{ascending:false}).limit(200));v.innerHTML=`<div class="table-wrap"><table><thead><tr><th>Time</th><th>Actor ID</th><th>Action</th><th>Module</th><th>Detail</th></tr></thead><tbody>${logs.map(l=>`<tr><td data-label="Time">${esc(l.created_at)}</td><td data-label="Actor ID">${esc(l.actor)}</td><td data-label="Action">${esc(l.action)}</td><td data-label="Module">${esc(l.kind)}</td><td data-label="Detail">${esc(l.detail)}</td></tr>`).join('')}</tbody></table></div>`;return}
if(page==='Settings'){v.innerHTML=`<div class="card"><form id="settings" novalidate><div class="form-group"><label for="days">Expiration warning period (days)</label><input id="days" name="days" type="number" inputmode="numeric" min="1" max="365" value="${days}" required data-required="1" data-rule="digits" data-validate="number"><p class="field-error" hidden></p></div><button class="primary">Save</button></form></div><div class="card"><h2>Departments</h2><p class="form-hint">Deactivated departments keep their MOAs and history, but no new MOA or account can use them. Renaming updates every MOA and account that uses the department.</p>${deptTable()}<form id="dept" novalidate><div class="form-group"><label for="deptName">Add department</label><input id="deptName" name="name" required data-required="1" data-validate="text" data-rule="alnum" placeholder="e.g. College of Engineering"><p class="field-error" hidden></p></div><button>Add</button></form></div>`;attachValidation(v);$('#settings').onsubmit=async e=>{e.preventDefault();if(!checkForm(e.target))return;try{check(await s.from('settings').update({days:Number(new FormData(e.target).get('days'))}).eq('id',1));await render()}catch(e){notify(e.message)}};$('#dept').onsubmit=async e=>{e.preventDefault();if(!checkForm(e.target))return;try{check(await s.from('departments').insert({name:clean(new FormData(e.target).get('name'))}));await render()}catch(e){notify(e.code==='23505'?'That department already exists.':e.message)}};wireDepartments();return}
if(!['MOAs','Archive','Reports'].includes(page))return;
v.innerHTML=`<div class="filters"><input id="q" placeholder="Search MOA title or partner" value="${esc(filter.q)}"><select id="dept"><option value="">All departments</option>${options(departments,filter.dept)}</select><select id="category"><option value="">All categories</option>${options(['Local','International'],filter.category)}</select><select id="status"><option value="">All statuses</option>${options(['Active','Inactive','Expiring soon'],filter.status)}</select></div><div class="actions">${edit()&&page==='MOAs'?'<button class="primary" id="add">Add MOA</button>':''}${page==='Reports'?'<button id="excel">Export Excel</button><button id="print">Print / Save PDF</button>':''}</div>${page==='Archive'?'<p class="form-hint">Archived records are kept and can be restored.</p>':''}<p id="count"></p><div id="rows"></div>`;
const refresh=()=>{const rows=visible();$('#count').textContent=rows.length+' records';$('#rows').innerHTML=table(rows);bindRows()};
for(const k of ['q','dept','category','status'])$('#'+k).oninput=e=>{filter[k]=e.target.value;refresh()};
refresh();
if($('#add'))$('#add').onclick=()=>recordForm();
if($('#excel'))$('#excel').onclick=async()=>{
 const btn=$('#excel'),restore=busy(btn,'Preparing Excel...');
 try{await exportExcelReport()}catch(e){notify(e.message)}finally{restore()}
};
if($('#print'))$('#print').onclick=async()=>{try{check(await s.rpc('log_report'));window.print()}catch(e){notify(e.message)}};
}
try{
 const cfg=await fetch('/api/config').then(r=>r.json()).catch(()=>({}));
 if(!cfg.url||!cfg.key)throw Error('Missing Supabase environment variables. See README.');
 if(new URLSearchParams(location.search).has('forgot-password')){
  // Keep the verified recovery session in memory, separate from normal sign-in.
  const {auth}=createClient(cfg.url,cfg.key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false,storageKey:'pu.recovery'}});
  forgotPage(auth);
 }else{
  s=createClient(cfg.url,cfg.key);
  await start();
 }
}catch(e){fail(e)}
