-- Run once in the existing Supabase project's SQL Editor.
-- RLS policies do not grant SQL privileges; these grants allow the authenticated
-- client to query the tables, while the existing policies continue to restrict rows.
grant usage on schema public to authenticated;
grant select on public.profiles, public.departments, public.settings, public.moas, public.audit_logs to authenticated;
grant select on public.moa_status to authenticated;
grant insert,update on public.moas to authenticated;
grant insert on public.departments to authenticated;
grant update on public.settings to authenticated;
grant usage on sequence public.moas_id_seq to authenticated;
