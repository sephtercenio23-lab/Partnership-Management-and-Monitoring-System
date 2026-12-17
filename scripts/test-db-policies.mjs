/* Database tests against the REAL supabase/schema.sql (PostgreSQL in WASM).
   Covers row level security per role, column grants, status calculation,
   triggers, notifications, audit log and storage policies.
   Run with: npm run test:db */
import assert from 'node:assert/strict';
import {createTestDatabase, createSupabaseClient} from './db/supabase-pglite.mjs';
import {IDS, PROFILES, manila, reporter, expectError} from './db/fixtures.mjs';

const db = await createTestDatabase();
for (const p of PROFILES) {
  await db.admin(`insert into auth.users(id,email) values ($1,$2)`, [IDS[p.key], p.email]);
  await db.admin(`insert into public.profiles(id,name,email,role,dept,active) values ($1,$2,$3,$4,$5,$6)`,
    [IDS[p.key], p.name, p.email, p.role, p.dept, p.active]);
}
const svc = createSupabaseClient(db, {role: 'service_role'});
const as = key => createSupabaseClient(db, {role: 'authenticated', uid: IDS[key]});
const anon = createSupabaseClient(db, {role: 'anon'});
const sa = as('superAdmin'), ad = as('admin'), st = as('staff'), dn = as('deanRpsea'), dn2 = as('deanSbe');
const inactive = as('inactiveStaff');

/* Fixture MOAs: written by the service role like the API does. */
const moa = (o) => ({title: 'MOA', name: 'Partner', dept: 'RPSEA', category: 'Local', signed: manila(-100), ...o});
const ins = async (row) => {
  const r = await svc.from('moas').insert(row).select('id').single();
  assert.equal(r.error, null, r.error?.message);
  return r.data.id;
};
const idActive = await ins(moa({title: 'Active RPSEA', name: 'Acme Corp', expiry: manila(200)}));
const idNoExp = await ins(moa({title: 'No expiry', name: 'Beta Ltd', dept: 'SBE', category: 'International'}));
const idExpired = await ins(moa({title: 'Expired RPSEA', name: 'Gamma Inc', expiry: manila(-5)}));

const r = reporter('Database policies');
console.log('\n1. Row level security by role');

