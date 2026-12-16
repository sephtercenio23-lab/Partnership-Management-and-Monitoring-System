import assert from 'node:assert/strict';
import {
  isDate, todayPH, validateMoa, validateAttachment, createMoaHandler, MAX_MOA_FILE_SIZE
} from '../api/moas.js';
import {isDate as clientIsDate} from '../public/date-utils.js';

const good='Strong!2026';
const base={
  title:'Academic Partnership Agreement',
  name:'Demo Partner 001',
  dept:'PGS',
  category:'International',
  signed:'2024-12-07'
};
const filePath='123e4567-e89b-12d3-a456-426614174000/Agreement_2026.pdf';

/* Shared date helpers: valid Date object / ISO string only. */
assert.equal(isDate(new Date()),true);
assert.equal(isDate(new Date('invalid')),false);
assert.equal(isDate('2024-02-29'),true);
assert.equal(isDate('2025-02-30'),false);
assert.equal(isDate('07/12/2024'),false);
assert.equal(isDate(''),false);
assert.equal(clientIsDate('2024-02-29'),true);
assert.equal(clientIsDate('31/12/2024'),false);
assert.match(todayPH(),/^\d{4}-\d{2}-\d{2}$/);

/* Optional expiration is stored as null; invalid order is refused. */
const noExpiry=validateMoa(base);
assert.equal(noExpiry.expiry,null);
assert.equal(noExpiry.file_path,null);
assert.equal(noExpiry.file_name,null);
assert.equal(validateMoa({...base,expiry:'2027-05-04'}).expiry,'2027-05-04');
assert.throws(()=>validateMoa({...base,expiry:'2024-12-06'}),/cannot be earlier/i);
assert.throws(()=>validateMoa({...base,expiry:'07/05/2027'}),/valid expiration date/i);
assert.throws(()=>validateMoa({...base,signed:'07/12/2024'}),/date signed/i);

/* Upload validation uses the object's real metadata. */
await validateAttachment({from:()=>({info:async()=>({data:{contentType:'application/pdf',size:1024},error:null})})},filePath);
await assert.rejects(
  validateAttachment({from:()=>({info:async()=>({data:{contentType:'text/plain',size:1024},error:null})})},filePath),
  /must be a PDF/i
);
await assert.rejects(
  validateAttachment({from:()=>({info:async()=>({data:{contentType:'application/pdf',size:MAX_MOA_FILE_SIZE+1},error:null})})},filePath),
  /10 MB or smaller/i
);
assert.throws(()=>validateMoa({...base,file_path:'../outside.pdf',file_name:'outside.pdf'}),/attachment path/i);

/* An edit with no file keys must not touch the existing signed copy. */
const untouched=validateMoa(base,{isUpdate:true});
assert.equal(Object.hasOwn(untouched,'file_path'),false);
assert.equal(Object.hasOwn(untouched,'file_name'),false);

