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
-- Deactivated departments keep their MOAs and history, but no new MOA or account
-- may use them. Re-activating restores them to the forms.
alter table public.departments add column if not exists active boolean not null default true;

insert into public.departments(name) values
  ('RPSEA'),('ECOAST'),('SBE'),('SOC'),('PBS'),('PUMMA'),
  ('School of Nursing'),('Pharmacy'),('PGS')
on conflict (name) do nothing;

-- The Dean's department decides which MOA notifications they receive.
--
-- This is done in two steps on purpose. `alter table ... add column if not
-- exists dept text references public.departments(name)` silently does NOTHING
-- when the column already exists, so a project where `dept` was added once
-- without the foreign key (or where the column was dropped and re-added by
-- hand) can never be repaired by the one-liner. Worse, every function that
-- reads `profiles.dept` then fails at run time:
--   "record \"prof\" has no field \"dept\"" (SQLSTATE 42703) -> HTTP 400 on
--   POST /rest/v1/rpc/sync_notifications, and POST /api/accounts 400 when the
--   service role loads the actor profile.
-- Adding the column and the constraint separately makes this file able to
-- repair both halves.
alter table public.profiles add column if not exists dept text;

do $$
begin
  if not exists(
    select 1 from pg_constraint
    where conname='profiles_dept_fkey'
      and conrelid='public.profiles'::regclass
  ) then
    begin
      alter table public.profiles
        add constraint profiles_dept_fkey
        foreign key (dept) references public.departments(name);
    exception when others then
      -- Existing rows may point at departments that were deleted by hand.
      -- Keep the column usable; the UI only offers rows from public.departments.
      raise notice 'Skipped profiles.dept foreign key: %', sqlerrm;
    end;
  end if;
end $$;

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

-- Existing projects created before the expiration date became optional:
alter table public.moas alter column expiry drop not null;
alter table public.moas add column if not exists marked_inactive boolean not null default false;
-- MOA title is typed in while uploading/creating the record. Existing rows
-- inherit their partner name as a title so the new rule stays valid.
alter table public.moas add column if not exists title text not null default '';
alter table public.moas add column if not exists inactive_reason text;
alter table public.moas add column if not exists inactive_date date;
-- Display name for the private signed-copy object.
alter table public.moas add column if not exists file_name text;
-- The API writes MOAs with the service role, which has no auth.uid(). It stores
-- the signed-in user here so the audit trigger can still name the person.
alter table public.moas add column if not exists updated_by uuid references auth.users(id) on delete set null;
update public.moas set file_name=regexp_replace(file_path,'^.*/','')
 where file_name is null and file_path is not null;
alter table public.moas drop constraint if exists moas_file_name_check;
alter table public.moas add constraint moas_file_name_check
  check(file_name is null or (length(btrim(file_name)) between 1 and 255 and lower(file_name) like '%.pdf'));
update public.moas set title=name where title is null or length(trim(title))=0;
alter table public.moas alter column title set not null;
alter table public.moas drop constraint if exists moas_title_check;
alter table public.moas add constraint moas_title_check check(length(trim(title))>0);
alter table public.moas drop constraint if exists moas_inactive_reason_check;
alter table public.moas add constraint moas_inactive_reason_check
  check(inactive_reason is null or length(trim(inactive_reason))<=500);

-- Records marked Inactive before reason tracking existed stay editable.
update public.moas
   set inactive_reason=coalesce(nullif(trim(inactive_reason),''),'Marked inactive before reason tracking was enabled'),
       inactive_date=coalesce(inactive_date,(now() at time zone 'Asia/Manila')::date)
 where marked_inactive and (inactive_reason is null or btrim(inactive_reason)='' or inactive_date is null);

-- A partner may hold several MOAs. This table feeds the searchable partner
-- dropdown in the MOA form (sorted A-Z in the UI).
create table if not exists public.partners(
  name text primary key check(length(trim(name))>0),
  created_at timestamptz not null default now()
);

insert into public.partners(name)
select distinct trim(name) from public.moas where length(trim(name))>0
on conflict (name) do nothing;

