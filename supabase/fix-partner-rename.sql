-- Targeted repair for the missing partner rename RPC. Run in Supabase SQL Editor.
-- This does not modify existing partner or MOA data.

create or replace function public.rename_partner(p_old_name text,p_new_name text)
returns void
language plpgsql security definer set search_path='' as $fn$
declare
  v_old text := btrim(coalesce(p_old_name,''));
  v_new text := btrim(coalesce(p_new_name,''));
  v_role text;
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
    if exists(select 1 from public.partners where name=v_old) then
      update public.partners set name=v_new where name=v_old;
    else
      insert into public.partners(name) values(v_new)
      on conflict (name) do nothing;
    end if;
    update public.moas set name=v_new where name=v_old;
  end if;
  insert into public.audit_logs(actor,action,kind,detail)
  values(auth.uid(),'Rename','partner',v_old||' -> '||v_new);
end $fn$;

revoke all on function public.rename_partner(text,text) from public, anon, service_role;
grant execute on function public.rename_partner(text,text) to authenticated;
notify pgrst, 'reload schema';

select to_regprocedure('public.rename_partner(text,text)') is not null as installed,
       has_function_privilege('authenticated','public.rename_partner(text,text)','EXECUTE') as allowed;
