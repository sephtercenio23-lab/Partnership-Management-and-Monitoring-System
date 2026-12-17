import {serverSupabase} from '../lib/server-supabase.js';
import {
  bad, clean, bearerToken, parseBody, sendError, PW_RE, PW_MSG,
  notifyUsers, adminRecipients, notifyPasswordChanged
} from '../lib/server-common.js';

/* ============================================================================
   Server-side account + content validation.
   Client checks are only for UX; every rule is enforced again here so a
   bypassed browser cannot create an out-of-policy account.
   ============================================================================ */
const EMAIL_RE=/^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const EMAIL_MSG='Only @panpacificu.edu.ph email addresses are accepted.';
const NAME_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ .'-]*$/;
const NAME_MSG='Name must contain letters only (space, hyphen, apostrophe and period are allowed).';
const ROLES=['dean','staff','admin','super_admin'];
/* Supabase keeps a banned user out of sign-in. 100 years is the documented way to
   ban an account indefinitely; 'none' lifts the ban. */
const BAN_FOREVER='876000h', UNBANNED='none';

const emailOk=v=>EMAIL_RE.test(String(v||'').trim());
const pwOk=v=>PW_RE.test(String(v||''));
const nameOk=v=>NAME_RE.test(String(v||'').trim())&&String(v||'').trim().length<=120;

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

/* Supabase reports a duplicate sign-in address with its own wording. Translate
   it once so both create and edit show the same plain message. */
function mapAuthError(error){
  const m=String(error?.message||error);
  if(/already (been )?registered|already exists|duplicate/i.test(m))return bad('An account with that email already exists.');
  return error;
}

function validateNewAccount(b){
  const name=clean(b.name), email=String(b.email||'').trim().toLowerCase();
  const role=String(b.role||''), dept=clean(b.dept);
  if(!name)throw bad('Enter the full name.');
  if(!nameOk(name))throw bad(NAME_MSG);
  if(!email)throw bad('Enter the university email.');
  if(!emailOk(email))throw bad(EMAIL_MSG);
  if(!ROLES.includes(role))throw bad('Choose a valid role.');
  if(role==='dean'&&!dept)throw bad('Choose the department of the Dean / Department Head.');
  validatePasswordConfirmation(b.password,b.confirmPassword,{required:true});
  return {name,email,role,dept:role==='dean'?dept:null,password:String(b.password)};
}

async function assertActiveDepartment(s,name){
  const dep=await s.from('departments').select('name').eq('name',name).eq('active',true).maybeSingle();
  if(dep.error)throw dep.error;
  if(!dep.data)throw bad('Choose an active department.');
}

