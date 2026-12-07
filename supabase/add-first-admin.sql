-- ============================================================================
-- FIX: "This account has no profile" / PGRST116
--      "Cannot coerce the result to a single JSON object"
--
-- Meaning: your email/password login works (the user exists in
-- Authentication → Users), but there is no matching row in public.profiles,
-- so the portal cannot tell which role you have. The deployed site shows this
-- as a friendly setup page with a "Copy SQL" button.
--
-- Run this in Supabase → SQL Editor. Do NOT paste it into a terminal.
-- ============================================================================

-- STEP 1 - Look at your auth users and copy the exact email address.
select id, email, email_confirmed_at, last_sign_in_at
from auth.users
order by created_at;

-- ============================================================================
-- STEP 2 - Create (or repair) the Super Admin profile for that email.
--          Replace the e-mail between the quotes, then press Run.
-- ============================================================================
do $$
declare u auth.users;
begin
  select * into u from auth.users where lower(email) = lower('YOUR-EMAIL@pu.edu.ph')  -- <<< REPLACE
  order by created_at limit 1;
  if u.id is null then
    raise exception 'No user with that email exists. Create it under Authentication > Users first.';
  end if;

  insert into public.profiles(id,name,email,role,active)
  values (u.id,'System Administrator',u.email,'super_admin',true)
  on conflict (id) do update
    set name = excluded.name,
        email = excluded.email,
        role = 'super_admin',
        active = true;

  raise notice 'Super Admin profile ready for % (uuid %)', u.email, u.id;
end $$;

-- ============================================================================
-- STEP 3 - Verify: one row per account, with role and active = true.
-- ============================================================================
select p.id, p.email, p.name, p.role, p.active,
       (au.id is not null) as has_login
from public.profiles p
left join auth.users au on au.id = p.id
order by p.email;

-- ============================================================================
-- SHORTCUT (optional) - single-administrator projects only.
-- Gives a Super Admin profile to every auth user that has none yet.
-- Commented out on purpose: uncomment, run, then adjust roles in the Accounts
-- page. Never use this after real staff accounts exist.
-- ============================================================================
-- insert into public.profiles(id,name,email,role)
-- select u.id,
--        initcap(replace(split_part(u.email,'@',1),'.',' ')),
--        u.email,
--        'super_admin'
-- from auth.users u
-- on conflict (id) do nothing;
