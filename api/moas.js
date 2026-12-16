import {serverSupabase} from '../lib/server-supabase.js';
import {bad, clean, bearerToken, parseBody, sendError} from '../lib/server-common.js';
import {isDate, todayPH} from '../public/date-utils.js';
export {isDate, todayPH};

/* ============================================================================
   Server-side MOA validation.
   The browser form checks are only for UX, so the same rules are repeated here:
   required fields, the Local/International category, date-only values, the
   expiration ordering, the partner name length and the PDF attachment. Status
   is never accepted from the client; the status view computes it from the
   current Philippine date on every read. Audit rows are written by the database
   trigger (moas.updated_by carries the signed-in user for these server writes).
   ============================================================================ */
const NAME_RE=/^[A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&()\/#+-]*$/;
const FILE_PATH_RE=/^[A-Za-z0-9-]+\/[A-Za-z0-9 .,_'&()#+-]+\.pdf$/i;
const BUCKET='moa-documents';
export const MAX_MOA_FILE_SIZE=10*1024*1024;
/* Fields the browser showed when the edit dialog opened. If any of them changed
   in the meantime, the save is refused so one edit cannot silently overwrite
   another. */
const COMPARED_FIELDS=['title','name','dept','category','signed','expiry','file_path'];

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
  const unverified=bad('The uploaded PDF could not be verified. Choose the file again.');
  const missing=bad('The uploaded PDF was not found in storage. Choose the file again.');
  let meta=null;
  if(typeof bucket.info==='function'){
    const r=await bucket.info(filePath);
    if(r.error){
      if(!/not found|does not exist|404/i.test(`${r.error.message||''} ${r.error.statusCode||''}`))throw unverified;
    }else meta=r.data;
  }
  if(!meta&&typeof bucket.list==='function'){
    const parts=String(filePath).split('/'), name=parts.pop(), folder=parts.join('/');
    const r=await bucket.list(folder,{search:name,limit:10});
    if(r.error)throw unverified;
    meta=(r.data||[]).find(x=>x.name===name)||null;
  }
  if(!meta)throw missing;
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
   must not depend on a manual migration. */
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

/* True when the stored record no longer matches what the editor opened. */
export function changedSinceOpened(existing,expected){
  if(!expected||typeof expected!=='object')return false;
  return COMPARED_FIELDS.some(k=>Object.hasOwn(expected,k)&&
    String(existing[k]??'')!==String(expected[k]??''));
}

export function createMoaHandler(deps={}){
  const makeClient=deps.serverSupabase||serverSupabase;
  return async function handler(req,res){
    if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
    let client=null,newUploadPath=null,saved=false,oldFilePath=null,replaceFile=false;
    try{
      const token=bearerToken(req);
      if(!token)return res.status(401).json({error:'Sign in required'});
      const s=client=makeClient();
      const {data:{user},error}=await s.auth.getUser(token);
      if(error||!user)return res.status(401).json({error:'Invalid session'});
      const {data:actor,error:actorError}=await s.from('profiles').select('id,role,active').eq('id',user.id).maybeSingle();
      if(actorError)throw actorError;
      /* Only the Partnership Office Director / Authorized Staff and the Super
         Admin may add or update records. */
      if(!actor?.active||!['staff','super_admin'].includes(actor.role))return res.status(403).json({error:'Forbidden'});
      const b=parseBody(req);
      const action=['update','restore'].includes(b.action)?b.action:'create';
      let id=b.id;
      if(action!=='create'&&!/^\d+$/.test(String(id??'')))return res.status(400).json({error:'Invalid record.'});
      if(action==='restore'){
        const {data:existing,error:readError}=await s.from('moas').select('id,archived').eq('id',id).maybeSingle();
        if(readError)throw readError;
        if(!existing)return res.status(404).json({error:'Record not found'});
        if(!existing.archived)return res.status(400).json({error:'That record is not archived.'});
        const up=await s.from('moas').update({archived:false,updated_by:actor.id}).eq('id',id);
        if(up.error)throw up.error;
        return res.json({ok:true,id});
      }
      const row=validateMoa(b,{isUpdate:action==='update'});
      row.updated_by=actor.id;
      const fileKeySent=Object.prototype.hasOwnProperty.call(b,'file_path');
      newUploadPath=row.file_path||null;
      replaceFile=action==='update'&&fileKeySent;
      if(newUploadPath)await validateAttachment(s.storage,newUploadPath);

      if(action==='update'){
        const {data:existing,error:readError}=await s.from('moas')
          .select('id,archived,file_path,title,name,dept,category,signed,expiry').eq('id',id).maybeSingle();
        if(readError)throw readError;
        if(!existing)return res.status(404).json({error:'Record not found'});
        if(existing.archived)return res.status(403).json({error:'Archived records cannot be edited'});
        if(changedSinceOpened(existing,b.expected)){
          return res.status(409).json({error:'Another user changed this MOA while you were editing it. Close the form, reload the list, review the current values and save again.'});
        }
        oldFilePath=existing.file_path;
        const up=await persistMoaRow(s,row,'update',id);
        if(up.error)throw up.error;
      }else{
        const dep=await s.from('departments').select('name').eq('name',row.dept).eq('active',true).maybeSingle();
        if(dep.error)throw dep.error;
        if(!dep.data)return res.status(400).json({error:'That department is deactivated or no longer exists. Reload and choose another.'});
        const ins=await persistMoaRow(s,row,'create',id);
        if(ins.error)throw ins.error;
        id=ins.data.id;
      }
      saved=true;
      if(replaceFile&&oldFilePath&&oldFilePath!==row.file_path){
        try{await s.storage.from(BUCKET).remove([oldFilePath])}
        catch(e){console.warn('[PU] Could not remove replaced MOA PDF:',e?.message||e)}
      }
      return res.json({ok:true,id});
    }catch(e){
      /* Do not leave an uploaded PDF behind when the record itself was not
         saved. The old file is deliberately kept on a failed edit. */
      if(!saved&&newUploadPath&&client){
        try{await client.storage.from(BUCKET).remove([newUploadPath])}
        catch(cleanupError){console.warn('[PU] Could not remove unused MOA PDF:',cleanupError?.message||cleanupError)}
      }
      return sendError(res,e);
    }
  };
}

export default createMoaHandler();