-- Reject partner names that differ only by case or surrounding spaces.
do $$
begin
  if not exists(
    select 1 from public.partners
     group by lower(btrim(name))
    having count(*)>1
  ) then
    create unique index if not exists partners_name_ci_idx
      on public.partners(lower(btrim(name)));
  end if;
end $$;


create index if not exists moas_dept_idx on public.moas(dept);
create index if not exists moas_expiry_idx on public.moas(expiry);
create index if not exists moas_category_idx on public.moas(category);
create index if not exists moas_name_idx on public.moas(name);

-- Department renames cascade to MOAs and profiles (see rename_department).
alter table public.moas drop constraint if exists moas_dept_fkey;
alter table public.moas add constraint moas_dept_fkey
  foreign key (dept) references public.departments(name) on update cascade;
do $$
begin
  alter table public.profiles drop constraint if exists profiles_dept_fkey;
  alter table public.profiles add constraint profiles_dept_fkey
    foreign key (dept) references public.departments(name) on update cascade;
exception when others then
  raise notice 'Skipped profiles.dept foreign key: %', sqlerrm;
end $$;

create table if not exists public.audit_logs(
  id bigint generated always as identity primary key,
  actor uuid references auth.users(id),
  action text not null,
  kind text not null,
  detail text,
  created_at timestamptz default now()
);

-- Notifications are created by the database/server, never by the browser.
-- dedupe_key prevents repeated expiration alerts for the same MOA and date.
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
-- Only expiring/expired agreement alerts are queued for the daily email job.
create index if not exists notifications_email_queue_idx
  on public.notifications(id)
  where emailed_at is null and kind in ('moa_expiring','moa_expired');

-- Failed sign-in attempts feed the Admin/Super Admin security notification.
create table if not exists public.login_attempts(
  id bigint generated always as identity primary key,
  email text not null,
  created_at timestamptz not null default now()
);
create index if not exists login_attempts_email_idx
  on public.login_attempts(email,created_at desc);

-- 2. Helper functions --------------------------------------------------------
create or replace function public.my_role() returns text
language sql stable security definer set search_path='' as $$
  select role from public.profiles where id=auth.uid() and active
$$;

/* Readable role names for notifications (in-app bell and the daily email).
   Never show the raw role key such as "staff": that key is the Partnership
   Office Director / Authorized Staff role. Kept in sync with the `roles` map
   in public/app.js. */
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

/* Rename a partner and all of its MOAs atomically. This keeps department links
   and every other MOA column intact, and checks the role in the database. */
create or replace function public.rename_partner(p_old_name text,p_new_name text)
returns void
language plpgsql security definer set search_path='' as $fn$
declare
  v_old text := btrim(coalesce(p_old_name,''));
  v_new text := btrim(coalesce(p_new_name,''));
  v_role text;
  v_prev text := current_setting('pu.skip_moa_edit_notify',true);
  v_had_partner boolean;
begin
  select role into v_role
    from public.profiles
   where id=auth.uid() and active;
  if coalesce(v_role,'') not in ('staff','super_admin') then
    raise exception 'Forbidden';
  end if;
  if v_old='' or v_new='' then
    raise exception 'Enter the partner name.';
  end if;
  if length(v_new)>160 then
    raise exception 'Partner name is too long.';
  end if;
  if v_new !~ $re$^[A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&()/#+-]*$$re$ then
    raise exception 'Partner name contains unsupported characters.';
  end if;
  if not exists(select 1 from public.partners where name=v_old)
     and not exists(select 1 from public.moas where name=v_old) then
    raise exception 'Partner not found.';
  end if;
  if exists(
    select 1 from public.partners
     where lower(btrim(name))=lower(v_new) and name<>v_old
  ) then
    raise exception 'That partner name already exists.';
  end if;
  if v_old<>v_new then
    v_had_partner := exists(select 1 from public.partners where name=v_old);
    if v_had_partner then
      update public.partners set name=v_new where name=v_old;
    else
      insert into public.partners(name) values(v_new)
      on conflict (name) do nothing;
    end if;
    /* Suppress per-MOA edit notifications for the cascaded partner rename; a
       single partner_edited notification is emitted instead. */
    perform set_config('pu.skip_moa_edit_notify','1',true);
    update public.moas set name=v_new where name=v_old;
    perform set_config('pu.skip_moa_edit_notify',coalesce(v_prev,''),true);
    if not v_had_partner then
      insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
      select p.id,'partner_edited','Partner edited: '||v_new,
             'Renamed from '||v_old||' to '||v_new||'.',null,null
      from public.profiles p
      where p.active and (
        p.role='super_admin'
        or (p.role='dean' and exists(
          select 1 from public.moas m
          where m.name=v_new and not m.archived and m.dept=p.dept
        ))
      );
    end if;
  end if;
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),'Rename','partner',v_old||' -> '||v_new);
end $fn$;

