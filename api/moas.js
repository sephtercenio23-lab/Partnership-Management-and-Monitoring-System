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
const FILE_PATH_RE=/^[A-Za-z0-9-]+\/[A-Za-z0-9 .,_'&()#+-]+\.pdf$/i;
const BUCKET='moa-documents';
export const MAX_MOA_FILE_SIZE=10*1024*1024;
const clean=v=>String(v??'').replace(/[\u0000-\u001f\u007f<>]/g,'').trim().replace(/\s+/g,' ');

function bad(message){const e=Error(message);e.status=400;return e}

/* Missing column / relation / function = the Supabase project was never given
   the current schema. Translate it into an actionable instruction instead of a
   bare 400 that only shows up in the browser console. */
const SCHEMA_DRIFT=/42703|42P01|42883|PGRST20[2-5]|does not exist|Could not find the (table|function)|has no field/i;
const SCHEMA_HINT='The Supabase database is missing part of the current schema, so this action cannot run. Open Supabase -> SQL Editor, paste the whole contents of supabase/partner-edit-and-moa-files.sql (or supabase/schema.sql on a new project) and press Run, then reload the site and retry.';
/* service_role bypasses RLS but NOT ordinary SQL privileges. Without the GRANTs
   the API writes fail with 42501, which is what surfaced as
   "permission denied for table profiles" when creating an account. */
const PERMISSION_DENIED=/42501|permission denied for (table|relation|schema|sequence|function)/i;
const PERMISSION_HINT='The Supabase database is missing the privileges the server needs. Open Supabase -> SQL Editor, paste the whole contents of supabase/fix-client-permissions.sql (or the full supabase/schema.sql) and press Run, then reload the site and retry.';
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

/* True only for a valid Date object or a real calendar date written as an ISO
   yyyy-mm-dd string. Locale strings such as 07/12/2024, empty values and
   2025-02-30 are all rejected; nothing here re-parses a formatted display date. */
export function isDate(value){
  if(value instanceof Date)return !Number.isNaN(value.getTime());
  if(typeof value!=='string')return false;
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if(!m)return false;
  const year=Number(m[1]), month=Number(m[2]), day=Number(m[3]);
  const d=new Date(Date.UTC(year,month-1,day));
  return d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day;
}

/* Current date in Asia/Manila, independent of the Vercel function's UTC clock. */
export function todayPH(){
  const parts=new Intl.DateTimeFormat('en-CA',{
    timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'
  }).formatToParts(new Date());
  const p=parts.reduce((a,x)=>(a[x.type]=x.value,a),{});
  return `${p.year}-${p.month}-${p.day}`;
}

function validateFileName(value,filePath){
  const name=clean(value||String(filePath||'').split('/').pop());
  if(!name||name.length>255||/[\\/]/.test(name)||!/\.pdf$/i.test(name)){
    throw bad('The signed MOA copy must have a PDF file name.');
  }
  return name;
}

export function validateMoa(b,{isUpdate=false}={}){
  const title=clean(b.title), name=clean(b.name), dept=clean(b.dept), category=clean(b.category);
  /* <input type="date"> sends yyyy-mm-dd even when the browser displays
     dd/mm/yyyy. These values are never passed through Date(localeString). */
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

  const row={title,name,dept,category,signed,expiry:expiry||null};
  const fileKeySent=Object.prototype.hasOwnProperty.call(b,'file_path');
  const filePath=fileKeySent&&b.file_path!=null?String(b.file_path).trim():null;
  if(filePath&&(!FILE_PATH_RE.test(filePath)||filePath.includes('..')||filePath.length>300)){
    throw bad('The attachment path is invalid. Choose the PDF again.');
  }
  /* On edit, an omitted file_path means "keep the current signed copy".
     Create always writes null when there is no attachment. */
  if(!isUpdate||fileKeySent){
    row.file_path=filePath||null;
    row.file_name=filePath?validateFileName(b.file_name,filePath):null;
  }
  return row;
}

/* The browser uploads directly to the private Supabase bucket. The server still
   verifies the object's real MIME type and byte size before accepting its path,
   so a forged API request cannot attach an arbitrary or oversized object. */
export async function validateAttachment(storage,filePath){
  if(!filePath)return;
  const bucket=storage.from(BUCKET);
  let meta=null;
  if(typeof bucket.info==='function'){
    const r=await bucket.info(filePath);
    if(r.error)throw bad('The uploaded PDF could not be verified. Choose the file again.');
    meta=r.data;
  }
  if(!meta&&typeof bucket.list==='function'){
    const parts=String(filePath).split('/'), name=parts.pop(), folder=parts.join('/');
    const r=await bucket.list(folder,{search:name,limit:10});
    if(r.error)throw bad('The uploaded PDF could not be verified. Choose the file again.');
    meta=(r.data||[]).find(x=>x.name===name);
  }
  if(!meta)throw bad('The uploaded PDF was not found in storage. Choose the file again.');
  const mime=meta.contentType||meta.mimetype||meta.metadata?.mimetype||
             meta.metadata?.contentType||meta.metadata?.content_type;
  const size=Number(meta.size??meta.contentLength??meta.metadata?.size??meta.metadata?.contentLength);
  if(String(mime||'').toLowerCase()!=='application/pdf')throw bad('The signed MOA copy must be a PDF.');
  if(!Number.isFinite(size)||size<=0||size>MAX_MOA_FILE_SIZE){
    throw bad('The PDF must be 10 MB or smaller.');
  }
}

/* Existing Supabase projects may not have run the SQL upgrade that adds the
   optional moas.file_name display column. The object path already contains a
   safe, readable PDF name, so retry once without that column: saving an MOA
   must not depend on a manual migration. The original error is used for any
   other schema/permission problem. */
function missingFileNameColumn(error){
  const text=`${error?.code||''} ${error?.message||''} ${error?.details||''}`;
  return /file_name/i.test(text)&&
    /42703|PGRST20[2-5]|does not exist|Could not find|has no field/i.test(text);
}
async function persistMoaRow(s,row,action,id){
  const run=data=>action==='update'
    ?s.from('moas').update(data).eq('id',id)
    :s.from('moas').insert(data).select('id').single();
  let result=await run(row);
  if(result.error&&Object.hasOwn(row,'file_name')&&missingFileNameColumn(result.error)){
    const {file_name,...legacyRow}=row;
    result=await run(legacyRow);
  }
  return result;
}

export function createMoaHandler(deps={}){
  const makeClient=deps.serverSupabase||serverSupabase;
  return async function handler(req,res){
    if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
    let client=null,newUploadPath=null,saved=false,oldFilePath=null,replaceFile=false;
    try{
      const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if(!token)return res.status(401).json({error:'Sign in required'});
      const s=client=makeClient();
      const {data:{user},error}=await s.auth.getUser(token);
      if(error||!user)return res.status(401).json({error:'Invalid session'});
      const {data:actor,error:actorError}=await s.from('profiles').select('*').eq('id',user.id).single();
      if(actorError)throw actionableError(actorError)||actorError;
      /* Only the Partnership Office Director / Authorized Staff and the Super
         Admin may add or update records. */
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
      const row=validateMoa(b,{isUpdate:action==='update'});
      const fileKeySent=Object.prototype.hasOwnProperty.call(b,'file_path');
      newUploadPath=row.file_path||null;
      replaceFile=action==='update'&&fileKeySent;
      if(newUploadPath)await validateAttachment(s.storage,newUploadPath);

      if(action==='update'){
        const {data:existing,error:readError}=await s.from('moas').select('id,archived,file_path').eq('id',id).single();
        if(readError)throw readError;
        if(!existing)return res.status(404).json({error:'Record not found'});
        if(existing.archived)return res.status(403).json({error:'Archived records cannot be edited'});
        oldFilePath=existing.file_path;
        const up=await persistMoaRow(s,row,'update',id);
        if(up.error)throw up.error;
      }else{
        const dep=await s.from('departments').select('name').eq('name',row.dept).maybeSingle();
        if(dep.error)throw dep.error;
        if(!dep.data)return res.status(400).json({error:'That department no longer exists. Reload and choose another.'});
        const ins=await persistMoaRow(s,row,'create',id);
        if(ins.error)throw ins.error;
        id=ins.data.id;
      }
      saved=true;
      if(replaceFile&&oldFilePath&&oldFilePath!==row.file_path){
        try{await s.storage.from(BUCKET).remove([oldFilePath])}
        catch(e){console.warn('[PU] Could not remove replaced MOA PDF:',e?.message||e)}
      }
      try{
        const audit=await s.from('audit_logs').insert({
          actor:actor.id,kind:'moa',action:action==='update'?'Update':'Insert',detail:String(id)
        });
        if(audit.error)throw audit.error;
      }catch(e){console.warn('[PU] Could not write MOA audit log:',e?.message||e)}
      return res.json({ok:true,id});
    }catch(e){
      /* Do not leave an uploaded PDF behind when the record itself was not
         saved. The old file is deliberately kept on a failed edit. */
      if(!saved&&newUploadPath&&client){
        try{await client.storage.from(BUCKET).remove([newUploadPath])}
        catch(cleanupError){console.warn('[PU] Could not remove unused MOA PDF:',cleanupError?.message||cleanupError)}
      }
      const x=actionableError(e)||e;
      return res.status(x.status||400).json({error:x.message||'Request failed',detail:x.detail||undefined});
    }
  };
}

export default createMoaHandler();