/* Handler-level add/update with and without a file / expiration date. */
function mockClient({existing=null,info={contentType:'application/pdf',size:2048},infoError=null,legacyFileName=false}={}){
  const calls={inserts:[],updates:[],removed:[],audit:[]};
  const actor={id:'user-1',role:'staff',active:true};
  const result=(data,error=null)=>Promise.resolve({data,error});
  let legacyFileNameRejected=false;
  const fileNameError=()=>({
    code:'PGRST204',
    message:"Could not find the 'file_name' column of 'moas' in the schema cache"
  });
  const rejectLegacyFileName=row=>{
    if(!legacyFileName||legacyFileNameRejected||!row||!Object.hasOwn(row,'file_name'))return null;
    legacyFileNameRejected=true;
    return fileNameError();
  };
  function from(table){
    const state={table};
    const q={
      select(){return q},
      eq(){return q},
      single(){
        if(table==='profiles')return result(actor);
        if(table==='moas'&&state.insert){
          const error=rejectLegacyFileName(state.insert);
          return error?result(null,error):result({id:99});
        }
        if(table==='moas')return result(existing);
        if(table==='departments')return result({name:'PGS'});
        return result(null);
      },
      maybeSingle(){
        if(table==='profiles')return result(actor);
        if(table==='moas'&&state.table==='moas')return result(existing);
        return result(table==='departments'?{name:'PGS'}:null)
      },
      update(row){state.update=row;calls.updates.push({table,row});return q},
      insert(row){
        state.insert=row;calls.inserts.push({table,row});
        const promise=result({id:99},null);
        promise.select=()=>q;
        return promise;
      },
      then(resolve,reject){
        const error=table==='moas'&&state.update?rejectLegacyFileName(state.update):null;
        return (error?result(null,error):result(null,null)).then(resolve,reject);
      },
      catch(reject){return result(null,null).catch(reject)},
      finally(done){return result(null,null).finally(done)}
    };
    return q;
  }
  return {
    calls,
    auth:{
      getUser:async()=>result({user:{id:'user-1'}}),
      admin:{updateUserById:async()=>result({user:{id:'user-1'}})}
    },
    from,
    storage:{
      from:()=>({
        info:async()=>infoError?{data:null,error:infoError}:{data:info,error:null},
        remove:async paths=>{calls.removed.push(...paths);return result([])}
      })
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
async function call(body,options={}){
  const client=mockClient(options);
  const handler=createMoaHandler({serverSupabase:()=>client});
  const res=response();
  await handler({method:'POST',headers:{authorization:'Bearer valid-token'},body},res);
  return {res,client};
}

let out=await call({...base,action:'create',expiry:null});
assert.equal(out.res.statusCode,200,'create without file/date must succeed');
assert.equal(out.res.body.error,undefined,out.res.body.error);
assert.equal(out.client.calls.inserts.find(x=>x.table==='moas').row.expiry,null);
assert.equal(out.client.calls.inserts.find(x=>x.table==='moas').row.file_path,null);

out=await call({...base,action:'create',expiry:'2027-05-04',file_path:filePath,file_name:'Agreement_2026.pdf'});
assert.equal(out.res.statusCode,200,'create with file/date must succeed');
assert.equal(out.client.calls.inserts.find(x=>x.table==='moas').row.expiry,'2027-05-04');
assert.equal(out.client.calls.inserts.find(x=>x.table==='moas').row.file_path,filePath);

out=await call({...base,action:'update',id:5,expiry:null},{existing:{id:5,archived:false,file_path:'old/agreement.pdf'}});
assert.equal(out.res.statusCode,200,'update without file/date must succeed');
const updateRow=out.client.calls.updates.find(x=>x.table==='moas').row;
assert.equal(updateRow.expiry,null);
assert.equal(Object.hasOwn(updateRow,'file_path'),false,'old file must be preserved');
assert.equal(out.client.calls.removed.includes('old/agreement.pdf'),false);

out=await call({...base,action:'update',id:5,expiry:'2027-05-04',file_path:filePath,file_name:'Agreement_2026.pdf'},
  {existing:{id:5,archived:false,file_path:'old/agreement.pdf'}});
assert.equal(out.res.statusCode,200,'update with replacement file must succeed');
assert.equal(out.client.calls.updates.find(x=>x.table==='moas').row.file_path,filePath);
assert.ok(out.client.calls.removed.includes('old/agreement.pdf'),'replaced file should be cleaned up');

out=await call({...base,action:'update',id:5,expiry:'2024-12-01'},{existing:{id:5,archived:false}});
assert.equal(out.res.statusCode,400);
assert.match(out.res.body.error,/cannot be earlier/i);

out=await call({...base,action:'create',file_path:filePath,file_name:'Agreement_2026.pdf'},
  {info:{contentType:'text/plain',size:2048}});
assert.equal(out.res.statusCode,400,'server must reject non-PDF attachment metadata');
assert.ok(out.client.calls.removed.includes(filePath),'unused upload should be removed');

/* A database that has not yet run the SQL migration must still save MOAs:
   the API retries without the optional display-name column. */
out=await call({...base,action:'create',expiry:null},{legacyFileName:true});
assert.equal(out.res.statusCode,200,'legacy schema create must succeed');
const legacyInserts=out.client.calls.inserts.filter(x=>x.table==='moas');
assert.equal(legacyInserts.length,2);
assert.equal(Object.hasOwn(legacyInserts[0].row,'file_name'),true);
assert.equal(Object.hasOwn(legacyInserts[1].row,'file_name'),false);
assert.equal(legacyInserts[1].row.file_path,null);

out=await call({...base,action:'update',id:5,file_path:filePath,file_name:'Agreement_2026.pdf'},
  {legacyFileName:true,existing:{id:5,archived:false,file_path:'old/agreement.pdf'}});
assert.equal(out.res.statusCode,200,'legacy schema update must succeed');
const legacyUpdates=out.client.calls.updates.filter(x=>x.table==='moas');
assert.equal(legacyUpdates.length,2);
assert.equal(Object.hasOwn(legacyUpdates[0].row,'file_name'),true);
assert.equal(Object.hasOwn(legacyUpdates[1].row,'file_name'),false);
assert.equal(legacyUpdates[1].row.file_path,filePath);

console.log('MOA date, attachment and add/update API checks passed');
