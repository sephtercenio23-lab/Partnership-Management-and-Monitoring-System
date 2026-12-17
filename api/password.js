import {serverSupabase} from '../lib/server-supabase.js';
import {PW_RE, PW_MSG, bad, bearerToken, parseBody, notifyPasswordChanged} from '../lib/server-common.js';

/* Server-side enforcement for the Forgot / Reset password screen. The recovery
   session is verified from its bearer token; neither password value is logged,
   returned, or written to the audit log. */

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
      const token=bearerToken(req);
      if(!token)return res.status(401).json({error:'Sign in required'});
      const s=makeClient();
      const {data:{user},error}=await s.auth.getUser(token);
      if(error||!user)return res.status(401).json({error:'Your reset session expired. Request a new code.'});
      const {data:actor,error:profileError}=await s.from('profiles').select('name,email,active').eq('id',user.id).maybeSingle();
      if(profileError)throw profileError;
      if(actor&&actor.active===false)return res.status(403).json({error:'This account is deactivated.'});
      const b=parseBody(req);
      validatePasswordChange(b.password,b.confirmPassword);
      const updated=await s.auth.admin.updateUserById(user.id,{password:String(b.password)});
      if(updated.error)throw updated.error;
      try{
        await s.from('audit_logs').insert({
          actor:user.id,kind:'account',action:'password_recovery',detail:'Password updated'
        });
      }catch(ignore){}
      const email=actor?.email||user.email||'';
      await notifyPasswordChanged(s,{
        userId:user.id,
        name:actor?.name||email,
        email,
        selfDetail:'You reset your password using a recovery code.',
        adminDetail:`${email} · reset via recovery code.`.trim()
      });
      return res.json({ok:true});
    }catch(e){
      return res.status(e.status||400).json({error:e.message||'Could not update your password.'});
    }
  };
}

export default createPasswordHandler();
