import {serverSupabase} from '../lib/server-supabase.js';
import {bearerToken,clean,parseBody,sendError,bad} from '../lib/server-common.js';
import {isDate,todayPH} from '../public/date-utils.js';

const departments=['RPSEA','ECOAST','SBE','SOC','PBS','PUMMA','School of Nursing','Pharmacy','PGS'];
const norm=s=>String(s??'').trim().toLocaleLowerCase();
export function createImportHandler(deps={}){const make=deps.serverSupabase||serverSupabase;return async(req,res)=>{
 if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
 try{
  const token=bearerToken(req);if(!token)return res.status(401).json({error:'Sign in required'});
  const s=make(),{data:{user},error}=await s.auth.getUser(token);if(error||!user)return res.status(401).json({error:'Invalid session'});
  const {data:actor,error:ae}=await s.from('profiles').select('id,role,active').eq('id',user.id).maybeSingle();if(ae)throw ae;
  if(!actor?.active||!['staff','super_admin'].includes(actor.role))return res.status(403).json({error:'Forbidden'});
  const {rows}=parseBody(req);if(!Array.isArray(rows)||rows.length>1000)return res.status(400).json({error:'Provide at most 1,000 rows.'});
  const existing=await s.from('moas').select('name,title,signed');if(existing.error)throw existing.error;
  const partners=await s.from('partners').select('name');if(partners.error)throw partners.error;
  const seen=new Set(), partnerNames=(partners.data||[]).map(x=>x.name), cleanRows=[], results=[];
  for(let i=0;i<rows.length;i++){
   const b=rows[i]||{},row={title:clean(b.title),name:clean(b.name),dept:clean(b.dept),category:clean(b.category),signed:String(b.signed||'').trim(),expiry:String(b.expiry||'').trim()};
   const errors=[];if(!row.title)errors.push('MOA Title is required.');if(!row.name)errors.push('Partner Name is required.');if(!departments.includes(row.dept))errors.push('Department must be one of the 9 active departments.');if(!['Local','International'].includes(row.category))errors.push('Category must be Local or International.');
   if(!isDate(row.signed)||row.signed>todayPH())errors.push('Date Signed must be a valid date no later than today.');
   if(row.expiry&&(!isDate(row.expiry)||row.expiry<=row.signed))errors.push('Expiration Date must be valid and after Date Signed.');
   const key=[norm(row.name),norm(row.title),row.signed].join('|');
   const duplicate=!errors.length&&(seen.has(key)||(existing.data||[]).some(x=>norm(x.name)===norm(row.name)&&norm(x.title)===norm(row.title)&&String(x.signed)===row.signed));
   seen.add(key);
   const similar=partnerNames.find(n=>norm(n)!==norm(row.name)&&(norm(n).includes(norm(row.name))||norm(row.name).includes(norm(n))));
   results.push({row:i+2,status:errors.length?'Error':duplicate||similar?'Warning':'Valid',message:errors.join(' ')||(duplicate?'Duplicate partner, title, and signing date; will be skipped.':similar?`Similar saved partner name: ${similar}.`:'Ready to import.')});
   if(!errors.length&&!duplicate)cleanRows.push({...row,expiry:row.expiry||null});
  }
  if(results.some(x=>x.status==='Error'))return res.status(400).json({results,imported:0,skipped:results.length});
  if(parseBody(req).preview)return res.json({results,imported:0,skipped:results.filter(x=>x.status==='Warning'&&x.message.startsWith('Duplicate')).length});
  const {data,error:rpcError}=await s.rpc('import_moas_atomic',{p_actor:actor.id,p_rows:cleanRows});if(rpcError)throw rpcError;
  const imported=Number(data?.imported??cleanRows.length), skipped=results.length-imported;
  return res.json({ok:true,results,imported,skipped});
 }catch(e){return sendError(res,e)}
}}
export default createImportHandler();
