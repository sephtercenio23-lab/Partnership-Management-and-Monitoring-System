import {serverSupabase} from './supabase.js';

/* Server-side enforcement for the Forgot / Reset password screen. The recovery
   session is verified from its bearer token; neither password value is logged,
   returned, or written to the audit log. */
const PW_RE=/^(?=.*[A-Z])(?=.*[^A-Za-z0-9]).{8,}$/;
const PW_MSG='Password needs at least 8 characters, 1 uppercase letter and 1 special character.';
const bad=message=>{const e=Error(message);e.status=400;return e};

export function validatePasswordChange(password,confirmPassword){
  const pw=String(password??''), confirm=String(confirmPassword??'');
  if(!pw)throw bad('Enter your new password.');
  if(!PW_RE.test(pw))throw bad(PW_MSG);
  if(!confirm)throw bad('Confirm your new password.');
  if(pw!==confirm)throw bad('Passwords do not match.');
}

export function createPasswordHandler(deps={}){
  const makeClient=deps.serverSupabase||serverSupabase;
  return async function handler(req,res){
    if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
    try{
      const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if(!token)return res.status(401).json({error:'Sign in required'});
      const s=makeClient();
      const {data:{user},error}=await s.auth.getUser(token);
      if(error||!user)return res.status(401).json({error:'Your reset session expired. Request a new code.'});
      const {data:actor,error:profileError}=await s.from('profiles').select('active').eq('id',user.id).maybeSingle();
      if(profileError)throw profileError;
      if(actor&&actor.active===false)return res.status(403).json({error:'This account is deactivated.'});
      const b=typeof req.body==='string'?JSON.parse(req.body):(req.body||{});
      validatePasswordChange(b.password,b.confirmPassword);
      const updated=await s.auth.admin.updateUserById(user.id,{password:String(b.password)});
      if(updated.error)throw updated.error;
      try{
        await s.from('audit_logs').insert({
          actor:user.id,kind:'account',action:'password_recovery',detail:'Password updated'
        });
      }catch(ignore){}
      return res.json({ok:true});
    }catch(e){
      return res.status(e.status||400).json({error:e.message||'Could not update your password.'});
    }
  };
}

export default createPasswordHandler();
