/* ============================================================================
   Create one test account per role using the Supabase Admin API.
   Run locally (never in the browser) with the server-only credentials:

     SUPABASE_URL=https://YOUR-PROJECT.supabase.co \
     SUPABASE_SECRET_KEY=YOUR_SERVER_ONLY_KEY \
     npm run seed:accounts

   The script is idempotent. It sets the password below on every run so the
   printed credentials always work.
   ============================================================================ */
import {createClient} from '@supabase/supabase-js';

const url=process.env.SUPABASE_URL;
const key=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;
if(!url||!key){
  console.error('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) before running this script.');
  process.exit(1);
}

const accounts=[
  {role:'dean',email:'dean@panpacificu.edu.ph',password:'Dean12345!',name:'Dean Account'},
  {role:'staff',email:'staff@panpacificu.edu.ph',password:'Staff12345!',name:'Staff Account'},
  {role:'admin',email:'admin@panpacificu.edu.ph',password:'Admin12345!',name:'Admin Account'},
  {role:'super_admin',email:'superadmin@panpacificu.edu.ph',password:'SuperAdmin12345!',name:'Super Admin Account'}
];

const s=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});

async function findUser(email){
  for(let page=1;page<=20;page++){
    const {data,error}=await s.auth.admin.listUsers({page,perPage:200});
    if(error)throw error;
    const user=data.users.find(u=>(u.email||'').toLowerCase()===email.toLowerCase());
    if(user)return user;
    if(data.users.length<200)return null;
  }
  return null;
}

const {data:deptRows,error:deptError}=await s.from('departments').select('name').order('name');
if(deptError)throw deptError;
const deanDept=deptRows?.[0]?.name||null;

console.log('Role'.padEnd(14),'Email'.padEnd(34),'Password');
console.log('-'.repeat(78));
for(const a of accounts){
  let user=await findUser(a.email);
  if(user){
    const {error}=await s.auth.admin.updateUserById(user.id,{password:a.password,email_confirm:true});
    if(error)throw error;
  }else{
    const {data,error}=await s.auth.admin.createUser({
      email:a.email,password:a.password,email_confirm:true
    });
    if(error)throw error;
    user=data.user;
  }
  const profile={id:user.id,name:a.name,email:a.email,role:a.role,active:true,
                 dept:a.role==='dean'?deanDept:null};
  const {error}=await s.from('profiles').upsert(profile,{onConflict:'id'});
  if(error)throw error;
  console.log(a.role.padEnd(14),a.email.padEnd(34),a.password);
}
console.log('\nAccounts are ready. Sign in with the credentials above.');