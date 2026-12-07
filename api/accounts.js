import {createClient} from '@supabase/supabase-js';
export default async function handler(req,res){
 if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
 try{const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]; if(!token)return res.status(401).json({error:'Sign in required'});
 const s=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SECRET_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:{user},error}=await s.auth.getUser(token); if(error||!user)return res.status(401).json({error:'Invalid session'});
 const {data:actor}=await s.from('profiles').select('*').eq('id',user.id).single(); if(!actor?.active||!['admin','super_admin'].includes(actor.role))return res.status(403).json({error:'Forbidden'});
 const b=typeof req.body==='string'?JSON.parse(req.body):req.body; const allowed=actor.role==='super_admin'?['dean','staff','admin','super_admin']:['dean','staff','admin'];
 let id=b.id; if(b.action==='create'){if(!allowed.includes(b.role)||!b.name||!b.email||typeof b.password!=='string'||b.password.length<12)throw Error('Valid name, email, role and 12-character password required'); const r=await s.auth.admin.createUser({email:b.email,password:b.password,email_confirm:true});if(r.error)throw r.error;id=r.data.user.id;const p=await s.from('profiles').insert({id,name:b.name,email:b.email,role:b.role});if(p.error){await s.auth.admin.deleteUser(id);throw p.error;}}
 else {const {data:target}=await s.from('profiles').select('*').eq('id',id).single();if(!target||!allowed.includes(target.role))return res.status(403).json({error:'Forbidden target'});if(id===actor.id)return res.status(403).json({error:'Use another administrator for your own account'});
 if(b.action==='edit'){if(!allowed.includes(b.role)||!b.name)throw Error('Invalid profile');const r=await s.from('profiles').update({name:b.name,role:b.role,active:b.active===true}).eq('id',id);if(r.error)throw r.error;}
 else if(b.action==='password'){if(typeof b.password!=='string'||b.password.length<12)throw Error('Minimum 12 characters');const r=await s.auth.admin.updateUserById(id,{password:b.password});if(r.error)throw r.error;}else throw Error('Unknown action');}
 const audit=await s.from('audit_logs').insert({actor:actor.id,kind:'account',action:b.action,detail:id});if(audit.error)throw audit.error;return res.json({ok:true});
 }catch(e){return res.status(400).json({error:e.message||'Request failed'});}
}
