import assert from 'node:assert/strict';
import {validatePasswordConfirmation} from '../api/accounts.js';
import {validatePasswordChange,createPasswordHandler} from '../api/password.js';

const good='Strong!2026';
const weak='password';
const matches=()=>validatePasswordConfirmation(good,good,{required:true});

assert.doesNotThrow(matches);
assert.throws(()=>validatePasswordConfirmation(good,'Strong!2027',{required:true}),/do not match/i);
assert.throws(()=>validatePasswordConfirmation(good,'',{required:true}),/Confirm/i);
assert.throws(()=>validatePasswordConfirmation(weak,weak,{required:true}),/uppercase|special/i);
assert.throws(()=>validatePasswordConfirmation('','',{required:true}),/Enter the new password/i);
assert.doesNotThrow(()=>validatePasswordConfirmation('',''));
assert.throws(()=>validatePasswordConfirmation('',good),/do not match/i);
assert.doesNotThrow(()=>validatePasswordChange(good,good));
assert.throws(()=>validatePasswordChange(good,good+'x'),/do not match/i);

/* Recovery handler: mismatch and weak values are rejected server-side before
   the Supabase Admin API is called; passwords never reach the audit log. */
function mockClient(){
  const calls={updates:[],audit:[]};
  const result=(data,error=null)=>Promise.resolve({data,error});
  return {
    calls,
    auth:{
      getUser:async()=>result({user:{id:'user-1'}}),
      admin:{
        updateUserById:async(id,patch)=>{
          calls.updates.push({id,patch});
          return result({user:{id}});
        }
      }
    },
    from(table){
      const q={
        select(){return q},
        eq(){return q},
        maybeSingle:async()=>result({name:'Test User',email:'user@panpacificu.edu.ph',active:true}),
        insert:async row=>{calls.audit.push({table,row});return result(null)},
        then:(resolve,reject)=>result(table==='profiles'?[{id:'super-1',role:'super_admin'}]:[]).then(resolve,reject)
      };
      return q;
    }
  };
}
function response(){
  return {
    statusCode:200,body:null,
    status(code){this.statusCode=code;return this},
    json(body){this.body=body;return this}
  };
}
async function call(body){
  const client=mockClient();
  const handler=createPasswordHandler({serverSupabase:()=>client});
  const res=response();
  await handler({method:'POST',headers:{authorization:'Bearer recovery-token'},body},res);
  return {res,client};
}

let out=await call({password:good,confirmPassword:'Strong!2027'});
assert.equal(out.res.statusCode,400);
assert.match(out.res.body.error,/do not match/i);
assert.equal(out.client.calls.updates.length,0,'mismatch must not change the password');

out=await call({password:weak,confirmPassword:weak});
assert.equal(out.res.statusCode,400);
assert.equal(out.client.calls.updates.length,0,'weak password must not be accepted');

out=await call({password:good,confirmPassword:good});
assert.equal(out.res.statusCode,200);
assert.equal(out.client.calls.updates.length,1);
assert.equal(out.client.calls.updates[0].patch.password,good);
const auditText=JSON.stringify(out.client.calls.audit);
assert.doesNotMatch(auditText,/Strong!2026/,'passwords must never be written to audit logs');
const notifRows=out.client.calls.audit.filter(c=>c.table==='notifications').flatMap(c=>c.row);
assert.ok(notifRows.some(n=>n.recipient==='user-1'&&n.kind==='password_changed'),'user notified of own password recovery');
assert.ok(notifRows.some(n=>n.recipient==='super-1'&&n.kind==='password_changed'),'super admin notified of password recovery');

console.log('Password confirmation and server-side validation checks passed');
