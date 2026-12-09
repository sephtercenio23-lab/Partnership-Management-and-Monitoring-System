-- ============================================================================
-- FIX: console 404s for `sync_notifications` (RPC) and `notifications` (table)
--
-- Symptom (browser console, on every page load / navigation):
--   POST https://<project>.supabase.co/rest/v1/rpc/sync_notifications  404
--   GET  https://<project>.supabase.co/rest/v1/notifications?select=*  404
--
-- Cause: the deployed Supabase project is missing the `notifications` table
-- and the `sync_notifications()` function (PostgREST answers 404 when a
-- table/function is not in its schema cache). The app code is fine - the
-- database was never fully set up with the current schema, or an older
-- schema was installed before notifications existed.
--
-- How to run: Supabase dashboard -> SQL Editor -> paste this WHOLE file
--   -> Run. Then reload the site (hard refresh: Ctrl+Shift+R).
--   It is idempotent: safe to re-run, keeps all existing data.
--
-- This file is the focused repair for the notifications 404s. If OTHER
-- objects are also missing (moa_status, partners, audit_logs, ...), run
-- the whole `supabase/schema.sql` instead - it creates everything.
--
-- NOTE: the SQL Editor only understands SQL. Never paste `npm ...` here.
-- ============================================================================

-- 1. Notifications table ------------------------------------------------------
create table if not exists public.notifications(
  id bigint generated always as identity primary key,
  recipient uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  title text not null,
  detail text,
  moa_id bigint references public.moas(id) on delete cascade,
  dedupe_key text,
  read_at timestamptz,
  emailed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists notifications_recipient_dedupe_idx
  on public.notifications(recipient,dedupe_key);
create index if not exists notifications_recipient_idx
  on public.notifications(recipient,created_at desc);

-- 2. Helper functions (exact copies from schema.sql) -------------------------
-- sync_notifications() depends on sync_expiration_for() -> notify_user(),
-- and the fan-out helpers notify_role() / sync_all_expiration_notifications()
-- are used by the daily email cron (api/cron.js) and the DB triggers.
create or replace function public.notify_user(
  p_recipient uuid, p_kind text, p_title text, p_detail text,
  p_moa_id bigint default null, p_dedupe text default null
) returns void
language plpgsql security definer set search_path='' as $$
begin
  if p_recipient is null then return; end if;
  insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
  values(p_recipient,p_kind,p_title,p_detail,p_moa_id,p_dedupe)
  on conflict (recipient,dedupe_key) do nothing;
end $$;

create or replace function public.notify_role(
  p_roles text[], p_kind text, p_title text, p_detail text,
  p_moa_id bigint default null, p_dedupe text default null
) returns void
language plpgsql security definer set search_path='' as $$
begin
  insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
  select p.id,p_kind,p_title,p_detail,p_moa_id,p_dedupe
  from public.profiles p
  where p.active and (p.role='super_admin' or p.role=any(p_roles))
  on conflict (recipient,dedupe_key) do nothing;
end $$;

create or replace function public.sync_expiration_for(p_user uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
  prof record;
  m record;
  d int;
  today date := (now() at time zone 'Asia/Manila')::date;
begin
  select * into prof from public.profiles where id=p_user and active;
  if prof.id is null or prof.role not in ('dean','staff','super_admin') then return; end if;
  select days into d from public.settings where id=1;
  d:=coalesce(d,30);
  for m in
    select * from public.moas x
    where not x.archived
      and (prof.role in ('staff','super_admin') or (prof.role='dean' and x.dept=prof.dept))
      and (
        (x.expiry is not null and x.expiry<today)
        or (x.expiry is not null and not x.marked_inactive
            and x.expiry between today and today+d)
      )
  loop
    if m.expiry<today then
      perform public.notify_user(p_user,'moa_expired','MOA expired: '||m.title,
        'Partner '||m.name||' is now Inactive. Expired on '||m.expiry||'.',
        m.id,'moa_expired:'||m.id||':'||m.expiry);
    else
      perform public.notify_user(p_user,'moa_expiring','MOA expiring soon: '||m.title,
        'Partner '||m.name||' · expires on '||m.expiry||'.',
        m.id,'moa_expiring:'||m.id||':'||m.expiry);
    end if;
  end loop;
end $$;

create or replace function public.sync_notifications() returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  perform public.sync_expiration_for(auth.uid());
end $$;

create or replace function public.sync_all_expiration_notifications() returns void
language plpgsql security definer set search_path='' as $$
declare u record;
begin
  for u in select id from public.profiles
           where active and role in ('dean','staff','super_admin') loop
    perform public.sync_expiration_for(u.id);
  end loop;
end $$;

create or replace function public.mark_notifications_read(p_ids bigint[] default null) returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  update public.notifications
     set read_at=coalesce(read_at,now())
   where recipient=auth.uid()
     and (p_ids is null or id=any(p_ids));
end $$;

-- 3. Row level security -------------------------------------------------------
alter table public.notifications enable row level security;

drop policy if exists notif_read on public.notifications;
create policy notif_read on public.notifications for select to authenticated
  using (recipient=auth.uid());

-- 4. moa_status view (the other 404 mentioned in the docs) -------------------
-- Recreated only when its base tables exist, so this file never fails on a
-- project that has not installed the rest of the schema yet.
do $$
begin
  if to_regclass('public.moas') is not null
     and to_regclass('public.settings') is not null then
    drop view if exists public.moa_status;
    create view public.moa_status with (security_invoker=true) as
    select m.*,
           case when m.marked_inactive
                 or (m.expiry is not null and m.expiry<(now() at time zone 'Asia/Manila')::date)
                then 'Inactive' else 'Active' end as status,
           (m.expiry is not null
            and not m.marked_inactive
            and m.expiry between (now() at time zone 'Asia/Manila')::date
                             and (now() at time zone 'Asia/Manila')::date+s.days) as expiring
    from public.moas m cross join public.settings s;
  end if;
end $$;

-- 5. Privileges ---------------------------------------------------------------
-- RLS policies only filter rows; without these GRANTs PostgREST answers
-- 42501 (permission denied) instead of the rows.
grant usage on schema public to authenticated;

revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;
grant select, insert, update on public.notifications to service_role;
grant usage, select on all sequences in schema public to authenticated;
grant usage, select on all sequences in schema public to service_role;

do $$
begin
  if to_regclass('public.moa_status') is not null then
    revoke all on public.moa_status from anon, authenticated;
    grant select on public.moa_status to authenticated;
  end if;
end $$;

revoke all on function public.notify_user(uuid,text,text,text,bigint,text) from public, anon, authenticated;
revoke all on function public.notify_role(text[],text,text,text,bigint,text) from public, anon, authenticated;
revoke all on function public.sync_expiration_for(uuid) from public, anon, authenticated;
revoke all on function public.sync_all_expiration_notifications() from public, anon, authenticated;
grant execute on function public.sync_all_expiration_notifications() to service_role;

revoke all on function public.sync_notifications() from public, anon;
revoke all on function public.mark_notifications_read(bigint[]) from public, anon;
grant execute on function public.sync_notifications() to authenticated;
grant execute on function public.mark_notifications_read(bigint[]) to authenticated;

-- 6. Reload the PostgREST schema cache ---------------------------------------
-- Without this the API can keep answering 404 for a while even though the
-- table/function now exist.
notify pgrst, 'reload schema';

-- 7. Verification -------------------------------------------------------------
-- Every row below should show exists = true and can_select = true.
select 'notifications table' as object,
       to_regclass('public.notifications') is not null as exists,
       has_table_privilege('authenticated', 'public.notifications', 'SELECT') as can_select
union all
select 'moa_status view',
       to_regclass('public.moa_status') is not null,
       has_table_privilege('authenticated', 'public.moa_status', 'SELECT')
union all
select 'sync_notifications()',
       to_regprocedure('public.sync_notifications()') is not null,
       has_function_privilege('authenticated', 'public.sync_notifications()', 'EXECUTE')
union all
select 'mark_notifications_read(bigint[])',
       to_regprocedure('public.mark_notifications_read(bigint[])') is not null,
       has_function_privilege('authenticated', 'public.mark_notifications_read(bigint[])', 'EXECUTE')
union all
select 'sync_all_expiration_notifications()',
       to_regprocedure('public.sync_all_expiration_notifications()') is not null,
       has_function_privilege('service_role', 'public.sync_all_expiration_notifications()', 'EXECUTE');
