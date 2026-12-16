import assert from 'node:assert/strict';
import {createHandler} from '../api/cron.js';

Object.assign(process.env,{CRON_SECRET:'test-secret',SUPABASE_URL:'https://example.invalid',SUPABASE_SECRET_KEY:'test',SMTP_HOST:'smtp.example.invalid',SMTP_USER:'user',SMTP_PASS:'pass'});
async function run({auth='Bearer test-secret',mailError,markError,accepted=['person@panpacificu.edu.ph'],active=true}={}){
 const marks=[],messages=[];
 const row={id:1,title:'Expiring',detail:'Please review',recipient:'user-id'};
 const db={rpc:async()=>({error:null}),from(table){
  if(table==='profiles')return {select:()=>({in:async()=>({data:[{id:'user-id',email:'person@panpacificu.edu.ph',active}],error:null})})};
  return {select:()=>({is:()=>({order:()=>({limit:async()=>({data:[row],error:null})})})}),update:values=>({eq:async()=>{marks.push(values);return {error:markError?{message:'database unavailable'}:null}}})};
 }};
 const handler=createHandler({getSupabase:()=>db,createTransport:()=>({sendMail:async msg=>{messages.push(msg);if(mailError)throw Error('SMTP unavailable');return {accepted}}})});
 const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};
 await handler({headers:{authorization:auth}},res);
 return {res,marks,messages};
}
let r=await run({auth:'wrong'});assert.equal(r.res.statusCode,401);assert.equal(r.messages.length,0);
r=await run();assert.equal(r.res.body.sent,1);assert.equal(r.marks.length,1);assert.equal(r.messages[0].to,'person@panpacificu.edu.ph');
r=await run({mailError:true});assert.equal(r.res.statusCode,502);assert.equal(r.marks.length,0);
r=await run({accepted:[]});assert.equal(r.res.statusCode,502);assert.equal(r.marks.length,0);
r=await run({markError:true});assert.equal(r.res.statusCode,500);assert.match(r.res.body.error,/may be sent again/);
r=await run({active:false});assert.equal(r.res.body.skipped,1);assert.equal(r.messages.length,0);
r=await run({active:false,markError:true});assert.equal(r.res.statusCode,500);
console.log('Notification cron tests passed (mock SMTP and database)');
