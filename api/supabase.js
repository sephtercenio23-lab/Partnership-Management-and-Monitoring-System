import {createClient} from '@supabase/supabase-js';

/*
 * Accept the current Supabase secret-key variable and the legacy service-role
 * variable. Existing Vercel deployments often still use the latter name.
 */
export function serverSupabase(){
  const url=process.env.SUPABASE_URL;
  const key=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!url||!key){
    const error=Error('Server Supabase configuration is missing. Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) in Vercel.');
    error.status=500;
    throw error;
  }
  return createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
}