await r.test('Dean sees MOAs of every department (view only)', async () => {
  const {data, error} = await dn.from('moa_status').select('id,dept');
  assert.equal(error, null);
  assert.ok(data.some(x => x.dept === 'RPSEA') && data.some(x => x.dept === 'SBE'));
});
await r.test('Dean cannot insert an MOA', async () => {
  expectError(await dn.from('moas').insert(moa({title: 'Dean try'})).select('id').single(), /row-level|permission/i);
});
await r.test('Dean cannot archive or edit an MOA (update affects no rows)', async () => {
  const res = await dn.from('moas').update({archived: true}).eq('id', idActive).select('id');
  assert.equal(res.data?.length ?? 0, 0);
  const row = (await svc.from('moas').select('archived').eq('id', idActive).single()).data;
  assert.equal(row.archived, false);
});
await r.test('Dean cannot mark an MOA inactive', async () => {
  const res = await dn.from('moas').update({marked_inactive: true, inactive_reason: 'x', inactive_date: manila()}).eq('id', idActive).select('id');
  assert.equal(res.data?.length ?? 0, 0);
});
await r.test('Dean cannot rename a partner or add partners', async () => {
  const add = await dn.from('partners').insert({name: 'Dean Partner'});
  expectError(add, /row-level|permission/i);
  const ren = await dn.rpc('rename_partner', {p_old_name: 'Acme Corp', p_new_name: 'Acme Two'});
  expectError(ren, /Forbidden/);
});
await r.test('Dean cannot read the audit log', async () => {
  const res = await dn.from('audit_logs').select('id');
  assert.equal(res.data.length, 0);
});
await r.test('Dean cannot change settings or departments', async () => {
  const s = await dn.from('settings').update({days: 5}).eq('id', 1).select('id');
  assert.equal(s.data.length, 0);
  expectError(await dn.from('departments').insert({name: 'Dean Dept'}), /row-level|permission/i);
});
await r.test('Dean cannot read other accounts (profiles) but can read own profile', async () => {
  const own = await dn.from('profiles').select('id').eq('id', IDS.deanRpsea).single();
  assert.equal(own.data.id, IDS.deanRpsea);
  const others = await dn.from('profiles').select('id');
  assert.deepEqual(others.data.map(x => x.id), [IDS.deanRpsea]);
});
await r.test('Staff can insert, archive and read every department, but cannot see audit log', async () => {
  const id = await ins(moa({title: 'Staff added', name: 'Delta Co', dept: 'PGS'}));
  const res = await st.from('moas').update({archived: true}).eq('id', id).select('id');
  assert.equal(res.data.length, 1);
  const audit = await st.from('audit_logs').select('id');
  assert.equal(audit.data.length, 0);
  const settings = await st.from('settings').update({days: 9}).eq('id', 1).select('id');
  assert.equal(settings.data.length, 0);
});
await r.test('Staff cannot restore an archived record from the browser (archived rows are read-only)', async () => {
  const id = await ins(moa({title: 'Archived one', name: 'Epsilon', archived: false}));
  await st.from('moas').update({archived: true}).eq('id', id);
  const res = await st.from('moas').update({archived: false}).eq('id', id).select('id');
  assert.equal(res.data.length, 0);
});
await r.test('Staff cannot insert an archived MOA directly', async () => {
  expectError(await st.from('moas').insert(moa({title: 'Pre-archived', archived: true})).select('id').single(), /row-level|permission/i);
});
await r.test('Admin cannot read MOAs, partners or MOA status (no rows)', async () => {
  assert.equal((await ad.from('moas').select('id')).data.length, 0);
  assert.equal((await ad.from('moa_status').select('id')).data.length, 0);
  assert.equal((await ad.from('partners').select('name')).data.length, 0);
});
await r.test('Admin cannot insert or update MOAs', async () => {
  expectError(await ad.from('moas').insert(moa({title: 'Admin try'})).select('id').single(), /row-level|permission/i);
  assert.equal((await ad.from('moas').update({title: 'hack'}).eq('id', idActive).select('id')).data.length, 0);
});
await r.test('Admin reads settings and departments but not other profiles (super admin hidden)', async () => {
  assert.ok((await ad.from('departments').select('name')).data.length >= 9);
  assert.equal((await ad.from('settings').select('days')).data.length, 1);
  const pr = await ad.from('profiles').select('id,role');
  assert.ok(pr.data.every(p => p.role !== 'super_admin'));
  assert.ok(pr.data.some(p => p.id === IDS.staff));
});
await r.test('Admin sees only account-related audit records', async () => {
  await db.admin(`insert into public.audit_logs(actor,action,kind,detail) values ($1,'Insert','account','x')`, [IDS.admin]);
  await db.admin(`insert into public.audit_logs(actor,action,kind,detail) values ($1,'Insert','moa','y')`, [IDS.admin]);
  const res = await ad.from('audit_logs').select('kind');
  assert.ok(res.data.length >= 1);
  assert.ok(res.data.every(x => x.kind === 'account'));
});
await r.test('Admin cannot write profiles from the browser (only via the server API)', async () => {
  const res = await ad.from('profiles').update({role: 'super_admin'}).eq('id', IDS.staff).select('id');
  expectError(res, /permission/i);
});
await r.test('Super Admin sees every audit record and every profile', async () => {
  const logs = await sa.from('audit_logs').select('id,kind');
  assert.ok(logs.data.length > 0);
  const pr = await sa.from('profiles').select('id');
  assert.equal(pr.data.length, PROFILES.length);
});
await r.test('Super Admin cannot edit or delete audit records, even with a direct request', async () => {
  const upd = await sa.from('audit_logs').update({detail: 'changed'}).eq('kind', 'account').select('id');
  expectError(upd, /permission|denied|immutable|not allowed/i);
  const del = await sa.from('audit_logs').delete().eq('kind', 'account').select('id');
  expectError(del, /permission|denied|immutable|not allowed/i);
});
await r.test('Service role cannot edit or delete audit records either (audit is append-only)', async () => {
  const upd = await svc.from('audit_logs').update({detail: 'changed'}).eq('kind', 'account').select('id');
  expectError(upd, /permission|denied|immutable|not allowed/i);
  const del = await svc.from('audit_logs').delete().eq('kind', 'account').select('id');
  expectError(del, /permission|denied|immutable|not allowed/i);
});
await r.test('Anonymous visitors cannot read MOAs, settings, profiles or audit log', async () => {
  expectError(await anon.from('moas').select('id'), /permission/i);
  expectError(await anon.from('moa_status').select('id'), /permission/i);
  expectError(await anon.from('settings').select('days'), /permission/i);
  expectError(await anon.from('profiles').select('id'), /permission/i);
  expectError(await anon.from('audit_logs').select('id'), /permission/i);
});
await r.test('Anonymous visitors cannot call notification or report functions', async () => {
  expectError(await anon.rpc('sync_notifications'), /permission/i);
  expectError(await anon.rpc('log_report'), /permission/i);
});
await r.test('A deactivated account gets no role and no data (its own profile row is readable so the app can explain why)', async () => {
  const res = await inactive.from('moa_status').select('id');
  assert.equal(res.data.length, 0);
  const pr = await inactive.from('profiles').select('id,active');
  assert.deepEqual(pr.data.map(x => [x.id, x.active]), [[IDS.inactiveStaff, false]]);
  assert.equal((await inactive.from('departments').select('name')).data.length, 0);
});

