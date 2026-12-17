-- ============================================================================
-- FIX: console errors for `sync_notifications` / `notifications`
--
-- Symptom (browser console):
--   POST /rest/v1/rpc/sync_notifications              404  (table/function missing)
--   GET  /rest/v1/notifications?select=*              404  (table missing)
--   POST /rest/v1/rpc/sync_notifications              400 + [PU] "Could not load
--        notifications: record \"prof\" has no field \"dept\""   <-- this file
--   POST /api/accounts                                400 (cannot create accounts)
--
-- Causes, both repaired here:
--   1. The deployed project is missing the `notifications` table and the
--      `sync_notifications()` function. PostgREST answers 404 for objects that
--      are not in its schema cache.
--   2. `public.profiles.dept` is missing. Every notification function reads it,
--      so they fail with SQLSTATE 42703 ("record \"prof\" has no field \"dept\"")
--      which surfaces as HTTP 400 on the RPC, and `POST /api/accounts` fails the
--      same way when the service role loads the signed-in admin's profile -
--      that is why no account can be created.
--
-- How to run: Supabase dashboard -> SQL Editor -> paste this WHOLE file
--   -> Run. Then reload the site (hard refresh: Ctrl+Shift+R).
--   It is idempotent: safe to re-run, keeps all existing data.
--
-- If OTHER objects are also missing (moa_status, partners, audit_logs, ...),
-- run the whole `supabase/schema.sql` instead - it creates everything.
--
-- NOTE: the SQL Editor only understands SQL. Never paste `npm ...` here.
-- ============================================================================

-- 0. Base tables the repair reads --------------------------------------------
-- Everything below touches profiles / moas / settings, so they are created
-- first when the project is empty. `if not exists` keeps this a no-op on a
-- project that already has them (the normal case).
create table if not exists public.profiles(
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  email text not null,
  role text not null check(role in ('dean','staff','admin','super_admin')),
  active boolean not null default true
);

create table if not exists public.departments(name text primary key);

insert into public.departments(name) values
  ('RPSEA'),('ECOAST'),('SBE'),('SOC'),('PBS'),('PUMMA'),
  ('School of Nursing'),('Pharmacy'),('PGS')
on conflict (name) do nothing;

create table if not exists public.settings(
  id int primary key check(id=1),
  days int not null check(days between 1 and 365)
);

insert into public.settings(id,days) values(1,30) on conflict (id) do nothing;

create table if not exists public.moas(
  id bigint generated always as identity primary key,
  name text not null check(length(trim(name))>0),
  dept text not null references public.departments(name),
  category text not null check(category in ('Local','International')),
  signed date not null,
  expiry date,
  archived boolean not null default false,
  file_path text,
  file_name text,
  history jsonb not null default '[]',
  marked_inactive boolean not null default false
);

-- Columns added after the first release. Each is repaired independently so a
-- project stuck on an older schema becomes usable again.
alter table public.moas alter column expiry drop not null;
alter table public.moas add column if not exists title text not null default '';
alter table public.moas add column if not exists marked_inactive boolean not null default false;
alter table public.moas add column if not exists inactive_reason text;
alter table public.moas add column if not exists inactive_date date;
alter table public.moas add column if not exists file_name text;
update public.moas set file_name=regexp_replace(file_path,'^.*/','')
 where file_name is null and file_path is not null;
update public.moas set title=name where title is null or length(trim(title))=0;

-- profiles.dept: the column the notification functions depend on ------------
-- `add column if not exists dept text references ...` skips silently when the
-- column already exists, so the column and its foreign key are added in two
-- separate steps. This is what lets the file repair a project whose `dept`
-- column is missing entirely - the cause of
--   "record \"prof\" has no field \"dept\"" (42703) on sync_notifications
--   and on POST /api/accounts (which blocks account creation).
alter table public.profiles add column if not exists dept text;

