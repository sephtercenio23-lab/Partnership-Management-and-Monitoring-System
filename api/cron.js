import {serverSupabase} from '../lib/server-supabase.js';
import nodemailer from 'nodemailer';

/* ============================================================================
   Daily notification email job (Vercel Cron).
   1. Creates any missing expiration notifications for every eligible account
      (the browser bell does the same on sign-in, so the job is a backstop).
   2. Emails each unsent in-app notification through the configured SMTP server.
   The bell uses the same notifications table, so each alert appears both in the
   portal and in the recipient's inbox.

   Supabase's Auth SMTP setting cannot send these custom messages, so this job
   connects to the same SMTP server directly using SMTP_* variables.
   ============================================================================ */
const SCHOOL_EMAIL=/^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const portalUrl=()=>{
  const configured=process.env.PARTNERSHIP_PORTAL_URL||process.env.VERCEL_PROJECT_PRODUCTION_URL||process.env.VERCEL_URL;
  if(!configured)return null;
  try{
    const url=new URL(/^https?:\/\//i.test(configured)?configured:`https://${configured}`);
    return url.protocol==='https:'||url.protocol==='http:'?url.origin:null;
  }catch{return null}
};

export function createHandler({getSupabase=serverSupabase,createTransport=nodemailer.createTransport}={}){
  return async function handler(req,res){
    const secret=process.env.CRON_SECRET;
    if(!secret)return res.status(500).json({error:'CRON_SECRET is not configured'});
    if(req.headers.authorization!==`Bearer ${secret}`)return res.status(401).json({error:'Unauthorized'});
    if(!process.env.SUPABASE_URL||!(process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY))
      return res.status(500).json({error:'Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) in Vercel.'});

    /* Alerts are created first, so the bell shows them even when email is not
       configured yet. Only the email step below depends on SMTP. */
    let s;
    try{
      s=getSupabase();
      const sync=await s.rpc('sync_all_expiration_notifications');
      if(sync.error)throw sync.error;
    }catch(e){return res.status(500).json({error:e.message||'Notification job failed'})}

    const host=process.env.SMTP_HOST, user=process.env.SMTP_USER, pass=process.env.SMTP_PASS;
    const port=Number(process.env.SMTP_PORT||587);
    if(!host||!user||!pass||!Number.isInteger(port)||port<1||port>65535){
      return res.status(503).json({
        error:'SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASS are required. Portal alerts were created, but no email was sent.',
        alertsCreated:true
      });
    }
    const secure=process.env.SMTP_SECURE?process.env.SMTP_SECURE==='true':port===465;
    const from=process.env.SMTP_FROM||user;
    const transporter=createTransport({host,port,secure,auth:{user,pass}});
    try{
      const {data:rows,error}=await s.from('notifications')
        .select('id,title,detail,recipient')
        .is('emailed_at',null)
        .order('id')
        .limit(200);
      if(error)throw error;
      if(!rows?.length)return res.json({ok:true,sent:0,skipped:0});
      const ids=[...new Set(rows.map(r=>r.recipient))];
      const {data:profiles,error:pErr}=await s.from('profiles').select('id,email,name,active').in('id',ids);
      if(pErr)throw pErr;
      const byId=new Map((profiles||[]).map(p=>[p.id,p]));
      let sent=0,skipped=0;
      for(const n of rows){
        const p=byId.get(n.recipient);
        /* Deactivated or non-school recipients are marked as processed so the job
           does not retry them forever. Their in-app alert remains on the bell. */
        if(!p?.active||!SCHOOL_EMAIL.test(p.email)){
          const {error:markError}=await s.from('notifications').update({emailed_at:new Date().toISOString()}).eq('id',n.id);
          if(markError)throw markError;
          skipped++;continue;
        }
        const subject=String(n.title||'Partnership Portal notification').replace(/[\r\n]+/g,' ').slice(0,180);
        const detail=String(n.detail||'');
        const link=portalUrl();
        const html=`<div style="font-family:Arial,sans-serif"><h2 style="color:#1b4557">${esc(n.title)}</h2><p>${esc(detail)}</p><p>Sign in to the Partnership Portal to review this notification${link?`.<br><a href="${esc(link)}">Open Partnership Portal</a>`:'.'}</p></div>`;
        const text=`${n.title}\n\n${detail}\n\nSign in to the Partnership Portal to review this notification${link?`:\n${link}`:'.'}`;
        try{
          const result=await transporter.sendMail({from,to:p.email,subject,html,text});
          if(!result.accepted?.length)throw Error('SMTP server did not accept the recipient');
        }catch(e){
          return res.status(502).json({error:'SMTP server rejected a message',detail:String(e.message||e).slice(0,500),sent});
        }
        sent++;
        const {error:markError}=await s.from('notifications').update({emailed_at:new Date().toISOString()}).eq('id',n.id);
        if(markError)throw Error('Email accepted but could not mark notification as emailed; it may be sent again: '+markError.message);
      }
      return res.json({ok:true,sent,skipped});
    }catch(e){return res.status(500).json({error:e.message||'Notification job failed'})}
  };
}

export default createHandler();