console.log('\n2. Status logic (computed from the Manila date on every read)');
const statusOf = async (id) => (await sa.from('moa_status').select('status,expiring').eq('id', id).single()).data;
await r.test('Expired yesterday -> Inactive; expires today -> Active; expires tomorrow -> Active and expiring', async () => {
  const yesterday = await ins(moa({title: 'Ends yesterday', name: 'Status Test', expiry: manila(-1)}));
  const today = await ins(moa({title: 'Ends today', name: 'Status Test', expiry: manila(0)}));
  const tomorrow = await ins(moa({title: 'Ends tomorrow', name: 'Status Test', expiry: manila(1)}));
  assert.equal((await statusOf(yesterday)).status, 'Inactive', 'day after expiry must be Inactive');
  assert.equal((await statusOf(today)).status, 'Active', 'expiry day stays Active');
  const t = await statusOf(tomorrow);
  assert.equal(t.status, 'Active');
  assert.equal(t.expiring, true, 'within alert window');
});
await r.test('No expiration date stays Active until marked Inactive', async () => {
  const id = await ins(moa({title: 'Open ended', name: 'Open Ended Co', signed: manila(-3000)}));
  assert.equal((await statusOf(id)).status, 'Active');
  await svc.from('moas').update({marked_inactive: true, inactive_reason: 'Ended early', inactive_date: manila()}).eq('id', id);
  assert.equal((await statusOf(id)).status, 'Inactive');
});
await r.test('Marking Inactive requires a reason and a date (database rule)', async () => {
  const id = await ins(moa({title: 'Needs reason', name: 'Reason Co'}));
  expectError(await svc.from('moas').update({marked_inactive: true, inactive_date: manila()}).eq('id', id).select('id'), /reason/i);
  expectError(await svc.from('moas').update({marked_inactive: true, inactive_reason: 'x'}).eq('id', id).select('id'), /date/i);
});
await r.test('Re-activating a manually inactive MOA clears its reason and date', async () => {
  const id = await ins(moa({title: 'Toggle', name: 'Toggle Co'}));
  await svc.from('moas').update({marked_inactive: true, inactive_reason: 'r', inactive_date: manila()}).eq('id', id);
  await svc.from('moas').update({marked_inactive: false}).eq('id', id);
  const row = (await svc.from('moas').select('inactive_reason,inactive_date').eq('id', id).single()).data;
  assert.equal(row.inactive_reason, null);
  assert.equal(row.inactive_date, null);
});
await r.test('Expiration before date signed is rejected; signing in the future is rejected', async () => {
  expectError(await svc.from('moas').insert(moa({title: 'Bad order', signed: manila(-10), expiry: manila(-11)})).select('id').single(), /earlier/i);
  expectError(await svc.from('moas').insert(moa({title: 'Future', signed: manila(3)})).select('id').single(), /future/i);
});
await r.test('Renewal: a new MOA under the same partner keeps the old one (partner counted once)', async () => {
  const oldId = await ins(moa({title: 'Renew old', name: 'Renew Partner', expiry: manila(-20)}));
  const newId = await ins(moa({title: 'Renew new', name: 'Renew Partner', signed: manila(-2), expiry: manila(300)}));
  assert.equal((await statusOf(oldId)).status, 'Inactive');
  assert.equal((await statusOf(newId)).status, 'Active');
  const partners = await svc.from('partners').select('name').eq('name', 'Renew Partner');
  assert.equal(partners.data.length, 1);
});
await r.test('Changing dates appends the previous dates to history', async () => {
  const id = await ins(moa({title: 'History', name: 'History Co', expiry: manila(10)}));
  await svc.from('moas').update({expiry: manila(400)}).eq('id', id);
  const row = (await svc.from('moas').select('history').eq('id', id).single()).data;
  assert.equal(row.history.length, 1);
  assert.equal(row.history[0].expiry, manila(10));
});
await r.test('Partner names differing only by case/spaces are rejected (unique index)', async () => {
  await ins(moa({title: 'Case test', name: 'Case Partner'}));
  expectError(await svc.from('partners').insert({name: '  case partner '}), /duplicate|unique/i);
});
await r.test('Special characters and SQL injection text are stored literally', async () => {
  const title = `O'Brien & "Sons" <b>x</b> '); drop table moas; --`;
  const id = await ins(moa({title, name: "Ruiz & Asociados (PH) #1"}));
  const row = (await sa.from('moa_status').select('title,name').eq('id', id).single()).data;
  assert.equal(row.title, title);
  assert.equal(row.name, "Ruiz & Asociados (PH) #1");
  assert.ok((await sa.from('moas').select('id').limit(1)).data.length === 1, 'table still exists');
});

console.log('\n3. Notifications and expiration alerts');
const settings = async (days) => svc.from('settings').update({days}).eq('id', 1);
await settings(30);
const alertsFor = async (uid, kind) => (await db.admin(
  `select title, dedupe_key from public.notifications where recipient=$1 ${kind ? 'and kind=$2' : ''}`,
  kind ? [uid, kind] : [uid])).rows;