create or replace function public.moa_before() returns trigger
language plpgsql set search_path='' as $$
begin
  new.name:=trim(both ' ' from new.name);
  new.title:=trim(both ' ' from new.title);
  if new.title is null or length(new.title)=0 then
    raise exception 'MOA title is required';
  end if;
  if new.signed>(now() at time zone 'Asia/Manila')::date then
    raise exception 'Signing date cannot be in the future';
  end if;
  /* New MOAs, and MOAs moved by a user into another department, must use an
     active department. Department renames cascade through the foreign key; the
     old name no longer exists at that point, so they are not blocked here. */
  if TG_OP='INSERT' or (new.dept is distinct from old.dept and exists(
        select 1 from public.departments d where d.name=old.dept)) then
    if not exists(select 1 from public.departments d where d.name=new.dept and d.active) then
      raise exception 'That department is deactivated or does not exist.';
    end if;
  end if;
  -- The expiration date is optional, but it can never precede the signing date.
  if new.expiry is not null and new.expiry<new.signed then
    raise exception 'Expiration date cannot be earlier than the date signed';
  end if;
  if new.marked_inactive then
    if new.inactive_reason is null or length(trim(new.inactive_reason))=0 then
      raise exception 'A reason is required when marking an MOA inactive';
    end if;
    if new.inactive_date is null then
      raise exception 'A date is required when marking an MOA inactive';
    end if;
  else
    new.inactive_reason:=null;
    new.inactive_date:=null;
  end if;
  if TG_OP='UPDATE' then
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

/* A direct partner rename must not orphan the MOAs that store the old name.
   The rename_partner() RPC relies on this too. Emits one partner_edited alert
   to Super Admins and the Deans of departments holding that partner's active
   (non-archived) MOAs, while suppressing redundant per-MOA edit alerts. */
create or replace function public.partner_after_rename()
returns trigger
language plpgsql security definer set search_path='' as $$
declare
  v_prev text := current_setting('pu.skip_moa_edit_notify',true);
begin
  if old.name is distinct from new.name then
    perform set_config('pu.skip_moa_edit_notify','1',true);
    update public.moas set name=new.name where name=old.name;
    perform set_config('pu.skip_moa_edit_notify',coalesce(v_prev,''),true);
    insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
    select p.id,'partner_edited','Partner edited: '||new.name,
           'Renamed from '||old.name||' to '||new.name||'.',null,null
    from public.profiles p
    where p.active and (
      p.role='super_admin'
      or (p.role='dean' and exists(
        select 1 from public.moas m
        where m.name=new.name and not m.archived and m.dept=p.dept
      ))
    );
  end if;
  return new;
end $$;

create or replace function public.audit_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  act text;
  det text := 'Configuration changed';
  kind_name text := TG_TABLE_NAME;
  actor uuid := auth.uid();
  n jsonb := to_jsonb(new);
  o jsonb := case when TG_OP='UPDATE' then to_jsonb(old) else '{}'::jsonb end;
