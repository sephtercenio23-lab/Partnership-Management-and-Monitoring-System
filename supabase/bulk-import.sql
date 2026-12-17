-- Atomic MOA workbook import. Run after schema.sql.
create or replace function public.import_moas_atomic(p_actor uuid,p_rows jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r jsonb; inserted int:=0; partner_name text; today date:=(now() at time zone 'Asia/Manila')::date;
begin
 if jsonb_typeof(p_rows)<>'array' or jsonb_array_length(p_rows)>1000 then raise exception 'Invalid import payload'; end if;
 if not exists(select 1 from profiles where id=p_actor and active and role in ('staff','super_admin')) then raise exception 'Forbidden'; end if;
 for r in select value from jsonb_array_elements(p_rows) loop
  partner_name:=btrim(r->>'name');
  if nullif(btrim(r->>'title'),'') is null or nullif(partner_name,'') is null
    or not exists(select 1 from departments where name=r->>'dept' and active)
    or r->>'category' not in ('Local','International')
    or (r->>'signed')::date>today
    or (nullif(r->>'expiry','') is not null and (r->>'expiry')::date<=(r->>'signed')::date)
  then raise exception 'Invalid import row'; end if;
  if exists(select 1 from moas where lower(btrim(name))=lower(partner_name) and lower(btrim(title))=lower(btrim(r->>'title')) and signed=(r->>'signed')::date) then
    continue;
  end if;
  insert into partners(name) values(partner_name) on conflict do nothing;
  insert into moas(name,title,dept,category,signed,expiry,updated_by)
  values(partner_name,btrim(r->>'title'),r->>'dept',r->>'category',(r->>'signed')::date,nullif(r->>'expiry','')::date,p_actor);
  inserted:=inserted+1;
 end loop;
 insert into audit_logs(actor,action,kind,detail) values(p_actor,'bulk_import','moa',jsonb_build_object('imported',inserted,'submitted',jsonb_array_length(p_rows))::text);
 return jsonb_build_object('imported',inserted);
end $$;
revoke all on function public.import_moas_atomic(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.import_moas_atomic(uuid,jsonb) to service_role;