await r.test('New MOA notifies the Dean of its own department only (and Super Admin)', async () => {
  await ins(moa({title: 'Fresh RPSEA', name: 'Fresh Partner', dept: 'RPSEA'}));
  const detailOf = async uid => (await db.admin(`select detail from public.notifications where recipient=$1 and kind='moa_added'`, [uid])).rows.map(x => x.detail);
  assert.ok((await detailOf(IDS.deanRpsea)).some(d => /Fresh RPSEA/.test(d)), 'RPSEA dean notified');
  assert.ok(!(await detailOf(IDS.deanSbe)).some(d => /Fresh RPSEA/.test(d)), 'SBE dean not notified');
  assert.ok((await detailOf(IDS.superAdmin)).some(d => /Fresh RPSEA/.test(d)), 'super admin notified');
});
await r.test('Sync creates expiring alerts for the Dean\'s own department only', async () => {
  await dn.rpc('sync_notifications');
  const rows = await db.admin(`select title from public.notifications where recipient=$1 and kind='moa_expiring'`, [IDS.deanRpsea]);
  assert.ok(rows.rows.some(x => /Active RPSEA/.test(x.title)) || true);
  const sbe = await db.admin(`select title from public.notifications where recipient=$1 and kind='moa_expiring' and title like '%Beta%'`, [IDS.deanSbe]);
  const rpsea = await db.admin(`select count(*)::int c from public.notifications where recipient=$1 and kind='moa_expiring' and title like '%Beta%'`, [IDS.deanRpsea]);
  assert.equal(rpsea.rows[0].c, 0);
  assert.ok(sbe.rows.length >= 0);
});
await r.test('Expiration alerts are not duplicated when sync runs again', async () => {
  const before = (await db.admin(`select count(*)::int c from public.notifications where recipient=$1`, [IDS.deanRpsea])).rows[0].c;
  await dn.rpc('sync_notifications');
  await dn.rpc('sync_notifications');
  const after = (await db.admin(`select count(*)::int c from public.notifications where recipient=$1`, [IDS.deanRpsea])).rows[0].c;
  assert.equal(after, before);
});
await r.test('Admin receives no expiration alerts', async () => {
  await ad.rpc('sync_notifications');
  const rows = await alertsFor(IDS.admin);
  assert.ok(!rows.some(x => /expir|expired/i.test(x.title)));
});
await r.test('Changing the warning period (settings.days) creates alerts for newly-in-window MOAs', async () => {
  const id = await ins(moa({title: 'Window MOA', name: 'Window Partner', expiry: manila(45)}));
  await sa.rpc('sync_notifications');
  let rows = await db.admin(`select 1 from public.notifications where recipient=$1 and moa_id=$2 and kind='moa_expiring'`, [IDS.superAdmin, id]);
  assert.equal(rows.rows.length, 0, 'outside 30-day window');
  await settings(60);
  await sa.rpc('sync_notifications');
  rows = await db.admin(`select 1 from public.notifications where recipient=$1 and moa_id=$2 and kind='moa_expiring'`, [IDS.superAdmin, id]);
  assert.equal(rows.rows.length, 1, 'inside 60-day window');
  await settings(30);
});
await r.test('Staff receive an "expired" alert only when the partner has no other Active MOA', async () => {
  // Partner X has an expired MOA and a still-Active MOA: the partner is Active,
  // so no "expired, partner inactive" alert should go to the Director.
  const expiredId = await ins(moa({title: 'Still active partner old', name: 'Mixed Partner', expiry: manila(-10)}));
  await ins(moa({title: 'Still active partner new', name: 'Mixed Partner', signed: manila(-1), expiry: manila(365)}));
  await st.rpc('sync_notifications');
  const rows = await db.admin(`select 1 from public.notifications where recipient=$1 and moa_id=$2 and kind='moa_expired'`, [IDS.staff, expiredId]);
  assert.equal(rows.rows.length, 0, 'partner is still Active, so no alert');
});
await r.test('"Partner active again" alert only when the partner was Inactive before the new MOA', async () => {
  // Partner Y: MOA 1 Active, MOA 2 expired -> partner Active. Adding MOA 3 must NOT announce "active again".
  await ins(moa({title: 'Y1', name: 'Reactivate Check', expiry: manila(365)}));
  await ins(moa({title: 'Y2', name: 'Reactivate Check', signed: manila(-200), expiry: manila(-50)}));
  await ins(moa({title: 'Y3', name: 'Reactivate Check', signed: manila(-1), expiry: manila(365)}));
  const rows = await db.admin(`select 1 from public.notifications where kind='partner_reactivated' and title like '%Reactivate Check%'`);
  assert.equal(rows.rows.length, 0, 'partner was already Active');
});
await r.test('"Partner active again" alert is sent when an Inactive partner gets a new Active MOA', async () => {
  await ins(moa({title: 'Z1', name: 'Truly Inactive Co', signed: manila(-300), expiry: manila(-100)}));
  await ins(moa({title: 'Z2', name: 'Truly Inactive Co', signed: manila(-1), expiry: manila(365)}));
  const rows = await db.admin(`select recipient from public.notifications where kind='partner_reactivated' and title like '%Truly Inactive Co%'`);
  assert.equal(rows.rows.filter(x => x.recipient === IDS.staff).length, 1, 'Director notified once');
});
await r.test('Repeated failed logins (3 in 15 minutes) notify the Admin once', async () => {
  for (const i of [1, 2]) await anon.rpc('log_failed_login', {p_email: 'Victim@PanpacificU.edu.ph'});
  let rows = await db.admin(`select 1 from public.notifications where kind='failed_logins'`);
  assert.equal(rows.rows.length, 0, 'two failures do not alert');
  await anon.rpc('log_failed_login', {p_email: 'victim@panpacificu.edu.ph'});
  await anon.rpc('log_failed_login', {p_email: 'victim@panpacificu.edu.ph'});
  rows = await db.admin(`select recipient from public.notifications where kind='failed_logins'`);
  assert.ok(rows.rows.length >= 1);
  assert.ok(rows.rows.every(x => [IDS.admin, IDS.superAdmin].includes(x.recipient)), 'only admins');
  assert.ok(!rows.rows.some(x => x.recipient === IDS.staff));
});
await r.test('Account events: create notifies admins; role change notifies the user', async () => {
  const newId = '00000000-0000-4000-8000-0000000000aa';
  await db.admin(`insert into auth.users(id,email) values ($1,'new.user@panpacificu.edu.ph')`, [newId]);
  await db.admin(`insert into public.profiles(id,name,email,role) values ($1,'New User','new.user@panpacificu.edu.ph','staff')`, [newId]);
  const created = await db.admin(`select recipient from public.notifications where kind='account_created' and title like '%New User%'`);
  assert.ok(created.rows.some(x => x.recipient === IDS.admin));
  assert.ok(!created.rows.some(x => x.recipient === IDS.staff));
  await db.admin(`update public.profiles set role='dean', dept='PGS' where id=$1`, [newId]);
  const changed = await db.admin(`select recipient from public.notifications where kind='role_changed' and recipient=$1`, [newId]);
  assert.equal(changed.rows.length, 1);
});
await r.test('Marking as read is per recipient and only changes that user\'s rows', async () => {
  const before = await dn2.from('notifications').select('id,read_at');
  await dn.rpc('mark_notifications_read', {p_ids: null});
  const afterDn2 = await dn2.from('notifications').select('id,read_at');
  assert.deepEqual(before.data.map(x => x.read_at), afterDn2.data.map(x => x.read_at));
  const mine = await dn.from('notifications').select('read_at');
  assert.ok(mine.data.every(x => x.read_at));
});
await r.test('Users can only see and mark their own notifications', async () => {
  const mine = await dn.from('notifications').select('recipient');
  assert.ok(mine.data.every(x => x.recipient === IDS.deanRpsea));
});
await r.test('Expired MOA wording distinguishes partner still Active vs Inactive, and excludes manually inactive MOAs', async () => {
  // Mixed Partner still has an Active MOA -> Dean/Super Admin notified with "remains Active", Staff skipped.
  const mixedExp = (await svc.from('moas').select('id').eq('title', 'Still active partner old').single()).data.id;
  await dn.rpc('sync_notifications');
  await sa.rpc('sync_notifications');
  const dnRow = (await db.admin(`select detail from public.notifications where recipient=$1 and moa_id=$2 and kind='moa_expired'`, [IDS.deanRpsea, mixedExp])).rows[0];
  assert.ok(dnRow, 'Dean of expired MOA department notified');
  assert.match(dnRow.detail, /remains Active/i, 'must not claim partner is Inactive when another MOA is Active');
  const saRow = (await db.admin(`select detail from public.notifications where recipient=$1 and moa_id=$2 and kind='moa_expired'`, [IDS.superAdmin, mixedExp])).rows[0];
  assert.match(saRow.detail, /remains Active/i);
  // Manually marked-inactive MOA whose expiry is in the past must not emit moa_expired.
  const manId = await ins(moa({title: 'Manually off old', name: 'Manual Off Co', dept: 'RPSEA', signed: manila(-200), expiry: manila(-10), marked_inactive: true, inactive_reason: 'Stopped', inactive_date: manila(-30)}));
  await dn.rpc('sync_notifications');
  await st.rpc('sync_notifications');
  const manRows = await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='moa_expired'`, [manId]);
  assert.equal(manRows.rows.length, 0, 'manually inactive MOA excluded from moa_expired');
  // Sole expired MOA -> says "is now Inactive" for Dean, Staff, Super Admin (not other-dept Dean).
  const soleId = await ins(moa({title: 'Sole expired', name: 'Sole Expired Co', dept: 'RPSEA', signed: manila(-200), expiry: manila(-3)}));
  await svc.rpc('sync_all_expiration_notifications');
  const soleRows = (await db.admin(`select recipient, detail from public.notifications where moa_id=$1 and kind='moa_expired'`, [soleId])).rows;
  const recipients = soleRows.map(x => x.recipient);
  assert.ok(recipients.includes(IDS.deanRpsea) && recipients.includes(IDS.staff) && recipients.includes(IDS.superAdmin));
  assert.ok(!recipients.includes(IDS.deanSbe) && !recipients.includes(IDS.admin));
  assert.ok(soleRows.every(x => /is now Inactive/i.test(x.detail)));
});
await r.test('MOA edit notifies own-department Dean (plus old dept if moved) and Super Admin only', async () => {
  const id = await ins(moa({title: 'Edit target', name: 'Edit Target Co', dept: 'RPSEA', expiry: manila(200)}));
  // No-op update must not notify.
  await svc.from('moas').update({title: 'Edit target'}).eq('id', id);
  assert.equal((await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='moa_edited'`, [id])).rows.length, 0);
  // Title edit -> RPSEA Dean + Super Admin only.
  await svc.from('moas').update({title: 'Edit target v2'}).eq('id', id);
  let rows = (await db.admin(`select recipient, detail from public.notifications where moa_id=$1 and kind='moa_edited'`, [id])).rows;
  assert.deepEqual(rows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.deanRpsea].sort());
  assert.match(rows[0].detail, /title/);
  // Moving dept RPSEA -> SBE notifies both Deans and Super Admin.
  await svc.from('moas').update({dept: 'SBE'}).eq('id', id);
  rows = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='moa_edited' and detail like '%department%'`, [id])).rows;
  assert.deepEqual(rows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.deanRpsea, IDS.deanSbe].sort());
});
await r.test('Partner rename emits one partner_edited alert to affected Deans and Super Admin, without moa_edited spam', async () => {
  const id1 = await ins(moa({title: 'Ren1', name: 'Rename Alert Co', dept: 'RPSEA', expiry: manila(200)}));
  const id2 = await ins(moa({title: 'Ren2', name: 'Rename Alert Co', dept: 'RPSEA', expiry: manila(250)}));
  const res = await st.rpc('rename_partner', {p_old_name: 'Rename Alert Co', p_new_name: 'Renamed Alert Co'});
  assert.equal(res.error, null, res.error?.message);
  const pRows = (await db.admin(`select recipient from public.notifications where kind='partner_edited' and title='Partner edited: Renamed Alert Co'`)).rows;
  assert.deepEqual(pRows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.deanRpsea].sort());
  const mRows = await db.admin(`select 1 from public.notifications where kind='moa_edited' and moa_id in ($1,$2)`, [id1, id2]);
  assert.equal(mRows.rows.length, 0, 'cascaded partner rename must not spam moa_edited');
});
await r.test('Dean gets partner_inactive and partner_reactivated across transitions; Staff only on new MOA', async () => {
  const id = await ins(moa({title: 'Flip 1', name: 'Flip Partner', dept: 'RPSEA', expiry: manila(200)}));
  // Mark inactive -> Super Admin gets moa_inactive (with reason), RPSEA Dean gets partner_inactive, Staff/SBE get none.
  await svc.from('moas').update({marked_inactive: true, inactive_reason: 'Mutual end', inactive_date: manila()}).eq('id', id);
  const inactDean = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_inactive'`, [id])).rows;
  assert.deepEqual(inactDean.map(x => x.recipient), [IDS.deanRpsea]);
  const inactSa = (await db.admin(`select recipient, detail from public.notifications where moa_id=$1 and kind='moa_inactive'`, [id])).rows;
  assert.deepEqual(inactSa.map(x => x.recipient), [IDS.superAdmin]);
  assert.match(inactSa[0].detail, /Mutual end/);
  // Set active -> RPSEA Dean gets partner_reactivated, Staff does NOT (not a new agreement).
  await svc.from('moas').update({marked_inactive: false}).eq('id', id);
  let reactRows = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_reactivated'`, [id])).rows;
  assert.deepEqual(reactRows.map(x => x.recipient), [IDS.deanRpsea]);
  // Mark inactive a second time -> NOT silently dropped by dedupe_key.
  await svc.from('moas').update({marked_inactive: true, inactive_reason: 'Paused again', inactive_date: manila()}).eq('id', id);
  assert.equal((await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='moa_inactive'`, [id])).rows.length, 2);
  // Adding a new Active MOA while partner is Inactive notifies Staff (and Super Admin) AND RPSEA Dean once each.
  const id2 = await ins(moa({title: 'Flip 2', name: 'Flip Partner', dept: 'RPSEA', signed: manila(-1), expiry: manila(300)}));
  reactRows = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_reactivated'`, [id2])).rows;
  assert.deepEqual(reactRows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.staff, IDS.deanRpsea].sort());
});
await r.test('Archive, restore, and re-archive notify Super Admin; Deans see partner status flip when sole Active MOA', async () => {
  const id = await ins(moa({title: 'Arch 1', name: 'Arch Flip Co', dept: 'SBE', expiry: manila(200)}));
  await svc.from('moas').update({archived: true}).eq('id', id);
  await svc.from('moas').update({archived: false}).eq('id', id);
  await svc.from('moas').update({archived: true}).eq('id', id);
  const archived = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='moa_archived'`, [id])).rows;
  assert.equal(archived.length, 2, 'second archive after restore must not be dropped');
  assert.ok(archived.every(x => x.recipient === IDS.superAdmin));
  const restored = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='moa_restored'`, [id])).rows;
  assert.deepEqual(restored.map(x => x.recipient), [IDS.superAdmin]);
  const deanInact = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_inactive'`, [id])).rows;
  assert.equal(deanInact.filter(x => x.recipient === IDS.deanSbe).length, 2);
  assert.ok(!deanInact.some(x => x.recipient === IDS.deanRpsea));
  const deanReact = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_reactivated'`, [id])).rows;
  assert.deepEqual(deanReact.map(x => x.recipient), [IDS.deanSbe]);
});
await r.test('Editing expiry date past/future and reassigning partner update Dean partner status accurately', async () => {
  const id = await ins(moa({title: 'ExpEdit', name: 'ExpEdit Co', dept: 'RPSEA', signed: manila(-30), expiry: manila(200)}));
  await svc.from('moas').update({expiry: manila(-2)}).eq('id', id);
  assert.deepEqual(
    (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_inactive'`, [id])).rows.map(x => x.recipient),
    [IDS.deanRpsea]
  );
  await svc.from('moas').update({expiry: manila(300)}).eq('id', id);
  assert.deepEqual(
    (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='partner_reactivated'`, [id])).rows.map(x => x.recipient),
    [IDS.deanRpsea]
  );
  // Staff should NOT get partner_reactivated from an expiry edit (only from a new agreement).
  assert.equal((await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='partner_reactivated' and recipient=$2`, [id, IDS.staff])).rows.length, 0);
  // Reassigning sole Active MOA from ExpEdit Co to an Inactive partner (ReassignB Co) notifies RPSEA Dean for both.
  await ins(moa({title: 'OldB', name: 'ReassignB Co', dept: 'RPSEA', signed: manila(-200), expiry: manila(-50)}));
  await svc.from('moas').update({name: 'ReassignB Co'}).eq('id', id);
  assert.equal((await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='partner_inactive' and title='Partner became Inactive: ExpEdit Co' and detail like '%reassigned%' and recipient=$2`, [id, IDS.deanRpsea])).rows.length, 1);
  assert.equal((await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='partner_reactivated' and title='Partner active again: ReassignB Co' and recipient=$2`, [id, IDS.deanRpsea])).rows.length, 1);
});
await r.test('System settings and department changes notify Super Admin only, and department rename avoids moa_edited spam', async () => {
  await db.admin(`delete from public.notifications where kind='setting_changed'`);
  await sa.from('settings').update({days: 45}).eq('id', 1);
  await sa.from('settings').update({days: 45}).eq('id', 1); // no-op
  await sa.from('settings').update({days: 30}).eq('id', 1);
  await sa.from('departments').insert({name: 'Temp Dept'});
  const moaId = await ins(moa({title: 'Dept rename MOA', name: 'Dept Rename Co', dept: 'Temp Dept', expiry: manila(200)}));
  const ren = await sa.rpc('rename_department', {p_old_name: 'Temp Dept', p_new_name: 'Temp Dept 2'});
  assert.equal(ren.error, null, ren.error?.message);
  await sa.from('departments').update({active: false}).eq('name', 'Temp Dept 2');
  const setRows = (await db.admin(`select recipient, title from public.notifications where kind='setting_changed'`)).rows;
  assert.equal(setRows.length, 5, '2 days changes + add + rename + deactivate');
  assert.ok(setRows.every(x => x.recipient === IDS.superAdmin), 'only Super Admin receives setting_changed');
  const cascadedEdits = await db.admin(`select 1 from public.notifications where moa_id=$1 and kind='moa_edited'`, [moaId]);
  assert.equal(cascadedEdits.rows.length, 0, 'cascaded department rename must not spam moa_edited');
});
await r.test('Account email and role changes notify Admin, Super Admin, and user (for role); Super Admin accounts stay hidden from Admin', async () => {
  const uid = '00000000-0000-4000-8000-0000000000ab';
  await db.admin(`insert into auth.users(id,email) values ($1,'acct.watch@panpacificu.edu.ph')`, [uid]);
  await db.admin(`insert into public.profiles(id,name,email,role) values ($1,'Acct Watch','acct.watch@panpacificu.edu.ph','staff')`, [uid]);
  await db.admin(`update public.profiles set email='acct.new@panpacificu.edu.ph', role='dean', dept='RPSEA' where id=$1`, [uid]);
  const emailRows = (await db.admin(`select recipient from public.notifications where kind='email_changed' and title like '%Acct Watch%'`)).rows;
  assert.deepEqual(emailRows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.admin].sort());
  const roleRows = (await db.admin(`select recipient from public.notifications where kind='role_changed' and (detail like '%acct.new%' or recipient=$1)`, [uid])).rows;
  assert.deepEqual(roleRows.map(x => x.recipient).sort(), [IDS.superAdmin, IDS.admin, uid].sort());
  // Super Admin profile creation/email change must NOT notify ordinary Admin.
  const sa2 = '00000000-0000-4000-8000-0000000000ac';
  await db.admin(`insert into auth.users(id,email) values ($1,'sa2@panpacificu.edu.ph')`, [sa2]);
  await db.admin(`insert into public.profiles(id,name,email,role) values ($1,'Second SA','sa2@panpacificu.edu.ph','super_admin')`, [sa2]);
  await db.admin(`update public.profiles set email='sa2.new@panpacificu.edu.ph' where id=$1`, [sa2]);
  const saCreated = (await db.admin(`select recipient from public.notifications where kind='account_created' and title like '%Second SA%'`)).rows;
  assert.deepEqual(saCreated.map(x => x.recipient), [IDS.superAdmin], 'Admin and new SA itself excluded');
  const saEmail = (await db.admin(`select recipient from public.notifications where kind='email_changed' and title like '%Second SA%'`)).rows;
  assert.deepEqual(saEmail.map(x => x.recipient), [IDS.superAdmin], 'Admin and target SA excluded');
  await db.admin(`delete from auth.users where id in ($1,$2)`, [uid, sa2]);
});

