import {createClient} from '@supabase/supabase-js';
import {serverSupabase} from './supabase.js';

/* Keep notification schema errors inside the API: a stale Supabase project
 * otherwise produces noisy browser 404s for both the RPC and table. */
export default async function handler(req,res){
  if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
  try{
    const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if(!token)return res.status(401).json({error:'Sign in required'});
    const server=serverSupabase();
    const {data:{user},error:authError}=await server.auth.getUser(token);
    if(authError||!user)return res.status(401).json({error:'Invalid session. Sign in again and retry.'});
    const {data:profile,error:profileError}=await server.from('profiles').select('active').eq('id',user.id).maybeSingle();
    if(profileError)throw profileError;
    if(!profile?.active)return res.status(403).json({error:'This account is inactive or has no profile.'});

    const publicKey=process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY;
    if(!publicKey)return res.status(500).json({error:'Set SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) in Vercel.'});
    const client=createClient(process.env.SUPABASE_URL,publicKey,{
      auth:{persistSession:false,autoRefreshToken:false},
      global:{headers:{Authorization:`Bearer ${token}`}}
    });
    const body=typeof req.body==='string'?JSON.parse(req.body):(req.body||{});
    if(body.action==='mark-read'){
      const {error}=await client.rpc('mark_notifications_read',{p_ids:null});
      if(error)return res.json({available:false});
      return res.json({available:true});
    }
    if(body.action!=='load')return res.status(400).json({error:'Unknown action'});
    const {error:syncError}=await client.rpc('sync_notifications');
    if(syncError)return res.json({available:false});
    const {data,error}=await client.from('notifications').select('*').order('created_at',{ascending:false}).limit(50);
    if(error)return res.json({available:false});
    return res.json({available:true,notifications:data||[]});
  }catch(error){
    return res.status(error.status||500).json({error:error.message||'Notification request failed'});
  }
}
