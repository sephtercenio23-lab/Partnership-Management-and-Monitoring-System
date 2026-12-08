import {createClient} from '@supabase/supabase-js';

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

function validateNewAccount(b){
  const name=clean(b.name), email=String(b.email||'').trim().toLowerCase();
  if(!name)throw bad('Enter the full name.');
  if(!nameOk(name))throw bad('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
  if(!email)throw bad('Enter the university email.');
  if(!emailOk(email))throw bad(EMAIL_MSG);
  if(!ROLES.includes(b.role))throw bad('Choose a valid role.');
  if(!pwOk(String(b.password||'')))throw bad(PW_MSG);
  return {name,email,role:b.role,password:String(b.password)};
}

export default async function handler(req,res){
 if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
 try{
  const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]; if(!token)return res.status(401).json({error:'Sign in required'});
  const s=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SECRET_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:{user},error}=await s.auth.getUser(token); if(error||!user)return res.status(401).json({error:'Invalid session'});
  const {data:actor}=await s.from('profiles').select('*').eq('id',user.id).single();
  if(!actor?.active||!['admin','super_admin'].includes(actor.role))return res.status(403).json({error:'Forbidden'});
  /* The Admin can never create, edit, deactivate or assign a Super Admin. */
  const allowed=actor.role==='super_admin'?['dean','staff','admin','super_admin']:['dean','staff','admin'];

  const b=typeof req.body==='string'?JSON.parse(req.body):(req.body||{});
  let id=b.id;

  if(b.action==='create'){
    const v=validateNewAccount(b);
    if(!allowed.includes(v.role))throw bad('Your role cannot assign that role.');
    const r=await s.auth.admin.createUser({email:v.email,password:v.password,email_confirm:true});
    if(r.error)throw r.error;
    id=r.data.user.id;
    const p=await s.from('profiles').insert({id,name:v.name,email:v.email,role:v.role});
    if(p.error){await s.auth.admin.deleteUser(id);throw p.error;}
  } else {
    const {data:target}=await s.from('profiles').select('*').eq('id',id).single();
    if(!target||!allowed.includes(target.role))return res.status(403).json({error:'Forbidden target'});
    if(id===actor.id)return res.status(403).json({error:'Use another administrator for your own account'});
    if(b.action==='edit'){
      const name=clean(b.name), role=String(b.role||'');
      if(!name)throw bad('Enter the full name.');
      if(!nameOk(name))throw bad('Name must contain letters only (space, hyphen, apostrophe and period are allowed).');
      if(!ROLES.includes(role)||!allowed.includes(role))throw bad('Choose a valid role.');
      /* Only the Super Admin may promote someone to Super Admin. */
      if(role==='super_admin'&&actor.role!=='super_admin')return res.status(403).json({error:'Only the Super Admin can assign the Super Admin role.'});
      const r=await s.from('profiles').update({name,role,active:b.active===true}).eq('id',id);
      if(r.error)throw r.error;
    }
    else if(b.action==='password'){
      if(target.role==='super_admin'&&actor.role!=='super_admin')return res.status(403).json({error:'Only the Super Admin can reset a Super Admin password.'});
      if(!pwOk(String(b.password||'')))throw bad(PW_MSG);
      const r=await s.auth.admin.updateUserById(id,{password:String(b.password)});
      if(r.error)throw r.error;
    } else throw bad('Unknown action');
  }
  const audit=await s.from('audit_logs').insert({actor:actor.id,kind:'account',action:b.action,detail:String(id)});
  if(audit.error)throw audit.error;
  return res.json({ok:true});
 }catch(e){return res.status(e.status||400).json({error:e.message||'Request failed'});}
}