begin
  act := case when TG_OP='INSERT' then 'Insert' else 'Update' end;
  if TG_TABLE_NAME='moas' then
    kind_name := 'moa';
    /* Server-side writes have no auth.uid(); the API stores the signed-in user in
       updated_by. The browser's own writes always use auth.uid(). */
    actor := coalesce(actor, nullif(n->>'updated_by','')::uuid);
    det := n->>'id';
    if TG_OP='UPDATE' then
      if coalesce((o->>'archived')::boolean,false) and not coalesce((n->>'archived')::boolean,false) then
        act := 'Restore';
      elsif coalesce((n->>'archived')::boolean,false) and not coalesce((o->>'archived')::boolean,false) then
        act := 'Archive';
      elsif coalesce((n->>'marked_inactive')::boolean,false) is distinct from coalesce((o->>'marked_inactive')::boolean,false) then
        act := case when coalesce((n->>'marked_inactive')::boolean,false) then 'Marked inactive' else 'Marked active' end;
      end if;
    end if;
  elsif TG_TABLE_NAME='departments' then
    det := n->>'name';
    if TG_OP='UPDATE' and (o->>'name') is distinct from (n->>'name') then
      act := 'Rename';
      det := (o->>'name')||' -> '||(n->>'name');
    elsif TG_OP='UPDATE' and (o->>'active') is distinct from (n->>'active') then
      act := case when coalesce((n->>'active')::boolean,false) then 'Reactivated' else 'Deactivated' end;
    end if;
  end if;
  insert into public.audit_logs(actor,action,kind,detail) values(actor,act,kind_name,det);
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

-- ============================================================================
-- Notifications ---------------------------------------------------------------
-- Every helper is SECURITY DEFINER and only the service role / triggers may
-- call the fan-out functions; the browser can only sync and mark its own rows.
-- ============================================================================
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

create or replace function public.notify_partner_deans(
  p_partner text, p_dept1 text, p_dept2 text,
  p_kind text, p_title text, p_detail text,
  p_moa_id bigint default null, p_dedupe text default null
) returns void
language plpgsql security definer set search_path='' as $$
begin
  insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
  select p.id,p_kind,p_title,p_detail,p_moa_id,p_dedupe
  from public.profiles p
  where p.active and p.role='dean' and p.dept is not null and (
    p.dept=p_dept1 or p.dept=p_dept2
    or exists(
      select 1 from public.moas m
      where m.name=p_partner and not m.archived and m.dept=p.dept
    )
  )
  on conflict (recipient,dedupe_key) do nothing;
end $$;

-- Expiration alerts for one account (Bell and email). Called by the signed-in
-- client and by the daily email job. dedupe includes the expiration date so a
-- renewed MOA can alert again.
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

-- Called by the sign-in page after a failed password attempt. Three failures
-- within 15 minutes notify Admin and Super Admin once per hour.
create or replace function public.log_failed_login(p_email text) returns void
language plpgsql security definer set search_path='' as $$
declare
  e text := lower(trim(coalesce(p_email,'')));
  attempts int;
begin
  if e='' or length(e)>320 then return; end if;
  insert into public.login_attempts(email) values(e);
  delete from public.login_attempts where created_at<now()-interval '1 day';
  select count(*) into attempts from public.login_attempts
   where email=e and created_at>now()-interval '15 minutes';
  if attempts>=3 then
    perform public.notify_role(array['admin'],'failed_logins',
      'Repeated failed logins',e||' has '||attempts||
      ' failed sign-in attempts in the last 15 minutes.',null,
      'failed_login:'||e||':'||to_char(now() at time zone 'Asia/Manila','YYYYMMDDHH24'));
  end if;
end $$;

create or replace function public.profile_notify() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  v_roles text[];
  v_old_email text;
  v_new_email text;
begin
  if TG_OP='INSERT' then
    /* Ordinary Admins cannot view or manage Super Admin accounts. */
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

create or replace function public.moa_notify() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  today date := (now() at time zone 'Asia/Manila')::date;
  new_active boolean;
  old_active boolean;
  other_active_new boolean;
  other_live_new boolean;
  old_partner_still_active boolean;
  skip_edit boolean := coalesce(current_setting('pu.skip_moa_edit_notify',true),'')='1';
  dept_cascaded boolean;
  changes text[];
