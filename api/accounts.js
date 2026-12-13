import {serverSupabase} from './supabase.js';

/* ============================================================================
   Server-side account + content validation.
   Client checks are only for UX; every rule is enforced again here so a
   bypassed browser cannot create an out-of-policy account.
   ============================================================================ */
const EMAIL_RE=/^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const EMAIL_MSG='Only @panpacificu.edu.ph email addresses are accepted.';
const PW_RE=/^(?=.*[A-Z])(?=.*[^A-Za-z0-9]).{8,}$/;
const PW_MSG='Password needs at least 8 characters, 1 uppercase letter and 1 special character.';
const NAME_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ .'-]*$/;
const ROLES=['dean','staff','admin','super_admin'];

/* Trim, collapse whitespace and strip control characters / angle brackets so
   stored text cannot carry markup into another user's page. */
const clean=v=>String(v??'').replace(/[\u0000-\u001f\u007f<>]/g,'').trim().replace(/\s+/g,' ');
const emailOk=v=>EMAIL_RE.test(String(v||'').trim());
const pwOk=v=>PW_RE.test(String(v||''));
const nameOk=v=>NAME_RE.test(String(v||'').trim())&&String(v||'').trim().length<=120;

function bad(message){const e=Error(message);e.status=400;return e}

/* A password may only be set when both fields match. `required` is true for
   creation, self-service changes and dedicated resets; an empty pair is valid
   on an account edit, where it means "keep the current password". */
export function validatePasswordConfirmation(password,confirmPassword,{required=false}={}){
  const pw=String(password??''), confirm=String(confirmPassword??'');
  if(!pw){
    if(required)throw bad('Enter the new password.');
    if(confirm)throw bad('Passwords do not match.');
    return;
  }
  if(!pwOk(pw))throw bad(PW_MSG);
  if(!confirm)throw bad('Confirm the new password.');
  if(pw!==confirm)throw bad('Passwords do not match.');
}

/* Missing column / relation / function = the Supabase project was never given
   the current schema. Translate it into an instruction the operator can act on
   instead of returning a bare 400 that the browser only prints to the console. */
const SCHEMA_DRIFT=/42703|42P01|42883|PGRST20[2-5]|does not exist|Could not find the (table|function)|has no field/i;
const SCHEMA_HINT='The Supabase database is missing part of the current schema, so this action cannot run. Open Supabase -> SQL Editor, paste the whole contents of supabase/fix-notifications-404.sql (or the full supabase/schema.sql) and press Run, then reload the site and retry.';
/* service_role bypasses RLS but NOT ordinary SQL privileges. Without the GRANTs
   the API writes fail with 42501, which is what surfaced as
   "permission denied for table profiles" when creating an account. */
const PERMISSION_DENIED=/42501|permission denied for (table|relation|schema|sequence|function)/i;
const PERMISSION_HINT='The Supabase database is missing the privileges the server needs. Open Supabase -> SQL Editor, paste the whole contents of supabase/fix-client-permissions.sql (or the full supabase/schema.sql) and press Run, then reload the site and retry.';
/* Turn an infrastructure failure into an instruction the operator can act on,
   instead of a bare 400 they can only see in the console. */
function actionableError(e){
  const msg=String(e?.message||e||''), text=String(e?.code||'')+' '+msg;
  let hint='';
  if(SCHEMA_DRIFT.test(text))hint=SCHEMA_HINT;
  else if(PERMISSION_DENIED.test(text))hint=PERMISSION_HINT;
  if(!hint)return null;
  const x=Error(hint);
  x.status=500;
  x.detail=msg;
  return x;
}

/* Notifications are best-effort: the account action itself must not fail if a
   notification cannot be written. The database triggers cover account
   creation, deactivation and role changes. */
async function notifyUsers(s,ids,row){
  try{
    const unique=[...new Set((ids||[]).filter(Boolean))];
    if(!unique.length)return;
    await s.from('notifications').insert(unique.map(id=>({recipient:id,...row})));
  }catch(ignore){}
}
async function adminRecipients(s,includeAdmins=true){
  const {data}=await s.from('profiles').select('id,role').eq('active',true);
  return (data||[]).filter(p=>p.role==='super_admin'||(includeAdmins&&p.role==='admin')).map(p=>p.id);
}

