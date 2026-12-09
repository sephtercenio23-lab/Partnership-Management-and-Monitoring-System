import {serverSupabase} from './supabase.js';

/* ============================================================================
   Server-side MOA validation.
   The browser form checks are only for UX, so the same rules are repeated here:
   required fields, the Local/International category, date-only values, the
   expiration ordering, the partner name length and the PDF attachment. Status
   is never accepted from the client — the status view computes it from the
   current Philippine date on every read.
   ============================================================================ */
const NAME_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&()\/#+-]*$/;
const DATE_RE=/^\d{4}-\d{2}-\d{2}$/;
const clean=v=>String(v??'').replace(/[\u0000-\u001f\u007f<>]/g,'').trim().replace(/\s+/g,' ');

function bad(message){const e=Error(message);e.status=400;return e}

/* Missing column / relation / function = the Supabase project was never given
   the current schema. Translate it into an actionable instruction instead of a
   bare 400 that only shows up in the browser console. */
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

function validateMoa(b){
  const title=clean(b.title), name=clean(b.name), dept=clean(b.dept), category=clean(b.category);
  const signed=String(b.signed||'').trim(), expiry=String(b.expiry||'').trim();
  if(!title)throw bad('Enter the MOA title.');
  if(title.length>200)throw bad('MOA title is too long.');
  if(!name)throw bad('Choose or type a partner name.');
  if(name.length>160)throw bad('Partner name is too long.');
  if(!NAME_RE.test(name))throw bad('Partner name contains unsupported characters.');
  if(!dept)throw bad('Choose a department.');
  if(!['Local','International'].includes(category))throw bad('Choose Local or International.');
  if(!isDate(signed))throw bad('Choose the date signed.');
  if(signed>todayPH())throw bad('The date signed cannot be in the future.');
  if(expiry&&!isDate(expiry))throw bad('Choose a valid expiration date.');
  if(expiry&&expiry<signed)throw bad('Expiration date cannot be earlier than the date signed.');
  if(b.file_path!=null&&!/^[A-Za-z0-9._-]+\.pdf$/i.test(String(b.file_path)))throw bad('The attachment must be a PDF.');
  const row={title,name,dept,category,signed,expiry:expiry||null};
  if(b.file_path!=null)row.file_path=b.file_path;
  return row;
}

export default async function handler(req,res){
 if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
 try{
  const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];if(!token)return res.status(401).json({error:'Sign in required'});
  const s=serverSupabase();
  const {data:{user},error}=await s.auth.getUser(token);if(error||!user)return res.status(401).json({error:'Invalid session'});
  const {data:actor,error:actorError}=await s.from('profiles').select('*').eq('id',user.id).single();
  if(actorError)throw actionableError(actorError)||actorError;
  /* Only the Authorized Staff and the Super Admin may add or update records. */
  if(!actor?.active||!['staff','super_admin'].includes(actor.role))return res.status(403).json({error:'Forbidden'});
  const b=typeof req.body==='string'?JSON.parse(req.body):(req.body||{});
  const action=['update','restore'].includes(b.action)?b.action:'create';
  let id=b.id;
  if(action==='restore'){
    const {data:existing}=await s.from('moas').select('id,archived').eq('id',id).single();
    if(!existing)return res.status(404).json({error:'Record not found'});
    if(!existing.archived)return res.status(400).json({error:'That record is not archived.'});
    const up=await s.from('moas').update({archived:false}).eq('id',id);
    if(up.error)throw up.error;
    await s.from('audit_logs').insert({actor:actor.id,kind:'moa',action:'Restore',detail:String(id)});
    return res.json({ok:true,id});
  }
  const row=validateMoa(b);
  if(action==='update'){
    const {data:existing}=await s.from('moas').select('*').eq('id',id).single();
    if(!existing)return res.status(404).json({error:'Record not found'});
    if(existing.archived)return res.status(403).json({error:'Archived records cannot be edited'});
    const up=await s.from('moas').update(row).eq('id',id);
    if(up.error)throw up.error;
  } else {
    const dep=await s.from('departments').select('name').eq('name',row.dept).maybeSingle();
    if(dep.error)throw dep.error;
    if(!dep.data)return res.status(400).json({error:'That department no longer exists. Reload and choose another.'});
    const ins=await s.from('moas').insert(row).select('id').single();
    if(ins.error)throw ins.error;
    id=ins.data.id;
  }
  await s.from('audit_logs').insert({actor:actor.id,kind:'moa',action:action==='update'?'Update':'Insert',detail:String(id)});
  return res.json({ok:true,id});
 }catch(e){
   const x=actionableError(e)||e;
   return res.status(x.status||400).json({error:x.message||'Request failed',detail:x.detail||undefined});
 }
}