begin
  new_active := not new.archived and not new.marked_inactive
                and (new.expiry is null or new.expiry>=today);
  other_active_new := exists(
    select 1 from public.moas m
    where m.name=new.name and m.id<>new.id and not m.archived and not m.marked_inactive
      and (m.expiry is null or m.expiry>=today)
  );
  other_live_new := exists(
    select 1 from public.moas m
    where m.name=new.name and m.id<>new.id and not m.archived
  );

  if TG_OP='INSERT' then
    if not new.archived then
      insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
      select p.id,'moa_added','New MOA for '||new.dept,
             new.title||' — '||new.name,new.id,'moa_added:'||new.id
      from public.profiles p
      where p.active and (p.role='super_admin' or (p.role='dean' and p.dept=new.dept))
      on conflict (recipient,dedupe_key) do nothing;
    end if;
    if new_active and other_live_new and not other_active_new then
      perform public.notify_role(array['staff'],'partner_reactivated',
        'Partner active again: '||new.name,
        'A new MOA ('||new.title||') made the partner Active again.',
        new.id,'partner_reactivated:'||new.id);
      perform public.notify_partner_deans(new.name,new.dept,null,'partner_reactivated',
        'Partner active again: '||new.name,
        'A new MOA ('||new.title||') made the partner Active again.',
        new.id,'partner_reactivated:'||new.id);
    end if;
    return new;
  end if;

  if TG_OP='UPDATE' then
    old_active := not old.archived and not old.marked_inactive
                  and (old.expiry is null or old.expiry>=today);

    if new.archived and not old.archived then
      perform public.notify_role(array[]::text[],'moa_archived',
        'MOA archived: '||new.title,new.name||' ('||new.dept||')',
        new.id,null);
    elsif not new.archived and old.archived then
      perform public.notify_role(array[]::text[],'moa_restored',
        'MOA restored: '||new.title,new.name||' ('||new.dept||')',
        new.id,null);
    end if;

    if new.marked_inactive and not old.marked_inactive then
      perform public.notify_role(array[]::text[],'moa_inactive',
        'MOA marked Inactive: '||new.title,
        'Reason: '||coalesce(new.inactive_reason,'—')||
        ' · Date: '||coalesce(new.inactive_date::text,'—'),
        new.id,null);
    end if;

    /* Department renames cascade via ON UPDATE CASCADE; at that point old.dept
       no longer exists, so skip per-MOA edit alerts (dept_notify covers it). */
    dept_cascaded := old.dept is distinct from new.dept
      and not exists(select 1 from public.departments d where d.name=old.dept);

    if not skip_edit and not dept_cascaded and not old.archived and not new.archived then
      changes := array[]::text[];
      if old.title is distinct from new.title then changes := array_append(changes,'title'); end if;
      if old.name is distinct from new.name then changes := array_append(changes,'partner'); end if;
      if old.dept is distinct from new.dept then changes := array_append(changes,'department'); end if;
      if old.category is distinct from new.category then changes := array_append(changes,'category'); end if;
      if old.signed is distinct from new.signed then changes := array_append(changes,'date signed'); end if;
      if old.expiry is distinct from new.expiry then changes := array_append(changes,'expiration date'); end if;
      if old.file_path is distinct from new.file_path or old.file_name is distinct from new.file_name then
        changes := array_append(changes,'signed copy');
      end if;
      if array_length(changes,1) is not null then
        insert into public.notifications(recipient,kind,title,detail,moa_id,dedupe_key)
        select p.id,'moa_edited','MOA edited: '||new.title,
               new.name||' ('||new.dept||') · updated '||array_to_string(changes,', ')||'.',
               new.id,null
        from public.profiles p
        where p.active and (
          p.role='super_admin'
          or (p.role='dean' and p.dept in (new.dept,old.dept))
        );
      end if;
    end if;

    /* Notify affected Deans when a partner switches between Active and Inactive.
       Skip during a cascaded partner rename (same partner, just renamed). */
    if not skip_edit then
      if old.name is not distinct from new.name then
        if old_active and not new_active and not other_active_new then
          perform public.notify_partner_deans(new.name,new.dept,old.dept,'partner_inactive',
            'Partner became Inactive: '||new.name,
            case
              when new.marked_inactive and not old.marked_inactive
                then new.title||' was marked Inactive. No other Active agreement remains.'
              when new.archived and not old.archived
                then new.title||' was archived. No other Active agreement remains.'
              else new.title||' expired on '||new.expiry||'. No other Active agreement remains.'
            end,
            new.id,null);
        elsif not old_active and new_active and not other_active_new then
          perform public.notify_partner_deans(new.name,new.dept,old.dept,'partner_reactivated',
            'Partner active again: '||new.name,
            case
              when old.marked_inactive and not new.marked_inactive
                then new.title||' was set back to Active.'
              when old.archived and not new.archived
                then new.title||' was restored.'
              else new.title||' was updated and is now Active.'
            end,
            new.id,null);
        end if;
      else
        if old_active then
          old_partner_still_active := exists(
            select 1 from public.moas m
            where m.name=old.name and m.id<>new.id and not m.archived and not m.marked_inactive
              and (m.expiry is null or m.expiry>=today)
          );
          if not old_partner_still_active then
            perform public.notify_partner_deans(old.name,old.dept,null,'partner_inactive',
              'Partner became Inactive: '||old.name,
              new.title||' was reassigned to '||new.name||'. No other Active agreement remains.',
              new.id,null);
          end if;
        end if;
        if new_active and other_live_new and not other_active_new then
          perform public.notify_partner_deans(new.name,new.dept,null,'partner_reactivated',
            'Partner active again: '||new.name,
            new.title||' was reassigned to '||new.name||' and is Active.',
            new.id,null);
        end if;
      end if;
    end if;
    return new;
  end if;
  return new;
