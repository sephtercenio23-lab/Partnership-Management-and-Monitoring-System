import {createClient} from '@supabase/supabase-js';

/* ============================================================================
   Daily expiration-alert email job (Vercel Cron).
   Creates any missing expiration notifications for every eligible account,
   then emails the school address of each recipient. The browser bell uses the
   same notifications table, so an alert appears in both places.
   ============================================================================ */
const SCHOOL_EMAIL=/^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export default async function handler(req,res){
 const secret=process.env.CRON_SECRET;
 if(!secret)return res.status(500).json({error:'CRON_SECRET is not configured'});
 if(req.headers.authorization!==`Bearer ${secret}`)return res.status(401).json({error:'Unauthorized'});
 if(!process.env.SUPABASE_URL||!process.env.SUPABASE_SECRET_KEY)
   return res.status(500).json({error:'Supabase environment variables are missing'});
 const key=process.env.RESEND_API_KEY;
 if(!key)return res.status(500).json({error:'RESEND_API_KEY is not configured'});
 const s=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SECRET_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 try{
  const sync=await s.rpc('sync_all_expiration_notifications');
  if(sync.error)throw sync.error;
  const {data:rows,error}=await s.from('notifications')
    .select('id,title,detail,recipient')
    .is('emailed_at',null)
    .in('kind',['moa_expiring','moa_expired'])
    .order('id')
    .limit(200);
  if(error)throw error;
  if(!rows?.length)return res.json({ok:true,sent:0,skipped:0});
  const ids=[...new Set(rows.map(r=>r.recipient))];
  const {data:profiles,error:pErr}=await s.from('profiles').select('id,email,name,active').in('id',ids);
  if(pErr)throw pErr;
  const byId=new Map((profiles||[]).map(p=>[p.id,p]));
  const from=process.env.RESEND_FROM||'Partnership Portal <onboarding@resend.dev>';
  let sent=0,skipped=0;
  for(const n of rows){
   const p=byId.get(n.recipient);
   if(!p?.active||!SCHOOL_EMAIL.test(p.email)){
    await s.from('notifications').update({emailed_at:new Date().toISOString()}).eq('id',n.id);
    skipped++;continue;
   }
   const html=`<div style="font-family:Arial,sans-serif"><h2 style="color:#1b4557">${esc(n.title)}</h2><p>${esc(n.detail||'')}</p><p>Open the Partnership Portal to review this MOA.</p></div>`;
   const r=await fetch('https://api.resend.com/emails',{
    method:'POST',
    headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
    body:JSON.stringify({from,to:[p.email],subject:n.title,html})
   });
   if(!r.ok){
    const text=await r.text();
    return res.status(502).json({error:'Email provider rejected a message',detail:text.slice(0,500),sent});
   }
   await s.from('notifications').update({emailed_at:new Date().toISOString()}).eq('id',n.id);
   sent++;
  }
  return res.json({ok:true,sent,skipped});
 }catch(e){return res.status(500).json({error:e.message||'Notification job failed'})}
}