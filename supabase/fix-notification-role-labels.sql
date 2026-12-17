-- ============================================================================
-- FIX: account notifications showed the raw role key ("staff") instead of the
--      role name ("Partnership Office Director / Authorized Staff").
--
-- Symptom (bell / Notifications page and the daily notification email):
--   Account created: Juan Dela Cruz
--   juan@panpacificu.edu.ph · staff
-- or when a role changes:
--   Your role was changed
--   Your role is now staff.
--
-- Cause: the profiles trigger (public.profile_notify) copied new.role into
-- the notification text. The role key `staff` is the database name of the
-- Partnership Office Director / Authorized Staff role; the portal displays
-- it with the readable name (see the `roles` map in public/app.js).
--
-- This file:
--   1. adds public.role_label(text) with the same readable names as the UI,
--   2. rebuilds public.profile_notify() to use it for every account
--      notification (created / deactivated / role changed),
--   3. repairs the notifications already stored with the raw role key,
--   4. reloads the PostgREST schema cache.
--
-- How to run: Supabase dashboard -> SQL Editor -> paste this WHOLE file -> Run.
--   It is idempotent: safe to re-run, keeps all existing data.
--   (The SQL Editor only understands SQL - never paste npm/node commands.)
-- ============================================================================

-- 1. Readable role names -----------------------------------------------------
-- Keep in sync with the `roles` map in public/app.js.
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

-- 2. Account notifications use the readable role name ------------------------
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

-- Make sure the trigger is attached (it may be missing on an older project).
do $$
begin
  if to_regclass('public.profiles') is not null then
    execute 'drop trigger if exists profile_notify on public.profiles';
    execute 'create trigger profile_notify after insert or update on public.profiles '
         || 'for each row execute function public.profile_notify()';
  end if;
end $$;

-- 3. Repair notifications already stored with the raw role key --------------
-- Only the fixed suffixes written above are rewritten, so unrelated text in
-- other notifications is never touched.
do $$
declare
  r record;
begin
  if to_regclass('public.notifications') is null then return; end if;
  for r in
    select * from (values
      ('dean','Dean / Department Head'),
      ('staff','Partnership Office Director / Authorized Staff'),
      ('admin','Admin'),
      ('super_admin','Super Admin')
    ) as v(role_key,label)
  loop
    update public.notifications
       set detail=left(detail,length(detail)-length(' · '||r.role_key))||' · '||r.label
     where kind='account_created' and detail like '% · '||r.role_key and right(detail,length(' · '||r.role_key))=' · '||r.role_key;
    update public.notifications
       set detail=left(detail,length(detail)-length('is now '||r.role_key||'.'))||'is now '||r.label||'.'
     where kind='role_changed' and right(detail,length('is now '||r.role_key||'.'))='is now '||r.role_key||'.';
  end loop;
end $$;

-- 4. Privileges ---------------------------------------------------------------
revoke all on function public.role_label(text) from public, anon;
grant execute on function public.role_label(text) to authenticated, service_role;

-- 5. Reload the PostgREST schema cache ---------------------------------------
notify pgrst, 'reload schema';

-- 6. Verification -------------------------------------------------------------
-- Every row must show true / the readable role name.
select 'role_label(staff)' as check,
       public.role_label('staff')='Partnership Office Director / Authorized Staff' as ok
union all
select 'role_label(dean)', public.role_label('dean')='Dean / Department Head'
union all
select 'role_label(admin)', public.role_label('admin')='Admin'
union all
select 'role_label(super_admin)', public.role_label('super_admin')='Super Admin'
union all
select 'profile_notify trigger',
       exists(select 1 from pg_trigger
               where tgrelid='public.profiles'::regclass
                 and tgname='profile_notify' and not tgisinternal)
union all
select 'profile_notify uses role_label()',
       pg_get_functiondef('public.profile_notify()'::regprocedure) like '%role_label%';