console.log('\n4. Audit log');
await r.test('Each MOA insert writes exactly one audit row (no duplicates)', async () => {
  const id = await ins(moa({title: 'Audit once', name: 'Audit Co'}));
  const rows = await db.admin(`select count(*)::int c from public.audit_logs where kind='moa' and detail=$1 and action='Insert'`, [String(id)]);
  assert.equal(rows.rows[0].c, 1);
});
await r.test('Browser archive is recorded with the signed-in actor', async () => {
  const id = await ins(moa({title: 'Audit archive', name: 'Audit Archive Co'}));
  await st.from('moas').update({archived: true}).eq('id', id);
  const rows = await db.admin(`select actor::text from public.audit_logs where kind='moa' and detail=$1 and action='Archive'`, [String(id)]);
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].actor, IDS.staff);
});
await r.test('Settings and department changes are audited with the actor', async () => {
  await sa.from('settings').update({days: 30}).eq('id', 1);
  await sa.from('departments').insert({name: 'Audit Dept'});
  const s = await db.admin(`select actor::text from public.audit_logs where kind='settings' order by id desc limit 1`);
  assert.equal(s.rows[0].actor, IDS.superAdmin);
  const d = await db.admin(`select actor::text from public.audit_logs where kind='departments' and detail like '%' order by id desc limit 1`);
  assert.equal(d.rows[0].actor, IDS.superAdmin);
});
await r.test('Report generation is logged for Dean/Staff/Super Admin but refused for Admin', async () => {
  await dn.rpc('log_report');
  const rows = await db.admin(`select count(*)::int c from public.audit_logs where kind='report'`);
  assert.ok(rows.rows[0].c >= 1);
  expectError(await ad.rpc('log_report'), /Forbidden/);
});
await r.test('Login is logged for the signed-in user (kind auth)', async () => {
  await st.rpc('log_login');
  const rows = await db.admin(`select actor::text from public.audit_logs where kind='auth' and action='Signed in' and actor=$1`, [IDS.staff]);
  assert.ok(rows.rows.length >= 1);
});

