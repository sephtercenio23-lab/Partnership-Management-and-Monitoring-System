import nodemailer from 'nodemailer';
import {serverSupabase} from './supabase.js';

const pending=new Set();

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST')return res.status(405).end();
  const email=String(req.body?.email||'').trim().toLowerCase();
  if(!/^[a-z0-9._%+-]{1,64}@panpacificu\.edu\.ph$/.test(email))return res.status(400).end();
  const {SMTP_HOST:host,SMTP_USER:user,SMTP_PASS:pass,SMTP_FROM}=process.env;
  const port=Number(process.env.SMTP_PORT||587);
  const secure=process.env.SMTP_SECURE?process.env.SMTP_SECURE==='true':port===465;
  if(!host||!user||!pass)return res.status(503).end();

  // Keep the response identical for unknown, inactive and recently emailed users.
  const accepted=()=>res.status(202).end();
  if(pending.has(email))return accepted();
  pending.add(email);
  try{
    const db=serverSupabase();
    const {data:profile,error}=await db.from('profiles').select('id').eq('email',email).eq('active',true).maybeSingle();
    if(error)throw error;
    if(!profile)return accepted();
    const {data,error:lookupError}=await db.auth.admin.getUserById(profile.id);
    if(lookupError)throw lookupError;
    if(data.user.email?.toLowerCase()!==email)return accepted();
    if(Date.now()-Date.parse(data.user.recovery_sent_at)<60000)return accepted();

    // Generate only: Supabase stores and verifies the OTP but sends no link email.
    const {data:recovery,error:issueError}=await db.auth.admin.generateLink({type:'recovery',email});
    if(issueError)throw issueError;
    const code=recovery.properties.email_otp;
    if(!/^\d{6}$/.test(code)){
      console.error('Set Supabase Auth email OTP length to 6.');
      return res.status(503).end();
    }
    const mail=nodemailer.createTransport({host,port,secure,requireTLS:true,auth:{user,pass}});
    await mail.sendMail({
      from:SMTP_FROM||user,to:email,subject:'Your password reset code',
      text:`Your Partnership Portal password reset code is ${code}.\n\nEnter this code on the Forgot password page. Do not share it with anyone. If you did not request a reset, ignore this email.`
    });
    return accepted();
  }catch{
    return res.status(503).end();
  }finally{pending.delete(email)}
}
