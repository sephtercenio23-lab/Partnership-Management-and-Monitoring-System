-- ============================================================================
-- PU Partnership Management and Monitoring System - database setup
-- Run this whole file in the Supabase dashboard: SQL Editor -> paste -> Run.
-- This file is IDEMPOTENT: it is safe to run again. Running it a second time
-- keeps all existing agreements, departments and profiles and repairs any
-- missing table privileges / policies.
-- Never paste shell commands (npm, node, git) into the SQL Editor - it only
-- understands SQL.
-- ============================================================================

-- 1. Tables ------------------------------------------------------------------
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
  expiry date not null check(expiry>=signed),
  archived boolean not null default false,
  file_path text,
  history jsonb not null default '[]'
);

create index if not exists moas_dept_idx on public.moas(dept);
create index if not exists moas_expiry_idx on public.moas(expiry);
create index if not exists moas_category_idx on public.moas(category);
create index if not exists moas_name_idx on public.moas(name);

create table if not exists public.audit_logs(
  id bigint generated always as identity primary key,
  actor uuid references auth.users(id),
  action text not null,
  kind text not null,
  detail text,
  created_at timestamptz default now()
);

-- 2. Helper functions --------------------------------------------------------
create or replace function public.my_role() returns text
language sql stable security definer set search_path='' as $$
  select role from public.profiles where id=auth.uid() and active
$$;

create or replace function public.moa_before() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.signed>(now() at time zone 'Asia/Manila')::date then
    raise exception 'Signing date cannot be in the future';
  end if;
  if TG_OP='UPDATE' then
    new.history:=old.history;
    if old.signed<>new.signed or old.expiry<>new.expiry then
      new.history:=old.history||jsonb_build_array(jsonb_build_object(
        'signed',old.signed,'expiry',old.expiry,'changed_at',now()));
    end if;
  end if;
  return new;
end $$;

create or replace function public.audit_change() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),TG_OP,TG_TABLE_NAME,
    case when TG_TABLE_NAME='moas' then to_jsonb(new)->>'id'
         else 'Configuration changed' end);
  return new;
end $$;

create or replace function public.log_report() returns void
language plpgsql security definer set search_path='' as $$
begin
  if coalesce(public.my_role(),'') not in ('dean','staff','super_admin') then
    raise exception 'Forbidden';
  end if;
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),'Generated report','report','Partnership report');
end $$;

-- 3. Row level security ------------------------------------------------------
alter table public.profiles    enable row level security;
alter table public.departments enable row level security;
alter table public.settings    enable row level security;
alter table public.moas        enable row level security;
alter table public.audit_logs  enable row level security;

drop policy if exists profile_read on public.profiles;
create policy profile_read on public.profiles for select to authenticated
  using (id=auth.uid() or public.my_role()='super_admin'
         or (public.my_role()='admin' and role<>'super_admin'));

drop policy if exists dept_read on public.departments;
create policy dept_read on public.departments for select to authenticated
  using (public.my_role() in ('dean','staff','super_admin','admin'));

drop policy if exists dept_add on public.departments;
create policy dept_add on public.departments for insert to authenticated
  with check (public.my_role()='super_admin');

drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select to authenticated
  using (public.my_role() in ('dean','staff','super_admin','admin'));

drop policy if exists settings_write on public.settings;
create policy settings_write on public.settings for update to authenticated
  using (public.my_role()='super_admin') with check (public.my_role()='super_admin');

drop policy if exists moa_read on public.moas;
create policy moa_read on public.moas for select to authenticated
  using (public.my_role() in ('dean','staff','super_admin'));

drop policy if exists moa_add on public.moas;
create policy moa_add on public.moas for insert to authenticated
  with check (public.my_role() in ('staff','super_admin') and not archived and history='[]');

drop policy if exists moa_edit on public.moas;
create policy moa_edit on public.moas for update to authenticated
  using (public.my_role() in ('staff','super_admin') and not archived)
  with check (public.my_role() in ('staff','super_admin'));

drop policy if exists log_read on public.audit_logs;
create policy log_read on public.audit_logs for select to authenticated
  using (public.my_role()='super_admin' or (public.my_role()='admin' and kind='account'));

-- 4. Triggers ----------------------------------------------------------------
drop trigger if exists moa_before on public.moas;
create trigger moa_before before insert or update on public.moas
  for each row execute function public.moa_before();

drop trigger if exists moa_audit on public.moas;
create trigger moa_audit after insert or update on public.moas
  for each row execute function public.audit_change();

drop trigger if exists settings_audit on public.settings;
create trigger settings_audit after update on public.settings
  for each row execute function public.audit_change();

drop trigger if exists dept_audit on public.departments;
create trigger dept_audit after insert on public.departments
  for each row execute function public.audit_change();

-- 5. Storage (private bucket for signed MOA PDFs) -----------------------------
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('moa-documents','moa-documents',false,10485760,array['application/pdf'])
on conflict (id) do nothing;

drop policy if exists file_read on storage.objects;
create policy file_read on storage.objects for select to authenticated
  using (bucket_id='moa-documents' and public.my_role() in ('dean','staff','super_admin'));

drop policy if exists file_add on storage.objects;
create policy file_add on storage.objects for insert to authenticated
  with check (bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'));

-- 6. Status view -------------------------------------------------------------
-- Status/alerts are evaluated against the current Manila date on every read,
-- so no stale stored status and no cron job is required.
drop view if exists public.moa_status;
create view public.moa_status with (security_invoker=true) as
select m.*,
       case when expiry<(now() at time zone 'Asia/Manila')::date
            then 'Inactive' else 'Active' end as status,
       expiry between (now() at time zone 'Asia/Manila')::date
                  and (now() at time zone 'Asia/Manila')::date+s.days as expiring
from public.moas m cross join public.settings s;

-- 7. Privileges --------------------------------------------------------------
-- RLS policies only filter rows; the browser user also needs SQL privileges
-- on the tables, otherwise every query fails with
-- "permission denied for table ..." (SQLSTATE 42501).
revoke all on public.profiles, public.audit_logs from anon, authenticated;
revoke all on public.moas, public.departments, public.settings from anon;
revoke insert, update, delete on public.profiles, public.audit_logs from anon, authenticated;
revoke delete on public.moas, public.departments, public.settings from anon, authenticated;

grant usage on schema public to authenticated;
grant select on public.profiles, public.departments, public.settings,
                public.moas, public.audit_logs to authenticated;
grant select on public.moa_status to authenticated;
grant insert, update on public.moas to authenticated;
grant insert on public.departments to authenticated;
grant update on public.settings to authenticated;
grant usage, select on all sequences in schema public to authenticated;

revoke all on function public.my_role() from public, anon;
revoke all on function public.log_report() from public, anon;
grant execute on function public.my_role() to authenticated;
grant execute on function public.log_report() to authenticated;

-- Tables created later in this schema inherit read access for signed-in users.
alter default privileges in schema public grant select on tables to authenticated;
alter default privileges in schema public grant usage, select on sequences to authenticated;

-- 8. Verification ------------------------------------------------------------
-- Every row below should show rls = true and can_select = true.
select c.relname as object,
       c.relrowsecurity as rls,
       has_table_privilege('authenticated', c.oid, 'SELECT') as can_select,
       has_table_privilege('authenticated', c.oid, 'INSERT') as can_insert,
       has_table_privilege('authenticated', c.oid, 'UPDATE') as can_update,
       (select count(*) from pg_policies p
         where p.schemaname='public' and p.tablename=c.relname) as policies
from pg_class c
join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public'
  and c.relname in ('profiles','departments','settings','moas','audit_logs','moa_status')
order by 1;