do $$
begin
  if not exists(
    select 1 from pg_constraint
    where conname='profiles_dept_fkey' and conrelid='public.profiles'::regclass
  ) then
    begin
      alter table public.profiles
        add constraint profiles_dept_fkey
        foreign key (dept) references public.departments(name);
    exception when others then
      -- Existing rows may point at departments deleted by hand. Keep the
      -- column usable; the UI only offers rows from public.departments.
      raise notice 'Skipped profiles.dept foreign key: %', sqlerrm;
    end;
  end if;
end $$;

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
create index if not exists notifications_email_queue_idx
  on public.notifications(id)
  where emailed_at is null and kind in ('moa_expiring','moa_expired');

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
  has_other_active boolean;
begin
  select * into prof from public.profiles where id=p_user and active;
  if prof.id is null or prof.role not in ('dean','staff','super_admin') then return; end if;
  select days into d from public.settings where id=1;
  d:=coalesce(d,30);
  for m in
    select * from public.moas x
    where not x.archived
      and not x.marked_inactive
      and x.expiry is not null
      and (prof.role in ('staff','super_admin') or (prof.role='dean' and x.dept=prof.dept))
      and (x.expiry<today or x.expiry between today and today+d)
  loop
    if m.expiry<today then
      has_other_active := exists(
        select 1 from public.moas o
         where o.name=m.name and o.id<>m.id and not o.archived and not o.marked_inactive
           and (o.expiry is null or o.expiry>=today)
      );
      /* Director / Authorized Staff hear about an expired MOA only when the partner
         is now Inactive, i.e. no other MOA of that partner is still Active. */
      if prof.role='staff' and has_other_active then
        continue;
      end if;
      perform public.notify_user(p_user,'moa_expired','MOA expired: '||m.title,
        case when has_other_active
             then 'Partner '||m.name||' ('||m.dept||') remains Active (another agreement is still active). Expired on '||m.expiry||'.'
             else 'Partner '||m.name||' ('||m.dept||') is now Inactive. Expired on '||m.expiry||'.'
        end,
        m.id,'moa_expired:'||m.id||':'||m.expiry);
    else
      perform public.notify_user(p_user,'moa_expiring','MOA expiring soon: '||m.title,
        'Partner '||m.name||' ('||m.dept||') · expires on '||m.expiry||'.',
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

-- Account notifications show the readable role name, never the raw role key
-- ("staff" = Partnership Office Director / Authorized Staff). Same rules as
-- the `roles` map in public/app.js.
create or replace function public.role_label(p_role text) returns text
language sql immutable set search_path='' as $$
  select case coalesce(p_role,'')
    when 'dean' then 'Dean / Department Head'
    when 'staff' then 'Partnership Office Director / Authorized Staff'
    when 'admin' then 'Admin'
    when 'super_admin' then 'Super Admin'
    else coalesce(nullif(btrim(p_role),''),'Unknown role')
  end
$$;

create or replace function public.profile_notify() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  v_roles text[];
  v_old_email text;
  v_new_email text;
begin
  if TG_OP='INSERT' then
    v_roles := case when new.role='super_admin' then array[]::text[] else array['admin'] end;
    insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
    select p.id,'account_created','Account created: '||new.name,
           new.email||' · '||public.role_label(new.role),null,'account_created:'||new.id
    from public.profiles p
    where p.active and p.id<>new.id
      and (p.role='super_admin' or p.role=any(v_roles))
    on conflict (recipient,dedupe_key) do nothing;
    return new;
  end if;
  if TG_OP='UPDATE' then
    v_roles := case when old.role='super_admin' or new.role='super_admin'
                    then array[]::text[] else array['admin'] end;
    if old.active and not new.active then
      perform public.notify_role(v_roles,'account_deactivated',
        'Account deactivated: '||new.name,new.email,null,null);
    end if;
    v_old_email := lower(btrim(coalesce(old.email,'')));
    v_new_email := lower(btrim(coalesce(new.email,'')));
    if v_old_email is distinct from v_new_email then
      insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
      select p.id,'email_changed','Account email changed: '||new.name,
             coalesce(old.email,'')||' → '||coalesce(new.email,''),null,null
      from public.profiles p
      where p.active and p.id<>new.id
        and (p.role='super_admin' or p.role=any(v_roles));
    end if;
    if old.role is distinct from new.role then
      perform public.notify_user(new.id,'role_changed','Your role was changed',
        'Your role is now '||public.role_label(new.role)||'.',null,null);
      insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
      select p.id,'role_changed','Role changed: '||new.name,
             new.email||' is now '||public.role_label(new.role)||'.',null,null
      from public.profiles p
      where p.active and p.id<>new.id
        and (p.role='super_admin' or p.role=any(v_roles));
    end if;
    return new;
  end if;
  return new;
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

-- 5a. service_role (the Vercel API functions in api/*.js).
-- This is the cause of `POST /api/accounts` -> 400
--   permission denied for table profiles
-- Account creation/editing runs server-side with SUPABASE_SECRET_KEY, and that
-- key maps to service_role. Row level security is bypassed for service_role but
-- ordinary SQL privileges are NOT: every write needs an explicit GRANT. A
-- project created from an older schema never had them, and even a current
-- schema granted only notifications.
grant usage on schema public to service_role;

do $$
declare
  t text;
  tables text[] := array['profiles','audit_logs','moas','partners',
                         'departments','settings','notifications','login_attempts'];
begin
  foreach t in array tables loop
    if to_regclass('public.'||t) is not null then
      execute format('grant select, insert, update, delete on public.%I to service_role', t);
    end if;
  end loop;
end $$;

grant usage, select on all sequences in schema public to service_role;

grant usage on schema public to authenticated;

revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;
grant usage, select on all sequences in schema public to authenticated;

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
grant execute on function public.sync_notifications() to authenticated, service_role;
grant execute on function public.mark_notifications_read(bigint[]) to authenticated, service_role;

revoke all on function public.role_label(text) from public, anon;
grant execute on function public.role_label(text) to authenticated, service_role;

-- Attach the account trigger when this repair runs on a project where it was
-- never created. It is the only place account notifications come from.
do $$
begin
  if to_regclass('public.profiles') is not null then
    execute 'drop trigger if exists profile_notify on public.profiles';
    execute 'create trigger profile_notify after insert or update on public.profiles '
         || 'for each row execute function public.profile_notify()';
  end if;
end $$;

-- 6. Reload the PostgREST schema cache ---------------------------------------
-- Without this the API can keep answering 404 for a while even though the
-- table/function now exist.
notify pgrst, 'reload schema';

-- 7. Verification -------------------------------------------------------------
-- Every row below must show exists = true and can_select = true. The first row
-- is the one that was breaking account creation ("prof" has no field "dept").
select 'profiles.dept column' as object,
       exists(select 1 from information_schema.columns
               where table_schema='public' and table_name='profiles'
                 and column_name='dept') as exists,
       has_column_privilege('authenticated','public.profiles','dept','SELECT') as can_select
union all
select 'notifications table',
       to_regclass('public.notifications') is not null,
       has_table_privilege('authenticated', 'public.notifications', 'SELECT')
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
       has_function_privilege('service_role', 'public.sync_all_expiration_notifications()', 'EXECUTE')
union all
-- Account creation runs server-side as service_role. It needs INSERT on
-- profiles and audit_logs; before this repair it got "permission denied".
select 'service_role can write profiles',
       to_regclass('public.profiles') is not null,
       has_table_privilege('service_role','public.profiles','INSERT')
       and has_table_privilege('service_role','public.profiles','UPDATE')
union all
select 'service_role can write audit_logs',
       to_regclass('public.audit_logs') is not null,
       has_table_privilege('service_role','public.audit_logs','INSERT')
union all
select 'service_role can write notifications',
       to_regclass('public.notifications') is not null,
       has_table_privilege('service_role','public.notifications','INSERT');
