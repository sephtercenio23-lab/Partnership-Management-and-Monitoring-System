-- Optional fictional data, run once after schema.sql. Never use as actual university data.
insert into public.moas(name,dept,category,signed,expiry)
select 'Demo Partner '||lpad(i::text,3,'0'),(array['RPSEA','ECOAST','SBE','SOC','PBS','PUMMA','School of Nursing','Pharmacy','PGS'])[1+(i-1)%9],case when i%4=0 then 'International' else 'Local' end,current_date-730,current_date+case when i%5=0 then -i else i end from generate_series(1,150) i;
