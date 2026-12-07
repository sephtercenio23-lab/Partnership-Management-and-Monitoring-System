-- Run once in a new Supabase project. No public registration.
create table public.profiles(id uuid primary key references auth.users(id), name text not null, email text not null, role text not null check(role in ('dean','staff','admin','super_admin')), active boolean not null default true);
create table public.departments(name text primary key);
insert into public.departments values ('RPSEA'),('ECOAST'),('SBE'),('SOC'),('PBS'),('PUMMA'),('School of Nursing'),('Pharmacy'),('PGS');
create table public.settings(id int primary key check(id=1), days int not null check(days between 1 and 365));
insert into public.settings values(1,30);
create table public.moas(id bigint generated always as identity primary key, name text not null check(length(trim(name))>0), dept text not null references public.departments(name), category text not null check(category in ('Local','International')), signed date not null, expiry date not null check(expiry>=signed), archived boolean not null default false, file_path text, history jsonb not null default '[]');
create index on public.moas(dept); create index on public.moas(expiry); create index on public.moas(category); create index on public.moas(name);
create table public.audit_logs(id bigint generated always as identity primary key, actor uuid references auth.users(id), action text not null, kind text not null, detail text, created_at timestamptz default now());
create function public.my_role() returns text language sql stable security definer set search_path='' as $$ select role from public.profiles where id=auth.uid() and active $$;
revoke all on function public.my_role() from public; grant execute on function public.my_role() to authenticated;
alter table public.profiles enable row level security; alter table public.departments enable row level security; alter table public.settings enable row level security; alter table public.moas enable row level security; alter table public.audit_logs enable row level security;
create policy profile_read on public.profiles for select to authenticated using (id=auth.uid() or public.my_role()='super_admin' or (public.my_role()='admin' and role<>'super_admin'));
create policy dept_read on public.departments for select to authenticated using(public.my_role() in ('dean','staff','super_admin'));
create policy dept_add on public.departments for insert to authenticated with check(public.my_role()='super_admin');
create policy settings_read on public.settings for select to authenticated using(public.my_role() in ('dean','staff','super_admin'));
create policy settings_write on public.settings for update to authenticated using(public.my_role()='super_admin') with check(public.my_role()='super_admin');
create policy moa_read on public.moas for select to authenticated using(public.my_role() in ('dean','staff','super_admin'));
create policy moa_add on public.moas for insert to authenticated with check(public.my_role() in ('staff','super_admin') and not archived and history='[]');
create policy moa_edit on public.moas for update to authenticated using(public.my_role() in ('staff','super_admin') and not archived) with check(public.my_role() in ('staff','super_admin'));
create policy log_read on public.audit_logs for select to authenticated using(public.my_role()='super_admin' or (public.my_role()='admin' and kind='account'));
revoke insert,update,delete on public.profiles,public.audit_logs from anon,authenticated;
revoke delete on public.moas,public.departments,public.settings from anon,authenticated;
create function public.moa_before() returns trigger language plpgsql set search_path='' as $$ begin if new.signed>(now() at time zone 'Asia/Manila')::date then raise exception 'Signing date cannot be in the future'; end if; if TG_OP='UPDATE' then new.history:=old.history; if old.signed<>new.signed or old.expiry<>new.expiry then new.history:=old.history||jsonb_build_array(jsonb_build_object('signed',old.signed,'expiry',old.expiry,'changed_at',now())); end if; end if; return new; end $$;
create trigger moa_before before insert or update on public.moas for each row execute function public.moa_before();
create function public.audit_change() returns trigger language plpgsql security definer set search_path='' as $$ begin insert into public.audit_logs(actor,action,kind,detail) values(auth.uid(),TG_OP,TG_TABLE_NAME,case when TG_TABLE_NAME='moas' then to_jsonb(new)->>'id' else 'Configuration changed' end); return new; end $$;
create trigger moa_audit after insert or update on public.moas for each row execute function public.audit_change();
create trigger settings_audit after update on public.settings for each row execute function public.audit_change();
create trigger dept_audit after insert on public.departments for each row execute function public.audit_change();
create function public.log_report() returns void language plpgsql security definer set search_path='' as $$ begin if coalesce(public.my_role(),'') not in ('dean','staff','super_admin') then raise exception 'Forbidden'; end if; insert into public.audit_logs(actor,action,kind,detail) values(auth.uid(),'Generated report','report','Partnership report'); end $$;
revoke all on function public.log_report() from public; grant execute on function public.log_report() to authenticated;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values('moa-documents','moa-documents',false,10485760,array['application/pdf']);
create policy file_read on storage.objects for select to authenticated using(bucket_id='moa-documents' and public.my_role() in ('dean','staff','super_admin'));
create policy file_add on storage.objects for insert to authenticated with check(bucket_id='moa-documents' and public.my_role() in ('staff','super_admin'));
-- Status and alerts are evaluated against the current Manila date on each read; no stale stored status.
create view public.moa_status with (security_invoker=true) as select m.*,case when expiry<(now() at time zone 'Asia/Manila')::date then 'Inactive' else 'Active' end as status, expiry between (now() at time zone 'Asia/Manila')::date and (now() at time zone 'Asia/Manila')::date+s.days as expiring from public.moas m cross join public.settings s;

-- RLS policies do not grant SQL privileges; these grants let the authenticated
-- browser client issue the queries that RLS then restricts by role.
grant usage on schema public to authenticated;
grant select on public.profiles, public.departments, public.settings, public.moas, public.audit_logs to authenticated;
grant select on public.moa_status to authenticated;
grant insert,update on public.moas to authenticated;
grant insert on public.departments to authenticated;
grant update on public.settings to authenticated;
grant usage on sequence public.moas_id_seq to authenticated;