end $$;

create or replace function public.settings_notify() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if TG_OP='UPDATE' and old.days is distinct from new.days then
    perform public.notify_role(array[]::text[],'setting_changed',
      'System setting changed',
      'Expiration warning period changed from '||old.days||' to '||new.days||' days.',
      null,null);
  end if;
  return new;
end $$;

create or replace function public.dept_notify() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if TG_OP='INSERT' then
    perform public.notify_role(array[]::text[],'setting_changed',
      'System setting changed: department added',
      'Added department '||new.name||'.',null,null);
  elsif TG_OP='UPDATE' then
    if old.name is distinct from new.name then
      perform public.notify_role(array[]::text[],'setting_changed',
        'System setting changed: department renamed',
        'Renamed department '||old.name||' to '||new.name||'.',null,null);
    elsif old.active is distinct from new.active then
      perform public.notify_role(array[]::text[],'setting_changed',
        'System setting changed: department '||case when new.active then 'reactivated' else 'deactivated' end,
        new.name||' was '||case when new.active then 'reactivated' else 'deactivated' end||'.',
        null,null);
    end if;
  end if;
  return new;
end $$;

-- 3. Row level security ------------------------------------------------------
alter table public.profiles    enable row level security;
alter table public.departments enable row level security;
alter table public.settings    enable row level security;
alter table public.moas        enable row level security;
alter table public.audit_logs  enable row level security;
alter table public.partners    enable row level security;
alter table public.notifications enable row level security;
alter table public.login_attempts enable row level security;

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

drop policy if exists partner_edit on public.partners;
create policy partner_edit on public.partners for update to authenticated
  using (public.my_role() in ('staff','super_admin'))
  with check (public.my_role() in ('staff','super_admin'));

drop policy if exists dept_read on public.departments;
create policy dept_read on public.departments for select to authenticated
  using (public.my_role() in ('dean','staff','super_admin','admin'));

drop policy if exists dept_add on public.departments;
create policy dept_add on public.departments for insert to authenticated
  with check (public.my_role()='super_admin');

drop policy if exists dept_update on public.departments;
create policy dept_update on public.departments for update to authenticated
  using (public.my_role()='super_admin') with check (public.my_role()='super_admin');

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
  with check (public.my_role() in ('staff','super_admin') and not archived
              and history='[]' and length(trim(title))>0);

drop policy if exists moa_edit on public.moas;
create policy moa_edit on public.moas for update to authenticated
  using (public.my_role() in ('staff','super_admin') and not archived)
  with check (public.my_role() in ('staff','super_admin'));