export function createAccountsHandler(deps={}){
  const makeClient=deps.serverSupabase||serverSupabase;
  return async function handler(req,res){
    if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
    try{
      const token=bearerToken(req);
      if(!token)return res.status(401).json({error:'Sign in required'});
      const s=makeClient();
      const {data:{user},error}=await s.auth.getUser(token);
      if(error||!user)return res.status(401).json({error:'Invalid session. Sign in again and retry.'});
      const {data:actor,error:profileError}=await s.from('profiles').select('*').eq('id',user.id).maybeSingle();
      if(profileError)throw profileError;
      if(!actor)return res.status(403).json({error:'No profile for this login was found by the account API. Confirm that Vercel SUPABASE_URL points to the same Supabase project as this site and that the signed-in user has a profiles row.'});
      if(!actor.active)return res.status(403).json({error:'This account is deactivated. Ask a Super Admin to reactivate it.'});

      const b=parseBody(req);

      /* Self-service (My Account): every signed-in active account may change its
         OWN name and/or password. The browser only has SELECT on profiles (RLS),
         so the write runs here with the service role, and it refuses any id other
         than the caller's own. */
      if(b.action==='self'){
        if(String(b.id||'')!==actor.id)return res.status(403).json({error:'You can only change your own account from My Account.'});
        const name=clean(b.name), password=String(b.password||''), confirmPassword=String(b.confirmPassword||'');
        if(!name&&!password&&!confirmPassword)throw bad('Nothing to update.');
        if(name&&!nameOk(name))throw bad(NAME_MSG);
        if(password||confirmPassword)validatePasswordConfirmation(password,confirmPassword,{required:true});
        if(password){
          const pr=await s.auth.admin.updateUserById(actor.id,{password});
          if(pr.error)throw pr.error;
        }
        if(name){
          const pr=await s.from('profiles').update({name}).eq('id',actor.id);
          if(pr.error)throw pr.error;
        }
        const changes=[name?'name':null,password?'password':null].filter(Boolean).join(' and ');
        const audit=await s.from('audit_logs').insert({actor:actor.id,kind:'account',action:'self',detail:`${actor.id} (${changes})`});
        if(audit.error)throw audit.error;
        if(password){
          await notifyPasswordChanged(s,{
            userId:actor.id,
            name:name||actor.name,
            email:actor.email,
            selfDetail:'You changed your password from My Account.',
            adminDetail:`${actor.email||''} · changed their own password.`
          });
        }
        return res.json({ok:true});
      }

      if(!['admin','super_admin'].includes(actor.role))return res.status(403).json({error:'Only an active Admin or Super Admin can manage accounts.'});
      /* The Admin can never create, edit, deactivate or assign a Super Admin. */
      const allowed=actor.role==='super_admin'?['dean','staff','admin','super_admin']:['dean','staff','admin'];

      let id=b.id, target=null, passwordChanged=false, nextName='', nextEmail='';

      if(b.action==='create'){
        if(b.email&&!emailOk(b.email)){
          await notifyUsers(s,await adminRecipients(s,String(b.role||'')!=='super_admin'),{
            kind:'email_rejected',title:'Non-school email rejected',
            detail:clean(b.email).toLowerCase()
          });
        }
        const v=validateNewAccount(b);
        if(!allowed.includes(v.role))throw bad('Your role cannot assign that role.');
        if(v.dept)await assertActiveDepartment(s,v.dept);
        const r=await s.auth.admin.createUser({email:v.email,password:v.password,email_confirm:true});
        if(r.error)throw mapAuthError(r.error);
        id=r.data.user.id;
        const p=await s.from('profiles').insert({id,name:v.name,email:v.email,role:v.role,dept:v.dept});
        if(p.error){await s.auth.admin.deleteUser(id);throw p.error;}
      } else {
        if(!/^[0-9a-f-]{36}$/i.test(String(id??'')))return res.status(400).json({error:'Invalid account.'});
        const {data}=await s.from('profiles').select('*').eq('id',id).maybeSingle();
        target=data;
        if(!target||!allowed.includes(target.role))return res.status(403).json({error:'Forbidden target'});
        if(id===actor.id)return res.status(403).json({error:'Use another administrator for your own account'});
        if(b.action==='edit'){
          const name=clean(b.name), role=String(b.role||'');
          const email=String(b.email||'').trim().toLowerCase();
          const password=String(b.password||''), confirmPassword=String(b.confirmPassword||'');
          const dept=role==='dean'?clean(b.dept):null;
          const active=b.active===true;
          if(!name)throw bad('Enter the full name.');
          if(!nameOk(name))throw bad(NAME_MSG);
          if(!email)throw bad('Enter the university email.');
          if(!emailOk(email)){
            await notifyUsers(s,await adminRecipients(s,target.role!=='super_admin'),{
              kind:'email_rejected',title:'Non-school email rejected',
              detail:clean(email).toLowerCase()
            });
            throw bad(EMAIL_MSG);
          }
          /* An empty pair in the edit dialog means "keep the current one". */
          validatePasswordConfirmation(password,confirmPassword);
          if(!ROLES.includes(role)||!allowed.includes(role))throw bad('Choose a valid role.');
          if(role==='dean'&&!dept)throw bad('Choose the department of the Dean / Department Head.');
          /* Only the Super Admin may promote someone to Super Admin. */
          if(role==='super_admin'&&actor.role!=='super_admin')return res.status(403).json({error:'Only the Super Admin can assign the Super Admin role.'});
          /* An unchanged department keeps working even if it was deactivated later. */
          if(dept&&dept!==target.dept)await assertActiveDepartment(s,dept);
          /* The sign-in address and the sign-in ban live in auth.users; profiles is
             the copy the Accounts page shows. Patch auth first so a duplicate
             address fails before the profile row is touched. */
          const authPatch={};
          if(email!==String(target.email||'').toLowerCase())Object.assign(authPatch,{email,email_confirm:true});
          if(password)authPatch.password=password;
          if(active!==target.active)authPatch.ban_duration=active?UNBANNED:BAN_FOREVER;
          if(Object.keys(authPatch).length){
            const ar=await s.auth.admin.updateUserById(id,authPatch);
            if(ar.error)throw mapAuthError(ar.error);
          }
          const r=await s.from('profiles').update({name,email,role,dept,active}).eq('id',id);
          if(r.error){
            if(String(r.error.code)==='23505'||/duplicate|unique/i.test(String(r.error.message)))throw bad('An account with that email already exists.');
            throw r.error;
          }
          if(password)passwordChanged=true;
          nextName=name;
          nextEmail=email;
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
        const targetEmail=b.action==='edit'?nextEmail:target?.email;
        await notifyPasswordChanged(s,{
          userId:id,
          name:b.action==='edit'?nextName:target?.name,
          email:targetEmail,
          selfDetail:'An administrator changed your password.',
          adminDetail:targetEmail||''
        });
      }
      return res.json({ok:true});
    }catch(e){
      /* Schema drift arrives from anywhere in the handler; always answer with the
         actionable instruction rather than a bare 400 the operator cannot decode. */
      return sendError(res,e);
    }
  };
}

export default createAccountsHandler();
