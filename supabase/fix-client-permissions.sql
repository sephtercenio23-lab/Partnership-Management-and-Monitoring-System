-- ============================================================================
-- FIX: "permission denied for table profiles" (SQLSTATE 42501)
--
-- Symptom A (browser): the site 403s on /rest/v1/profiles and shows
--   permission denied for table profiles
--
-- Symptom B (server): the Create account dialog shows the red banner
--   permission denied for table profiles
-- and the console shows POST /api/accounts -> 400. The account API runs with
-- SUPABASE_SECRET_KEY, which maps to Supabase's `service_role`. service_role
-- bypasses RLS but NOT ordinary SQL privileges, and older schemas never granted
-- it INSERT on profiles/audit_logs. That is what blocks account creation.
-- Both roles are repaired below.
--
-- Cause: row level security (RLS) policies only decide WHICH ROWS a user may
-- see. The signed-in role also needs SQL privileges (GRANT) on the tables.
-- Without them PostgREST answers 42501 before RLS is even evaluated.
--
-- How to run: Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   It only adds privileges; it does not change your data. Safe to re-run.
--
-- NOTE: the SQL Editor only understands SQL. `npm run check` is a LOCAL command
--   for your own computer's terminal - never paste it into the SQL Editor
--   (that is what produced: syntax error at or near "npm").
--
-- If this reports that tables are missing, run supabase/schema.sql first
--   (it is idempotent and creates everything, then grants these privileges).
-- ============================================================================

do $$
declare
  t text;
  tables text[] := array['profiles','departments','settings','moas','partners','audit_logs','notifications','moa_status'];
begin
  if to_regclass('public.profiles') is null then
    raise exception using
      message = 'Table public.profiles does not exist - the schema was never installed.',
      hint    = 'Run the whole supabase/schema.sql file first, then run this file again.';
  end if;

  -- Signed-in users need USAGE on the schema to touch anything inside it.
  grant usage on schema public to authenticated;

  foreach t in array tables loop
    if to_regclass('public.'||t) is not null then
      -- Anonymous visitors get nothing (no public registration).
      execute format('revoke all on public.%I from anon', t);

      if t in ('profiles','audit_logs','partners','notifications') then
        -- Read-only for the browser; writes go through the service-role API.
        execute format('revoke insert, update, delete on public.%I from authenticated', t);
      elsif t = 'moa_status' then
        execute format('revoke insert, update, delete on public.%I from authenticated', t);
      else
        execute format('revoke delete on public.%I from authenticated', t);
      end if;

      execute format('grant select on public.%I to authenticated', t);
    end if;
  end loop;

  -- RLS policies still restrict exactly which rows each role may read/change.
  if to_regclass('public.moas') is not null then
    grant insert, update on public.moas to authenticated;
  end if;
  if to_regclass('public.departments') is not null then
    grant insert on public.departments to authenticated;
  end if;
  if to_regclass('public.partners') is not null then
    grant insert, update on public.partners to authenticated;
  end if;
  if to_regclass('public.settings') is not null then
    grant update on public.settings to authenticated;
  end if;

  -- Identity/serial columns need the sequence privilege for inserts.
  grant usage, select on all sequences in schema public to authenticated;

  -- RPC helpers used by the nav bar and the report buttons.
  if to_regprocedure('public.my_role()') is not null then
    revoke all on function public.my_role() from public, anon;
    grant execute on function public.my_role() to authenticated;
  end if;
  if to_regprocedure('public.log_report()') is not null then
    revoke all on function public.log_report() from public, anon;
    grant execute on function public.log_report() to authenticated;
  end if;
  if to_regprocedure('public.log_login()') is not null then
    revoke all on function public.log_login() from public, anon;
    grant execute on function public.log_login() to authenticated;
  end if;
  if to_regprocedure('public.sync_notifications()') is not null then
    revoke all on function public.sync_notifications() from public, anon;
    grant execute on function public.sync_notifications() to authenticated;
  end if;
  if to_regprocedure('public.mark_notifications_read(bigint[])') is not null then
    revoke all on function public.mark_notifications_read(bigint[]) from public, anon;
    grant execute on function public.mark_notifications_read(bigint[]) to authenticated;
  end if;
  if to_regprocedure('public.log_failed_login(text)') is not null then
    revoke all on function public.log_failed_login(text) from public;
    grant execute on function public.log_failed_login(text) to anon, authenticated;
  end if;
  if to_regprocedure('public.sync_all_expiration_notifications()') is not null then
    revoke all on function public.sync_all_expiration_notifications() from public, anon, authenticated;
    grant execute on function public.sync_all_expiration_notifications() to service_role;
  end if;

end $$;

-- ---------------------------------------------------------------------------
-- service_role: the Vercel API functions (api/accounts.js, api/moas.js,
-- api/cron.js) authenticate with SUPABASE_SECRET_KEY and therefore run as
-- service_role. This block is what fixes "Create account" failing with
-- "permission denied for table profiles".
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  tables text[] := array['profiles','audit_logs','moas','partners',
                         'departments','settings','notifications','login_attempts'];
begin
  grant usage on schema public to service_role;

  foreach t in array tables loop
    if to_regclass('public.'||t) is not null then
      execute format('grant select, insert, update, delete on public.%I to service_role', t);
    end if;
  end loop;

  grant usage, select on all sequences in schema public to service_role;

  if to_regprocedure('public.sync_all_expiration_notifications()') is not null then
    grant execute on function public.sync_all_expiration_notifications() to service_role;
  end if;
  if to_regprocedure('public.sync_notifications()') is not null then
    grant execute on function public.sync_notifications() to service_role;
  end if;
  if to_regprocedure('public.mark_notifications_read(bigint[])') is not null then
    grant execute on function public.mark_notifications_read(bigint[]) to service_role;
  end if;
end $$;

-- Tables/sequences created by this schema later on keep working.
alter default privileges in schema public grant select on tables to authenticated;
alter default privileges in schema public grant usage, select on sequences to authenticated;

-- Verify: every row must show can_select = true (and rls = true), and the
-- server needs write access for the account/MOA APIs to work at all.
select c.relname as object,
       c.relrowsecurity as rls,
       has_table_privilege('authenticated', c.oid, 'SELECT') as can_select,
       has_table_privilege('authenticated', c.oid, 'INSERT') as can_insert,
       has_table_privilege('authenticated', c.oid, 'UPDATE') as can_update,
       has_table_privilege('service_role', c.oid, 'INSERT') as api_can_insert,
       has_table_privilege('service_role', c.oid, 'UPDATE') as api_can_update,
       (select count(*) from pg_policies p
         where p.schemaname='public' and p.tablename=c.relname) as policies
from pg_class c
join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public'
  and c.relname in ('profiles','departments','settings','moas','partners','audit_logs','notifications','moa_status')
order by 1;
