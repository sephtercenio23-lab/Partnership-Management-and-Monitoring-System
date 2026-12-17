-- ============================================================================
-- Idempotent upgrade for Edit partner, signed MOA file names and PDF previews.
-- Run this whole file once in Supabase -> SQL Editor on the existing project.
-- It preserves all agreements, departments, profiles and storage objects.
-- ============================================================================

-- 1. Store the uploaded PDF's display name next to its private object path.
alter table public.moas add column if not exists file_name text;
update public.moas
   set file_name=regexp_replace(file_path,'^.*/','')
 where file_name is null and file_path is not null;
alter table public.moas drop constraint if exists moas_file_name_check;
alter table public.moas add constraint moas_file_name_check
  check(file_name is null or (length(btrim(file_name)) between 1 and 255 and lower(file_name) like '%.pdf'));

-- 2. Case-insensitive partner uniqueness. Keep existing data even if an old
--    project somehow contains duplicates; the RPC below still refuses to
--    rename onto a duplicate in that case.
do $$
begin
  if not exists(
    select 1 from public.partners
     group by lower(btrim(name))
    having count(*)>1
  ) then
    create unique index if not exists partners_name_ci_idx
      on public.partners(lower(btrim(name)));
  else
    raise notice 'Skipped partners_name_ci_idx: existing case-insensitive duplicates must be merged first.';
  end if;
end $$;

-- 3. Rename a partner and every MOA that references it in one transaction.
--    Department links and all other MOA columns are untouched. The function
--    re-checks the signed-in role server-side; hiding the Edit button is not
--    relied on for security.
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
    -- Update the directory first. The moas name-update trigger only inserts
    -- new.name into partners, so this order cannot create a duplicate row.
    v_had_partner := exists(select 1 from public.partners where name=v_old);
    if v_had_partner then
      update public.partners set name=v_new where name=v_old;
    else
      insert into public.partners(name) values(v_new)
      on conflict (name) do nothing;
    end if;
    perform set_config('pu.skip_moa_edit_notify','1',true);
    update public.moas set name=v_new where name=v_old;
    perform set_config('pu.skip_moa_edit_notify',coalesce(v_prev,''),true);
    if not v_had_partner and to_regclass('public.notifications') is not null then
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

-- Keep MOA partner references intact even if an authorized client uses a direct
-- REST update instead of the RPC above. The RPC's own MOA update is then a
-- harmless no-op because this trigger has already renamed the rows.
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
    if to_regclass('public.notifications') is not null then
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
  end if;
  return new;
end $$;
drop trigger if exists partner_rename_moas on public.partners;
create trigger partner_rename_moas after update of name on public.partners
  for each row execute function public.partner_after_rename();

-- 4. Direct REST writes are also restricted by RLS and table privileges.
drop policy if exists partner_edit on public.partners;
create policy partner_edit on public.partners for update to authenticated
  using (public.my_role() in ('staff','super_admin'))
  with check (public.my_role() in ('staff','super_admin'));
grant update on public.partners to authenticated;

revoke all on function public.rename_partner(text,text) from public, anon, service_role;
grant execute on function public.rename_partner(text,text) to authenticated;

-- 5. Private PDF bucket: enforce PDF MIME and 10 MB at the storage layer and
--    allow authorized staff to replace/remove an old signed copy.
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

-- 6. Rebuild the status view so the new file_name column is exposed. The status
--    calculation itself remains based on the current Asia/Manila date.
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
revoke all on public.moa_status from anon, authenticated;
grant select on public.moa_status to authenticated;

notify pgrst, 'reload schema';

-- 7. Verification: each exists / allowed value should be true.
select 'moas.file_name column' as object,
       exists(select 1 from information_schema.columns
               where table_schema='public' and table_name='moas'
                 and column_name='file_name') as exists,
       true as allowed
union all
select 'rename_partner(text,text)',
       to_regprocedure('public.rename_partner(text,text)') is not null,
       has_function_privilege('authenticated','public.rename_partner(text,text)','EXECUTE')
union all
select 'partner_rename_moas trigger',
       exists(select 1 from pg_trigger
               where tgrelid='public.partners'::regclass
                 and tgname='partner_rename_moas' and not tgisinternal),
       true
union all
select 'partner_edit policy',
       exists(select 1 from pg_policies
               where schemaname='public' and tablename='partners' and policyname='partner_edit'),
       has_table_privilege('authenticated','public.partners','UPDATE')
union all
select 'moa_status.file_name column',
       exists(select 1 from information_schema.columns
               where table_schema='public' and table_name='moa_status'
                 and column_name='file_name'),
       has_table_privilege('authenticated','public.moa_status','SELECT')
union all
select 'moa-documents storage policies',
       (select count(*) from pg_policies
         where schemaname='storage' and tablename='objects'
           and policyname in ('file_read','file_add','file_replace','file_remove'))=4,
       true;
