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
  expiry date,
  archived boolean not null default false,
  file_path text,
  history jsonb not null default '[]',
  marked_inactive boolean not null default false
);

-- Existing projects created before the expiration date became optional:
alter table public.moas alter column expiry drop not null;
alter table public.moas add column if not exists marked_inactive boolean not null default false;

-- A partner may hold several MOAs. This table feeds the searchable partner
-- dropdown in the MOA form (sorted A-Z in the UI).
create table if not exists public.partners(
  name text primary key check(length(trim(name))>0),
  created_at timestamptz not null default now()
);

insert into public.partners(name)
select distinct trim(name) from public.moas where length(trim(name))>0
on conflict (name) do nothing;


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
  new.name:=trim(both ' ' from new.name);
  if new.signed>(now() at time zone 'Asia/Manila')::date then
    raise exception 'Signing date cannot be in the future';
  end if;
  -- The expiration date is optional, but it can never precede the signing date.
  if new.expiry is not null and new.expiry<new.signed then
    raise exception 'Expiration date cannot be earlier than the date signed';
  end if;
  if TG_OP='UPDATE' then
    if old.archived and not new.archived then
      raise exception 'Archived records cannot be restored';
    end if;
    new.history:=old.history;
    if old.signed<>new.signed or old.expiry is distinct from new.expiry then
      new.history:=old.history||jsonb_build_array(jsonb_build_object(
        'signed',old.signed,'expiry',old.expiry,'changed_at',now()));
    end if;
  end if;
  return new;
end $$;

create or replace function public.moa_after() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into public.partners(name) values (trim(new.name))
  on conflict (name) do nothing;
  return new;
end $$;

create or replace function public.audit_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  act text := TG_OP;
  det text := 'Configuration changed';
begin
  if TG_TABLE_NAME='moas' then
    det := to_jsonb(new)->>'id';
    if TG_OP='UPDATE' then
      if coalesce((to_jsonb(new)->>'archived')::boolean,false)
         and not coalesce((to_jsonb(old)->>'archived')::boolean,false) then
        act := 'Archive';
      elsif coalesce((to_jsonb(new)->>'marked_inactive')::boolean,false)
            is distinct from coalesce((to_jsonb(old)->>'marked_inactive')::boolean,false) then
        act := case when coalesce((to_jsonb(new)->>'marked_inactive')::boolean,false)
                    then 'Marked inactive' else 'Marked active' end;
      else
        act := 'Update';
      end if;
    else
      act := 'Insert';
    end if;
  end if;
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),act,TG_TABLE_NAME,det);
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

-- Login-related audit entries. The client calls this right after a successful
-- sign-in so the audit log records who opened the portal and when.
create or replace function public.log_login() returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),'Signed in','auth',coalesce((select email from public.profiles where id=auth.uid()),''));
end $$;

-- 3. Row level security ------------------------------------------------------
alter table public.profiles    enable row level security;
alter table public.departments enable row level security;
alter table public.settings    enable row level security;
alter table public.moas        enable row level security;
alter table public.audit_logs  enable row level security;
alter table public.partners    enable row level security;

drop policy if exists profile_read on public.profiles;
create policy profile_read on public.profiles for select to authenticated
  using (id=auth.uid() or public.my_role()='super_admin'
         or (public.my_role()='admin' and role<>'super_admin'));

drop policy if exists partner_read on public.partners;
create policy partner_read on public.partners for select to authenticated
  using (public.my_role() in ('dean','staff','super_admin'));

drop policy if exists partner_add on public.partners;
create policy partner_add on public.partners for insert to authenticated
  with check (public.my_role() in ('staff','super_admin'));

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

-- audit_logs is append-only: no UPDATE/DELETE grants and no policies for them.
-- The Admin can never create, edit, deactivate or assign a Super Admin; the
-- accounts API refuses it, and these policies stop a direct REST call too.
drop policy if exists profile_admin_write on public.profiles;
create policy profile_admin_write on public.profiles for update to authenticated
  using (public.my_role()='super_admin')
  with check (public.my_role()='super_admin');

-- 4. Triggers ----------------------------------------------------------------
drop trigger if exists moa_before on public.moas;
create trigger moa_before before insert or update on public.moas
  for each row execute function public.moa_before();

drop trigger if exists moa_audit on public.moas;
create trigger moa_audit after insert or update on public.moas
  for each row execute function public.audit_change();

drop trigger if exists moa_partner_insert on public.moas;
create trigger moa_partner_insert after insert or update of name on public.moas
  for each row execute function public.moa_after();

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
       case when m.marked_inactive
             or (m.expiry is not null and m.expiry<(now() at time zone 'Asia/Manila')::date)
            then 'Inactive' else 'Active' end as status,
       (m.expiry is not null
        and not m.marked_inactive
        and m.expiry between (now() at time zone 'Asia/Manila')::date
                         and (now() at time zone 'Asia/Manila')::date+s.days) as expiring
from public.moas m cross join public.settings s;

-- 7. Privileges --------------------------------------------------------------
-- RLS policies only filter rows; the browser user also needs SQL privileges
-- on the tables, otherwise every query fails with
-- "permission denied for table ..." (SQLSTATE 42501).
revoke all on public.profiles, public.audit_logs from anon, authenticated;
revoke all on public.moas, public.departments, public.settings, public.partners from anon;
revoke insert, update, delete on public.profiles, public.audit_logs from anon, authenticated;
revoke delete on public.moas, public.departments, public.settings, public.partners from anon, authenticated;

grant usage on schema public to authenticated;
grant select on public.profiles, public.departments, public.settings,
                public.moas, public.audit_logs, public.partners to authenticated;
grant select on public.moa_status to authenticated;
grant insert, update on public.moas to authenticated;
grant insert on public.departments, public.partners to authenticated;
grant update on public.settings to authenticated;
grant usage, select on all sequences in schema public to authenticated;

revoke all on function public.my_role() from public, anon;
revoke all on function public.log_report() from public, anon;
revoke all on function public.log_login() from public, anon;
grant execute on function public.my_role() to authenticated;
grant execute on function public.log_report() to authenticated;
grant execute on function public.log_login() to authenticated;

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
  and c.relname in ('profiles','departments','settings','moas','partners','audit_logs','moa_status')
order by 1;