drop policy if exists log_read on public.audit_logs;
create policy log_read on public.audit_logs for select to authenticated
  using (public.my_role()='super_admin' or (public.my_role()='admin' and kind='account'));

-- Notifications are readable and markable only by their recipient. Inserts are
-- done by SECURITY DEFINER triggers/functions and the server-side API.
drop policy if exists notif_read on public.notifications;
create policy notif_read on public.notifications for select to authenticated
  using (recipient=auth.uid());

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

drop trigger if exists partner_rename_moas on public.partners;
create trigger partner_rename_moas after update of name on public.partners
  for each row execute function public.partner_after_rename();

drop trigger if exists settings_audit on public.settings;
create trigger settings_audit after update on public.settings
  for each row execute function public.audit_change();

drop trigger if exists dept_audit on public.departments;
create trigger dept_audit after insert or update on public.departments
  for each row execute function public.audit_change();

-- Notification fan-out for MOA, account, and settings events.
drop trigger if exists moa_notify on public.moas;
create trigger moa_notify after insert or update on public.moas
  for each row execute function public.moa_notify();

drop trigger if exists profile_notify on public.profiles;
create trigger profile_notify after insert or update on public.profiles
  for each row execute function public.profile_notify();

drop trigger if exists settings_notify on public.settings;
create trigger settings_notify after update on public.settings
  for each row execute function public.settings_notify();

drop trigger if exists dept_notify on public.departments;
create trigger dept_notify after insert or update on public.departments
  for each row execute function public.dept_notify();

-- 5. Storage (private bucket for signed MOA PDFs) -----------------------------
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('moa-documents','moa-documents',false,10485760,array['application/pdf'])
on conflict (id) do update
  set public=false,
      file_size_limit=10485760,
      allowed_mime_types=array['application/pdf'];

drop policy if exists file_read on storage.objects;
create policy file_read on storage.objects for select to authenticated
  using (bucket_id='moa-documents' and public.my_role() in ('dean','staff','super_admin'));