function validateNewAccount(b){
  const name=clean(b.name), email=String(b.email||'').trim().toLowerCase();
  const role=String(b.role||''), dept=clean(b.dept);
  if(!name)throw bad('Enter the full name.');
  if(!nameOk(name))throw bad('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
  if(!email)throw bad('Enter the university email.');
  if(!emailOk(email))throw bad(EMAIL_MSG);
  if(!ROLES.includes(role))throw bad('Choose a valid role.');
  if(role==='dean'&&!dept)throw bad('Choose the department of the Dean / Department Head.');
  validatePasswordConfirmation(b.password,b.confirmPassword,{required:true});
  return {name,email,role,dept:role==='dean'?dept:null,password:String(b.password)};
}

export default async function handler(req,res){
 if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
 try{
  const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]; if(!token)return res.status(401).json({error:'Sign in required'});
  const s=serverSupabase();
  const {data:{user},error}=await s.auth.getUser(token); if(error||!user)return res.status(401).json({error:'Invalid session. Sign in again and retry.'});
  const {data:actor,error:profileError}=await s.from('profiles').select('*').eq('id',user.id).maybeSingle();
  if(profileError)throw actionableError(profileError)||profileError;
  if(!actor)return res.status(403).json({error:'No profile for this login was found by the account API. Confirm that Vercel SUPABASE_URL points to the same Supabase project as this site and that the signed-in user has a profiles row.'});
  if(!actor.active)return res.status(403).json({error:'This account is deactivated. Ask a Super Admin to reactivate it.'});

  const b=typeof req.body==='string'?JSON.parse(req.body):(req.body||{});

  /* Self-service (My Account): every signed-in active account — Admin, Super
     Admin, Dean or Staff — may change its OWN name and/or password. The
     browser only has SELECT on profiles (RLS), so the write runs here with the
     service role, and it refuses any id other than the caller's own. */
  if(b.action==='self'){
    if(String(b.id||'')!==actor.id)return res.status(403).json({error:'You can only change your own account from My Account.'});
    const name=clean(b.name), password=String(b.password||''), confirmPassword=String(b.confirmPassword||'');
    if(!name&&!password&&!confirmPassword)throw bad('Nothing to update.');
    if(name&&!nameOk(name))throw bad('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
    if(password||confirmPassword)validatePasswordConfirmation(password,confirmPassword,{required:true});
    if(password){
      const pr=await s.auth.admin.updateUserById(actor.id,{password});
      if(pr.error)throw pr.error;
    }
    if(name){
      const pr=await s.from('profiles').update({name}).eq('id',actor.id);
      if(pr.error)throw actionableError(pr.error)||pr.error;
    }
    const changes=[name?'name':null,password?'password':null].filter(Boolean).join(' and ');
    const audit=await s.from('audit_logs').insert({actor:actor.id,kind:'account',action:'self',detail:`${actor.id} (${changes})`});
    if(audit.error)throw audit.error;
    return res.json({ok:true});
  }

  if(!['admin','super_admin'].includes(actor.role))return res.status(403).json({error:'Only an active Admin or Super Admin can manage accounts.'});
  /* The Admin can never create, edit, deactivate or assign a Super Admin. */
  const allowed=actor.role==='super_admin'?['dean','staff','admin','super_admin']:['dean','staff','admin'];

  let id=b.id, target=null, passwordChanged=false;

  if(b.action==='create'){
    if(b.email&&!emailOk(b.email)){
      await notifyUsers(s,await adminRecipients(s),{
        kind:'email_rejected',title:'Non-school email rejected',
        detail:String(b.email).trim().toLowerCase()
      });
    }
    const v=validateNewAccount(b);
    if(!allowed.includes(v.role))throw bad('Your role cannot assign that role.');
    if(v.dept){
      const dep=await s.from('departments').select('name').eq('name',v.dept).maybeSingle();
      if(dep.error)throw dep.error;
      if(!dep.data)throw bad('Choose a valid department.');
    }
    const r=await s.auth.admin.createUser({email:v.email,password:v.password,email_confirm:true});
    if(r.error)throw r.error;
    id=r.data.user.id;
    const p=await s.from('profiles').insert({id,name:v.name,email:v.email,role:v.role,dept:v.dept});
    if(p.error){await s.auth.admin.deleteUser(id);throw actionableError(p.error)||p.error;}
  } else {
    const {data}=await s.from('profiles').select('*').eq('id',id).single();
    target=data;
    if(!target||!allowed.includes(target.role))return res.status(403).json({error:'Forbidden target'});
    if(id===actor.id)return res.status(403).json({error:'Use another administrator for your own account'});
    if(b.action==='edit'){
      const name=clean(b.name), role=String(b.role||'');
      const email=String(b.email||'').trim().toLowerCase();
      const password=String(b.password||''), confirmPassword=String(b.confirmPassword||'');
      const dept=role==='dean'?clean(b.dept):null;
      if(!name)throw bad('Enter the full name.');
      if(!nameOk(name))throw bad('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
      if(!email)throw bad('Enter the university email.');
      if(!emailOk(email))throw bad(EMAIL_MSG);
      /* An empty pair in the edit dialog means "keep the current one". */
      validatePasswordConfirmation(password,confirmPassword);
      if(!ROLES.includes(role)||!allowed.includes(role))throw bad('Choose a valid role.');
      if(role==='dean'&&!dept)throw bad('Choose the department of the Dean / Department Head.');
      /* Only the Super Admin may promote someone to Super Admin. */
      if(role==='super_admin'&&actor.role!=='super_admin')return res.status(403).json({error:'Only the Super Admin can assign the Super Admin role.'});
      if(dept){
        const dep=await s.from('departments').select('name').eq('name',dept).maybeSingle();
        if(dep.error)throw dep.error;
        if(!dep.data)throw bad('Choose a valid department.');
      }
      /* The sign-in address lives in auth.users; profiles.email is the copy the
         Accounts page shows. Patch auth first so a duplicate address fails
         before the profile row is touched, then keep both in sync. */
      const authPatch={};
      if(email!==String(target.email||'').toLowerCase())Object.assign(authPatch,{email,email_confirm:true});
      if(password)authPatch.password=password;
      if(Object.keys(authPatch).length){
        const ar=await s.auth.admin.updateUserById(id,authPatch);
        if(ar.error){
          const m=String(ar.error.message||ar.error);
          if(/already registered|already exists|duplicate/i.test(m))throw bad('An account with that email already exists.');
          throw ar.error;
        }
      }
      const r=await s.from('profiles').update({name,email,role,dept,active:b.active===true}).eq('id',id);
      if(r.error){
        if(String(r.error.code)==='23505'||/duplicate|unique/i.test(String(r.error.message)))throw bad('An account with that email already exists.');
        throw actionableError(r.error)||r.error;
      }
      if(password)passwordChanged=true;
    }
    else if(b.action==='password'){
      if(target.role==='super_admin'&&actor.role!=='super_admin')return res.status(403).json({error:'Only the Super Admin can reset a Super Admin password.'});
      validatePasswordConfirmation(b.password,b.confirmPassword,{required:true});
      const r=await s.auth.admin.updateUserById(id,{password:String(b.password)});
      if(r.error)throw r.error;
    } else throw bad('Unknown action');
  }
  const audit=await s.from('audit_logs').insert({actor:actor.id,kind:'account',action:b.action,detail:String(id)});
  if(audit.error)throw audit.error;
  if(b.action==='password'||passwordChanged){
    await notifyUsers(s,[id],{kind:'password_changed',title:'Your password was changed',
      detail:'An administrator reset your password.'});
    await notifyUsers(s,await adminRecipients(s,false),{
      kind:'password_changed',title:'Password changed: '+(target?.name||'account'),
      detail:target?.email||''
    });
  }
  return res.json({ok:true});
 }catch(e){
   /* Schema drift arrives from anywhere in the handler; always answer with the
      actionable instruction rather than a bare 400 the operator cannot decode. */
   const x=actionableError(e)||e;
   return res.status(x.status||400).json({error:x.message||'Request failed',detail:x.detail||undefined});
 }
}
