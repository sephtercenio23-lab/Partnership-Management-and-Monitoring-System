import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

/* Contract checks for account notification role labels.
   The bell / email must show the readable role name, never the raw role key
   such as "staff" (which is the Partnership Office Director / Authorized
   Staff role). The labels are defined once in public/app.js and mirrored in
   the database helper public.role_label(text). */
const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');
const [app,schema,repair,patch,readme,supabaseReadme]=await Promise.all([
  read('public/app.js'),
  read('supabase/schema.sql'),
  read('supabase/fix-notifications-404.sql'),
  read('supabase/fix-notification-role-labels.sql'),
  read('README.md'),
  read('supabase/README.md')
]);

/* 1. The UI labels every role, including the full staff role name. */
const rolesMatch=app.match(/const roles=\{([^}]+)\};/);
assert.ok(rolesMatch,'roles map missing in public/app.js');
const labels=Object.fromEntries([...rolesMatch[1].matchAll(/(\w+):'([^']+)'/g)].map(m=>[m[1],m[2]]));
assert.deepEqual(labels,{
  dean:'Dean / Department Head',
  staff:'Partnership Office Director / Authorized Staff',
  admin:'Admin',
  super_admin:'Super Admin'
});

/* 2. The database helper returns the exact same labels, and every SQL file
      that creates profile_notify() uses it instead of the raw role key. */
for(const [name,sql] of [['schema.sql',schema],['fix-notifications-404.sql',repair],['fix-notification-role-labels.sql',patch]]){
  assert.match(sql,/create or replace function public\.role_label\(p_role text\) returns text/,
    `${name} must define role_label()`);
  for(const [key,label] of Object.entries(labels)){
    assert.ok(sql.includes(`when '${key}' then '${label}'`),`${name} role_label() must map ${key} -> ${label}`);
  }
  assert.match(sql,/create or replace function public\.profile_notify\(\) returns trigger/,
    `${name} must define profile_notify()`);
  assert.match(sql,/public\.role_label\(new\.role\)/,`${name} profile_notify() must label the role`);
  assert.doesNotMatch(sql,/'your email'|new\.email\|\|' · '\|\|new\.role/,
    `${name} must not print the raw role key in account notifications`);
}

/* 3. The trigger that fires the notifications still exists in schema.sql. */
assert.match(schema,/create trigger profile_notify after insert or update on public\.profiles/);

/* 4. The one-off repair rewrites already-stored notifications. */
assert.match(patch,/kind='account_created'/);
assert.match(patch,/kind='role_changed'/);
assert.match(patch,/notify pgrst, 'reload schema'/);

/* 5. Docs point operators at the repair file. */
assert.match(readme,/fix-notification-role-labels\.sql/);
assert.match(supabaseReadme,/fix-notification-role-labels\.sql/);

console.log('Role label contract checks passed');