drop policy if exists file_add on storage.objects;
create policy file_add on storage.objects for insert to authenticated
  with check (bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'));

drop policy if exists file_replace on storage.objects;
create policy file_replace on storage.objects for update to authenticated
  using (bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'))
  with check (bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'));

drop policy if exists file_remove on storage.objects;
create policy file_remove on storage.objects for delete to authenticated
  using (bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'));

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
revoke all on public.notifications, public.login_attempts from anon, authenticated;

grant usage on schema public to authenticated;
grant select on public.profiles, public.departments, public.settings,
                public.moas, public.audit_logs, public.partners,
                public.notifications to authenticated;
grant select on public.moa_status to authenticated;
grant insert, update on public.moas to authenticated;
grant insert, update on public.departments to authenticated;
grant insert, update on public.partners to authenticated;
grant update on public.settings to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- The service role (Vercel API functions, `api/*.js`) is the ONLY writer for
-- profiles and audit_logs: the browser is granted SELECT only, and the
-- account/MOA endpoints authenticate with SUPABASE_SECRET_KEY.
--
-- These grants are mandatory, not cosmetic. RLS does not apply to service_role,
-- but ordinary SQL privileges still do: without them every service-role write
-- fails with `42501 permission denied for table ...`, which is what broke
-- "Create account" (it inserts into profiles and audit_logs, and updates
-- profiles on edit/password reset). Grants are additive, so this also repairs a
-- project that ran an older schema and never had them.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.profiles to service_role;
grant select, insert on public.audit_logs to service_role;
grant select, insert, update, delete on public.moas to service_role;
grant select, insert, update, delete on public.partners to service_role;
grant select, insert, update, delete on public.departments to service_role;
grant select, insert, update, delete on public.settings to service_role;
grant select, insert, update, delete on public.notifications to service_role;
grant select, insert, update, delete on public.login_attempts to service_role;
grant usage, select on all sequences in schema public to service_role;

revoke all on function public.my_role() from public, anon;
revoke all on function public.log_report() from public, anon;
revoke all on function public.log_login() from public, anon;
grant execute on function public.my_role() to authenticated;
grant execute on function public.log_report() to authenticated;
grant execute on function public.log_login() to authenticated;

revoke all on function public.role_label(text) from public, anon;
grant execute on function public.role_label(text) to authenticated, service_role;

revoke all on function public.rename_partner(text,text) from public, anon, service_role;
grant execute on function public.rename_partner(text,text) to authenticated;

/* Rename a department. Its MOAs and the deans' profiles follow through the
   ON UPDATE CASCADE foreign keys. Only the Super Admin may do this. */
create or replace function public.rename_department(p_old_name text,p_new_name text)
returns void
language plpgsql security definer set search_path='' as $fn$
declare
  v_old text := btrim(coalesce(p_old_name,''));
  v_new text := btrim(coalesce(p_new_name,''));
  v_role text;
begin
  select role into v_role from public.profiles where id=auth.uid() and active;
  if coalesce(v_role,'') <> 'super_admin' then raise exception 'Forbidden'; end if;
  if v_new='' then raise exception 'Enter the department name.'; end if;
  if length(v_new)>80 then raise exception 'Department name is too long.'; end if;
  if v_new !~ '^[A-Za-z0-9][A-Za-z0-9 .,''&()/-]*$' then
    raise exception 'Department name contains unsupported characters.';
  end if;
  if not exists(select 1 from public.departments where name=v_old) then
    raise exception 'Department not found.';
  end if;
  if v_old=v_new then return; end if;
  if exists(select 1 from public.departments where lower(name)=lower(v_new)) then
    raise exception 'That department already exists.';
  end if;
  declare
    v_prev text := current_setting('pu.skip_moa_edit_notify',true);
  begin
    perform set_config('pu.skip_moa_edit_notify','1',true);
    update public.departments set name=v_new where name=v_old;
    perform set_config('pu.skip_moa_edit_notify',coalesce(v_prev,''),true);
  end;
end $fn$;

revoke all on function public.rename_department(text,text) from public, anon, service_role;
grant execute on function public.rename_department(text,text) to authenticated;

revoke all on function public.notify_user(uuid,text,text,text,bigint,text) from public, anon, authenticated;
revoke all on function public.notify_role(text[],text,text,text,bigint,text) from public, anon, authenticated;
revoke all on function public.notify_partner_deans(text,text,text,text,text,text,bigint,text) from public, anon, authenticated;
revoke all on function public.sync_expiration_for(uuid) from public, anon, authenticated;
revoke all on function public.sync_all_expiration_notifications() from public, anon, authenticated;
grant execute on function public.sync_all_expiration_notifications() to service_role;
grant execute on function public.sync_notifications() to service_role;
grant execute on function public.mark_notifications_read(bigint[]) to service_role;

revoke all on function public.sync_notifications() from public, anon;
revoke all on function public.mark_notifications_read(bigint[]) from public, anon;
grant execute on function public.sync_notifications() to authenticated;
grant execute on function public.mark_notifications_read(bigint[]) to authenticated;

revoke all on function public.log_failed_login(text) from public;
grant execute on function public.log_failed_login(text) to anon, authenticated;

-- Audit records are append-only: no role may update, delete or truncate them,
-- and the trigger also blocks the service role and any future grant.
create or replace function public.audit_immutable() returns trigger
language plpgsql set search_path='' as $$
begin
  raise exception 'The audit log is append-only and cannot be changed or deleted.';
end $$;
drop trigger if exists audit_logs_immutable on public.audit_logs;
create trigger audit_logs_immutable before update or delete on public.audit_logs
  for each row execute function public.audit_immutable();
drop trigger if exists audit_logs_no_truncate on public.audit_logs;
create trigger audit_logs_no_truncate before truncate on public.audit_logs
  for each statement execute function public.audit_immutable();
revoke update, delete, truncate on public.audit_logs from anon, authenticated, service_role;

-- Tables created later in this schema inherit read access for signed-in users.
alter default privileges in schema public grant select on tables to authenticated;
alter default privileges in schema public grant usage, select on sequences to authenticated;

notify pgrst, 'reload schema';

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
  and c.relname in ('profiles','departments','settings','moas','partners','audit_logs','notifications','login_attempts','moa_status')
order by 1;