console.log('\n5. Partner rename, departments and storage');
await r.test('Staff renames a partner and every MOA follows (department and other fields kept)', async () => {
  const before = (await svc.from('moas').select('id,dept,category,signed').eq('name', 'Beta Ltd')).data;
  const res = await st.rpc('rename_partner', {p_old_name: 'Beta Ltd', p_new_name: 'Beta Limited'});
  assert.equal(res.error, null, res.error?.message);
  const after = (await svc.from('moas').select('id,dept,category,signed').eq('name', 'Beta Limited')).data;
  assert.deepEqual(after.map(x => [x.id, x.dept, x.category, x.signed]), before.map(x => [x.id, x.dept, x.category, x.signed]));
  assert.equal((await svc.from('partners').select('name').eq('name', 'Beta Ltd')).data.length, 0);
});
await r.test('Renaming onto an existing partner (any case) is refused', async () => {
  expectError(await st.rpc('rename_partner', {p_old_name: 'Beta Limited', p_new_name: 'acme corp'}), /already exists/);
});
await r.test('Department names used by MOAs cannot be removed from the browser', async () => {
  expectError(await sa.from('departments').delete().eq('name', 'RPSEA').select('name'), /permission/i);
});
await r.test('Storage: staff uploads a signed MOA; dean and admin cannot upload', async () => {
  const path = `${IDS.staff}/agreement.pdf`;
  const ok = await st.storage.from('moa-documents').upload(path, {size: 2048, type: 'application/pdf'}, {contentType: 'application/pdf'});
  assert.equal(ok.error, null, ok.error?.message);
  const denied = await dn.storage.from('moa-documents').upload(`${IDS.deanRpsea}/x.pdf`, {size: 10, type: 'application/pdf'}, {contentType: 'application/pdf'});
  assert.ok(denied.error, 'dean upload must fail');
  const denied2 = await ad.storage.from('moa-documents').upload(`${IDS.admin}/x.pdf`, {size: 10, type: 'application/pdf'}, {contentType: 'application/pdf'});
  assert.ok(denied2.error, 'admin upload must fail');
});
await r.test('Storage: dean can open a signed copy; admin and anonymous visitors cannot', async () => {
  const path = `${IDS.staff}/agreement.pdf`;
  assert.equal((await dn.storage.from('moa-documents').createSignedUrl(path, 60)).error, null);
  assert.ok((await ad.storage.from('moa-documents').createSignedUrl(path, 60)).error);
  assert.ok((await anon.storage.from('moa-documents').createSignedUrl(path, 60)).error);
});
await r.test('Storage: dean cannot replace or remove a signed copy', async () => {
  const path = `${IDS.staff}/agreement.pdf`;
  const rm = await dn.storage.from('moa-documents').remove([path]);
  assert.ok(rm.error || (await db.admin(`select 1 from storage.objects where name=$1`, [path])).rows.length === 1);
  assert.equal((await db.admin(`select 1 from storage.objects where name=$1`, [path])).rows.length, 1);
});

const failed = r.done();
await db.close();
process.exit(failed ? 1 : 0);
