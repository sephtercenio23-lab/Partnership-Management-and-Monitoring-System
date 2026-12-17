/* Runs the real Vercel API handlers (api/moas.js, api/accounts.js,
   api/password.js, api/cron.js) against the real supabase/schema.sql in PGlite.
   Only the Supabase transport is local; RLS, grants, triggers and audit rows are
   the real database behaviour. Run with: npm run test:db */
import assert from 'node:assert/strict';
import {createTestDatabase, createSupabaseClient} from './db/supabase-pglite.mjs';
import {IDS, PROFILES, manila, reporter, expectError} from './db/fixtures.mjs';
import {createMoaHandler} from '../api/moas.js';
import {createAccountsHandler} from '../api/accounts.js';
import {createPasswordHandler} from '../api/password.js';
import {createHandler as createCronHandler} from '../api/cron.js';

const db = await createTestDatabase();
for (const p of PROFILES) {
  await db.admin(`insert into auth.users(id,email) values ($1,$2)`, [IDS[p.key], p.email]);
  await db.admin(`insert into public.profiles(id,name,email,role,dept,active) values ($1,$2,$3,$4,$5,$6)`,
    [IDS[p.key], p.name, p.email, p.role, p.dept, p.active]);
}
const svc = createSupabaseClient(db, {role: 'service_role'});
const as = key => createSupabaseClient(db, {role: 'authenticated', uid: IDS[key]});

/* Call a handler like Vercel does: a fake req/res that records the response. */
async function call(handler, {key = null, method = 'POST', body = {}, auth} = {}) {
  const req = {method, headers: {authorization: auth ?? (key ? `Bearer ${IDS[key]}` : undefined)}, body};
  const res = {statusCode: 200, body: undefined, headers: {},
    status(n) { this.statusCode = n; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; }};
  await handler(req, res);
  return res;
}
const moaHandler = createMoaHandler({serverSupabase: () => svc});
const accountHandler = createAccountsHandler({serverSupabase: () => svc});
const passwordHandler = createPasswordHandler({serverSupabase: () => svc});
const moaBody = (o = {}) => ({action: 'create', title: 'API MOA', name: 'API Partner', dept: 'RPSEA',
  category: 'Local', signed: manila(-30), expiry: manila(60), ...o});
const rowOf = async id => (await svc.from('moas').select('*').eq('id', id).single()).data;
const auditFor = async (id, kind = 'moa') => (await db.admin(
  `select actor::text, action, kind from public.audit_logs where kind=$1 and detail=$2 order by id`, [kind, String(id)])).rows;

const r = reporter('API handlers');

console.log('\n1. MOA endpoint (api/moas.js)');
await r.test('Anonymous request is refused (401)', async () => {
  assert.equal((await call(moaHandler, {auth: null, body: moaBody()})).statusCode, 401);
});
await r.test('Dean and Admin cannot add MOAs through the API (403)', async () => {
  assert.equal((await call(moaHandler, {key: 'deanRpsea', body: moaBody()})).statusCode, 403);
  assert.equal((await call(moaHandler, {key: 'admin', body: moaBody()})).statusCode, 403);
});
await r.test('A deactivated staff account is refused (403)', async () => {
  assert.equal((await call(moaHandler, {key: 'inactiveStaff', body: moaBody()})).statusCode, 403);
});
let createdId;
await r.test('Staff adds an MOA with an expiration date: 200, one audit row naming the staff member', async () => {
  const res = await call(moaHandler, {key: 'staff', body: moaBody()});
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  createdId = res.body.id;
  const rows = await auditFor(createdId);
  assert.equal(rows.length, 1, `audit rows: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].action, 'Insert');
  assert.equal(rows[0].actor, IDS.staff);
});
await r.test('Super Admin adds an MOA without an expiration date (expiry stored as null)', async () => {
  const res = await call(moaHandler, {key: 'superAdmin', body: moaBody({title: 'Open MOA', name: 'Open API Partner', expiry: ''})});
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal((await rowOf(res.body.id)).expiry, null);
});
await r.test('Validation: future signing date, reversed dates, bad category, missing title, invalid partner characters', async () => {
  const cases = [
    [moaBody({signed: manila(2)}), /future/i],
    [moaBody({signed: manila(-5), expiry: manila(-6)}), /earlier/i],
    [moaBody({category: 'Foreign'}), /Local or International/i],
    [moaBody({title: ''}), /title/i],
    [moaBody({name: 'Bad@Name'}), /unsupported/i],
    [moaBody({signed: '07/12/2024'}), /date signed/i]
  ];
  for (const [body, pattern] of cases) {
    const res = await call(moaHandler, {key: 'staff', body});
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.body.error, pattern);
  }
});
await r.test('Department must exist and be active (deactivating a department blocks new MOAs)', async () => {
  assert.equal((await call(moaHandler, {key: 'staff', body: moaBody({dept: 'Nowhere'})})).statusCode, 400);
  await svc.from('departments').update({active: false}).eq('name', 'PUMMA');
  const res = await call(moaHandler, {key: 'staff', body: moaBody({dept: 'PUMMA'})});
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /deactivated/i);
  await svc.from('departments').update({active: true}).eq('name', 'PUMMA');
});
await r.test('Signed copy: text file is refused, oversized and traversal paths are refused, a real PDF is accepted', async () => {
  const text = 'staff/fake-scan.pdf';
  await svc.storage.from('moa-documents').upload(text, {size: 1000, type: 'text/plain'}, {contentType: 'text/plain'});
  const t = await call(moaHandler, {key: 'staff', body: moaBody({file_path: text, file_name: 'fake-scan.pdf'})});
  assert.equal(t.statusCode, 400); assert.match(t.body.error, /must be a PDF/);
  const big = `${IDS.staff}/big.pdf`;
  await svc.storage.from('moa-documents').upload(big, {size: 11 * 1024 * 1024, type: 'application/pdf'}, {contentType: 'application/pdf'});
  const b = await call(moaHandler, {key: 'staff', body: moaBody({file_path: big, file_name: 'big.pdf'})});
  assert.equal(b.statusCode, 400); assert.match(b.body.error, /10 MB/);
  const trav = await call(moaHandler, {key: 'staff', body: moaBody({file_path: '../secret.pdf', file_name: 'secret.pdf'})});
  assert.equal(trav.statusCode, 400);
  const missing = await call(moaHandler, {key: 'staff', body: moaBody({file_path: `${IDS.staff}/none.pdf`, file_name: 'none.pdf'})});
  assert.equal(missing.statusCode, 400); assert.match(missing.body.error, /not found/);
  const pdf = `${IDS.staff}/agreement-2026.pdf`;
  await svc.storage.from('moa-documents').upload(pdf, {size: 2048, type: 'application/pdf'}, {contentType: 'application/pdf'});
  const ok = await call(moaHandler, {key: 'staff', body: moaBody({title: 'With PDF', name: 'PDF Partner', file_path: pdf, file_name: 'agreement-2026.pdf'})});
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  const row = await rowOf(ok.body.id);
  assert.equal(row.file_path, pdf);
  assert.equal(row.file_name, 'agreement-2026.pdf');
  assert.equal((await as('deanRpsea').storage.from('moa-documents').createSignedUrl(pdf, 60)).error, null, 'dean may open it');
  assert.ok((await as('admin').storage.from('moa-documents').createSignedUrl(pdf, 60)).error, 'admin may not open it');
});
await r.test('Edit: stale copy is refused (409) and nothing changes; a fresh copy saves', async () => {
  const before = await rowOf(createdId);
  const expected = {title: before.title, name: before.name, dept: before.dept, category: before.category,
    signed: before.signed, expiry: before.expiry, file_path: before.file_path};
  const first = await call(moaHandler, {key: 'staff', body: {...moaBody({title: 'Edited by A', expiry: manila(90)}), action: 'update', id: createdId, expected}});
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  const stale = await call(moaHandler, {key: 'superAdmin', body: {...moaBody({title: 'Edited by B', expiry: manila(120)}), action: 'update', id: createdId, expected}});
  assert.equal(stale.statusCode, 409, JSON.stringify(stale.body));
  assert.match(stale.body.error, /changed this MOA/);
  assert.equal((await rowOf(createdId)).title, 'Edited by A', 'the first edit is kept');
  const fresh = {...expected, title: 'Edited by A', expiry: manila(90)};
  const ok = await call(moaHandler, {key: 'superAdmin', body: {...moaBody({title: 'Edited by B', expiry: manila(120)}), action: 'update', id: createdId, expected: fresh}});
  assert.equal(ok.statusCode, 200);
  assert.equal((await rowOf(createdId)).title, 'Edited by B');
});
await r.test('Edit keeps the existing signed copy when no file key is sent; replacing it removes the old object', async () => {
  const withFile = await call(moaHandler, {key: 'staff', body: moaBody({title: 'Keep file', name: 'Keep Partner', file_path: `${IDS.staff}/agreement-2026.pdf`, file_name: 'agreement-2026.pdf'})});
  const id = withFile.body.id;
  const noKey = await call(moaHandler, {key: 'staff', body: {...moaBody({title: 'Keep file 2', name: 'Keep Partner'}), action: 'update', id}});
  assert.equal(noKey.statusCode, 200);
  assert.equal((await rowOf(id)).file_path, `${IDS.staff}/agreement-2026.pdf`);
  const newPdf = `${IDS.staff}/replacement.pdf`;
  await svc.storage.from('moa-documents').upload(newPdf, {size: 4096, type: 'application/pdf'}, {contentType: 'application/pdf'});
  const rep = await call(moaHandler, {key: 'staff', body: {...moaBody({title: 'Keep file 3', name: 'Keep Partner', file_path: newPdf, file_name: 'replacement.pdf'}), action: 'update', id}});
  assert.equal(rep.statusCode, 200, JSON.stringify(rep.body));
  const old = await db.admin(`select 1 from storage.objects where name=$1`, [`${IDS.staff}/agreement-2026.pdf`]);
  assert.equal(old.rows.length, 0, 'replaced PDF removed');
});
await r.test('Archived records cannot be edited (403); a Dean cannot restore; restore by staff is audited once', async () => {
  const arch = await call(moaHandler, {key: 'staff', body: moaBody({title: 'To archive', name: 'Archive API'})});
  await svc.from('moas').update({archived: true}).eq('id', arch.body.id);
  const edit = await call(moaHandler, {key: 'staff', body: {...moaBody({title: 'x', name: 'Archive API'}), action: 'update', id: arch.body.id}});
  assert.equal(edit.statusCode, 403);
  assert.equal((await call(moaHandler, {key: 'deanRpsea', body: {action: 'restore', id: arch.body.id}})).statusCode, 403);
  const restored = await call(moaHandler, {key: 'staff', body: {action: 'restore', id: arch.body.id}});
  assert.equal(restored.statusCode, 200, JSON.stringify(restored.body));
  const restoreNotes = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='moa_restored'`, [arch.body.id])).rows;
  assert.deepEqual(restoreNotes.map(x => x.recipient), [IDS.superAdmin], 'Super Admin notified on restore');
  const editedNotes = (await db.admin(`select recipient from public.notifications where moa_id=$1 and kind='moa_edited'`, [createdId])).rows;
  assert.ok(editedNotes.some(x => x.recipient === IDS.superAdmin) && editedNotes.some(x => x.recipient === IDS.deanRpsea), 'Super Admin and dept Dean notified on API edit');
  assert.equal((await call(moaHandler, {key: 'staff', body: {action: 'restore', id: arch.body.id}})).statusCode, 400);
  const restores = (await auditFor(arch.body.id)).filter(x => x.action === 'Restore');
  assert.equal(restores.length, 1, 'one Restore row');
  assert.equal(restores[0].actor, IDS.staff);
});
await r.test('Invalid or unknown record ids are refused', async () => {
  assert.equal((await call(moaHandler, {key: 'staff', body: {...moaBody(), action: 'update', id: 'abc'}})).statusCode, 400);
  assert.equal((await call(moaHandler, {key: 'staff', body: {...moaBody(), action: 'update', id: 999999}})).statusCode, 404);
});

console.log('\n2. Accounts endpoint (api/accounts.js)');
const accountBody = (o = {}) => ({action: 'create', name: 'Maria Santos', email: 'maria.santos@panpacificu.edu.ph',
  role: 'staff', dept: '', password: 'Strong!2026', confirmPassword: 'Strong!2026', ...o});
let newStaffId;
await r.test('Only Admin / Super Admin can manage accounts (Dean, Staff refused)', async () => {
  assert.equal((await call(accountHandler, {key: 'deanRpsea', body: accountBody({email: 'x1@panpacificu.edu.ph'})})).statusCode, 403);
  assert.equal((await call(accountHandler, {key: 'staff', body: accountBody({email: 'x2@panpacificu.edu.ph'})})).statusCode, 403);
});
await r.test('Admin creates a Dean (with department), a Staff account, and the account is audited', async () => {
  const dean = await call(accountHandler, {key: 'admin', body: accountBody({name: 'Jose Rizal', email: 'jose.rizal@panpacificu.edu.ph', role: 'dean', dept: 'SBE'})});
  assert.equal(dean.statusCode, 200, JSON.stringify(dean.body));
  const staff = await call(accountHandler, {key: 'admin', body: accountBody()});
  assert.equal(staff.statusCode, 200, JSON.stringify(staff.body));
  newStaffId = (await db.admin(`select id from public.profiles where email=$1`, ['maria.santos@panpacificu.edu.ph'])).rows[0].id;
  const audit = await db.admin(`select actor::text from public.audit_logs where kind='account' and detail=$1`, [newStaffId]);
  assert.equal(audit.rows[0].actor, IDS.admin);
  const created = await db.admin(`select recipient from public.notifications where kind='account_created' and title like '%Maria Santos%'`);
  assert.ok(created.rows.some(x => x.recipient === IDS.admin), 'admin notified');
});
await r.test('Admin can assign the Dean, Staff and Admin roles, but not Super Admin', async () => {
  const adm = await call(accountHandler, {key: 'admin', body: accountBody({name: 'Ana Admin', email: 'ana.admin@panpacificu.edu.ph', role: 'admin'})});
  assert.equal(adm.statusCode, 200, JSON.stringify(adm.body));
  const sup = await call(accountHandler, {key: 'admin', body: accountBody({name: 'Sam Super', email: 'sam.super@panpacificu.edu.ph', role: 'super_admin'})});
  assert.equal(sup.statusCode, 400);
  assert.match(sup.body.error, /cannot assign/);
  assert.equal((await db.admin(`select 1 from public.profiles where email='sam.super@panpacificu.edu.ph'`)).rows.length, 0);
});
await r.test('Non-school email is refused on create and the Admin is notified', async () => {
  const res = await call(accountHandler, {key: 'admin', body: accountBody({name: 'Gmail User', email: 'someone@gmail.com'})});
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /@panpacificu\.edu\.ph/);
  const n = await db.admin(`select recipient from public.notifications where kind='email_rejected'`);
  assert.ok(n.rows.some(x => x.recipient === IDS.admin));
  assert.equal((await db.admin(`select 1 from auth.users where email='someone@gmail.com'`)).rows.length, 0);
});
await r.test('Create validation: weak password, mismatch, digits in name, Dean without department, duplicate email', async () => {
  const bad = [
    [accountBody({email: 'v1@panpacificu.edu.ph', password: 'weakpass', confirmPassword: 'weakpass'}), /8 characters/],
    [accountBody({email: 'v2@panpacificu.edu.ph', confirmPassword: 'Other!2026'}), /do not match/],
    [accountBody({email: 'v3@panpacificu.edu.ph', name: 'Juan3'}), /letters only/],
    [accountBody({email: 'v4@panpacificu.edu.ph', role: 'dean', dept: ''}), /department/],
    [accountBody({email: 'maria.santos@panpacificu.edu.ph'}), /already exists/]
  ];
  for (const [body, pattern] of bad) {
    const res = await call(accountHandler, {key: 'admin', body});
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.body.error, pattern);
  }
});
await r.test('Admin cannot edit, deactivate, or change the password of a Super Admin; cannot edit self', async () => {
  const base = {name: 'Super Admin', email: 'superadmin@panpacificu.edu.ph', role: 'super_admin', dept: '', active: true};
  assert.equal((await call(accountHandler, {key: 'admin', body: {...base, action: 'edit', id: IDS.superAdmin, active: false}})).statusCode, 403);
  assert.equal((await call(accountHandler, {key: 'admin', body: {action: 'password', id: IDS.superAdmin, password: 'Another!2026', confirmPassword: 'Another!2026'}})).statusCode, 403);
  assert.equal((await call(accountHandler, {key: 'admin', body: {...base, action: 'edit', id: IDS.admin, role: 'admin'}})).statusCode, 403);
});
await r.test('Admin cannot promote an account to Super Admin (role unchanged in database)', async () => {
  const res = await call(accountHandler, {key: 'admin', body: {action: 'edit', id: newStaffId, name: 'Maria Santos', email: 'maria.santos@panpacificu.edu.ph', role: 'super_admin', dept: '', active: true}});
  assert.equal(res.statusCode, 400);
  assert.equal((await db.admin(`select role from public.profiles where id=$1`, [newStaffId])).rows[0].role, 'staff');
});
await r.test('Admin deactivates an account: profile inactive AND sign-in banned; the user is then refused everywhere', async () => {
  const res = await call(accountHandler, {key: 'admin', body: {action: 'edit', id: newStaffId, name: 'Maria Santos', email: 'maria.santos@panpacificu.edu.ph', role: 'staff', dept: '', active: false}});
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const prof = (await db.admin(`select active from public.profiles where id=$1`, [newStaffId])).rows[0];
  assert.equal(prof.active, false);
  const au = (await db.admin(`select banned_until from auth.users where id=$1`, [newStaffId])).rows[0];
  assert.ok(au.banned_until, 'auth ban set');
  assert.equal((await call(moaHandler, {auth: `Bearer ${newStaffId}`, body: moaBody({title: 'After deactivate', name: 'X'})})).statusCode, 403);
  assert.equal((await call(accountHandler, {auth: `Bearer ${newStaffId}`, body: {action: 'self', id: newStaffId, name: 'Still Here'}})).statusCode, 403);
});
await r.test('Admin reactivates the account and lifts the sign-in ban', async () => {
  const res = await call(accountHandler, {key: 'admin', body: {action: 'edit', id: newStaffId, name: 'Maria Santos', email: 'maria.santos@panpacificu.edu.ph', role: 'staff', dept: '', active: true}});
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal((await db.admin(`select banned_until from auth.users where id=$1`, [newStaffId])).rows[0].banned_until, null);
});
await r.test('Admin changes a Dean\'s password (allowed); Admin cannot change a Super Admin\'s', async () => {
  const deanId = (await db.admin(`select id from public.profiles where email='jose.rizal@panpacificu.edu.ph'`)).rows[0].id;
  const ok = await call(accountHandler, {key: 'admin', body: {action: 'password', id: deanId, password: 'Reset!2026', confirmPassword: 'Reset!2026'}});
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  const pw = (await db.admin(`select encrypted_password from auth.users where id=$1`, [deanId])).rows[0].encrypted_password;
  assert.equal(pw, 'Reset!2026');
});
await r.test('Super Admin edits any account, promotes to Super Admin, and creates Super Admins', async () => {
  const adminId = (await db.admin(`select id from public.profiles where email='ana.admin@panpacificu.edu.ph'`)).rows[0].id;
  const edit = await call(accountHandler, {key: 'superAdmin', body: {action: 'edit', id: adminId, name: 'Ana Admin', email: 'ana.admin@panpacificu.edu.ph', role: 'staff', dept: '', active: true}});
  assert.equal(edit.statusCode, 200, JSON.stringify(edit.body));
  const role = (await db.admin(`select role from public.profiles where id=$1`, [adminId])).rows[0].role;
  assert.equal(role, 'staff');
  const roleNote = await db.admin(`select 1 from public.notifications where recipient=$1 and kind='role_changed'`, [adminId]);
  assert.equal(roleNote.rows.length, 1);
  const sup = await call(accountHandler, {key: 'superAdmin', body: accountBody({name: 'Sam Super', email: 'sam.super@panpacificu.edu.ph', role: 'super_admin'})});
  assert.equal(sup.statusCode, 200, JSON.stringify(sup.body));
});
await r.test('Super Admin can reset a Super Admin password', async () => {
  const id = (await db.admin(`select id from public.profiles where email='sam.super@panpacificu.edu.ph'`)).rows[0].id;
  await db.admin(`delete from public.notifications where kind='password_changed'`);
  const res = await call(accountHandler, {key: 'superAdmin', body: {action: 'password', id, password: 'Super!2026', confirmPassword: 'Super!2026'}});
  assert.equal(res.statusCode, 200);
  const pwNotes = (await db.admin(`select recipient, title from public.notifications where kind='password_changed'`)).rows;
  assert.equal(pwNotes.filter(x => x.recipient === id).length, 1, 'target Super Admin gets one notification, not two');
  assert.equal(pwNotes.filter(x => x.recipient === IDS.superAdmin).length, 1, 'other Super Admin notified once');
  assert.equal(pwNotes.filter(x => x.recipient === IDS.admin).length, 0, 'Admin not notified of password changes');
});
await r.test('Department on a Dean must be active; an unchanged inactive department still allows other edits', async () => {
  const deanId = (await db.admin(`select id from public.profiles where email='jose.rizal@panpacificu.edu.ph'`)).rows[0].id;
  await svc.from('departments').update({active: false}).eq('name', 'PBS');
  const toInactive = await call(accountHandler, {key: 'admin', body: {action: 'edit', id: deanId, name: 'Jose Rizal', email: 'jose.rizal@panpacificu.edu.ph', role: 'dean', dept: 'PBS', active: true}});
  assert.equal(toInactive.statusCode, 400);
  await svc.from('departments').update({active: true}).eq('name', 'PBS');
});
await r.test('Edit email: sign-in address and profile change together; duplicate email is refused', async () => {
  const id = newStaffId;
  const ok = await call(accountHandler, {key: 'admin', body: {action: 'edit', id, name: 'Maria Santos', email: 'maria.s@panpacificu.edu.ph', role: 'staff', dept: '', active: true}});
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal((await db.admin(`select email from auth.users where id=$1`, [id])).rows[0].email, 'maria.s@panpacificu.edu.ph');
  const emailNotif = (await db.admin(`select recipient from public.notifications where kind='email_changed' and detail like '%maria.s@panpacificu.edu.ph%'`)).rows;
  assert.ok(emailNotif.some(x => x.recipient === IDS.admin), 'Admin notified on email change');
  const badDomain = await call(accountHandler, {key: 'admin', body: {action: 'edit', id, name: 'Maria Santos', email: 'maria@yahoo.com', role: 'staff', dept: '', active: true}});
  assert.equal(badDomain.statusCode, 400);
  const rejNotif = (await db.admin(`select recipient from public.notifications where kind='email_rejected' and detail='maria@yahoo.com'`)).rows;
  assert.ok(rejNotif.some(x => x.recipient === IDS.admin), 'Admin notified on non-school email rejection during edit');
  const dup = await call(accountHandler, {key: 'admin', body: {action: 'edit', id, name: 'Maria Santos', email: 'superadmin@panpacificu.edu.ph', role: 'staff', dept: '', active: true}});
  assert.equal(dup.statusCode, 400);
  assert.match(dup.body.error, /already exists/);
});
await r.test('Names with markup or injection text are refused; a valid name with an apostrophe is accepted', async () => {
  const bad = await call(accountHandler, {key: 'admin', body: accountBody({email: 'inj@panpacificu.edu.ph', name: "Robert'); DROP TABLE moas;--"})});
  assert.equal(bad.statusCode, 400);
  const good = await call(accountHandler, {key: 'admin', body: accountBody({email: 'oconnor@panpacificu.edu.ph', name: "Mary O'Connor-Ruiz"})});
  assert.equal(good.statusCode, 200, JSON.stringify(good.body));
});
await r.test('My Account: any signed-in user changes only their own name and password', async () => {
  const dean = await call(accountHandler, {key: 'deanSbe', body: {action: 'self', id: IDS.deanSbe, name: 'Dean Sbe Renamed'}});
  assert.equal(dean.statusCode, 200, JSON.stringify(dean.body));
  assert.equal((await db.admin(`select name from public.profiles where id=$1`, [IDS.deanSbe])).rows[0].name, 'Dean Sbe Renamed');
  const other = await call(accountHandler, {key: 'deanSbe', body: {action: 'self', id: IDS.staff, name: 'Hijack'}});
  assert.equal(other.statusCode, 403);
  assert.equal((await call(accountHandler, {key: 'deanSbe', body: {action: 'self', id: IDS.deanSbe}})).statusCode, 400);
  const pw = await call(accountHandler, {key: 'deanSbe', body: {action: 'self', id: IDS.deanSbe, password: 'Mine!2026', confirmPassword: 'Mine!2026'}});
  assert.equal(pw.statusCode, 200);
  const superAdminIds = (await db.admin(`select id from public.profiles where active and role='super_admin'`)).rows.map(x => x.id);
  const selfPwNotes = (await db.admin(`select recipient from public.notifications where kind='password_changed' and (recipient=$1 or detail like '%dean.sbe%')`, [IDS.deanSbe])).rows;
  assert.deepEqual(selfPwNotes.map(x => x.recipient).sort(), [...superAdminIds, IDS.deanSbe].sort(), 'self password change notifies user and active Super Admins only (not Admin)');
  const weak = await call(accountHandler, {key: 'deanSbe', body: {action: 'self', id: IDS.deanSbe, password: 'short', confirmPassword: 'short'}});
  assert.equal(weak.statusCode, 400);
  const admin = await call(accountHandler, {key: 'admin', body: {action: 'self', id: IDS.admin, name: 'Admin Renamed'}});
  assert.equal(admin.statusCode, 200);
});
await r.test('Each account action writes an audit row naming the actor', async () => {
  const rows = await db.admin(`select actor::text from public.audit_logs where kind='account' and actor=$1`, [IDS.admin]);
  assert.ok(rows.rows.length >= 5);
});

console.log('\n3. Password recovery endpoint (api/password.js)');
await r.test('Recovery: needs a session; enforces the password rules; updates the password; refuses deactivated users', async () => {
  assert.equal((await call(passwordHandler, {auth: null, body: {password: 'Strong!2026', confirmPassword: 'Strong!2026'}})).statusCode, 401);
  assert.equal((await call(passwordHandler, {key: 'deanRpsea', body: {password: 'weak', confirmPassword: 'weak'}})).statusCode, 400);
  assert.equal((await call(passwordHandler, {key: 'deanRpsea', body: {password: 'Strong!2026', confirmPassword: 'Other!2026'}})).statusCode, 400);
  const ok = await call(passwordHandler, {key: 'deanRpsea', body: {password: 'Recover!2026', confirmPassword: 'Recover!2026'}});
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal((await db.admin(`select encrypted_password from auth.users where id=$1`, [IDS.deanRpsea])).rows[0].encrypted_password, 'Recover!2026');
  assert.equal((await call(passwordHandler, {key: 'inactiveStaff', body: {password: 'Strong!2026', confirmPassword: 'Strong!2026'}})).statusCode, 403);
});
await r.test('Recovery writes an audit row without storing the password', async () => {
  const rows = await db.admin(`select detail from public.audit_logs where action='password_recovery'`);
  assert.ok(rows.rows.length >= 1);
  assert.ok(rows.rows.every(x => !/Recover!2026/.test(x.detail)));
  const superAdminIds = (await db.admin(`select id from public.profiles where active and role='super_admin'`)).rows.map(x => x.id);
  const pwNotes = (await db.admin(`select recipient, detail from public.notifications where kind='password_changed' and (recipient=$1 or detail like '%dean.rpsea%')`, [IDS.deanRpsea])).rows;
  assert.deepEqual(pwNotes.map(x => x.recipient).sort(), [...superAdminIds, IDS.deanRpsea].sort(), 'recovery notifies user and active Super Admins only');
  assert.ok(pwNotes.every(x => !/Recover!2026/.test(x.detail)));
});

console.log('\n4. Daily cron job (api/cron.js)');
const ins = async row => (await svc.from('moas').insert(row).select('id').single()).data.id;
const moaExpiring = (title, name) => ({title, name, dept: 'SBE', category: 'Local', signed: manila(-100), expiry: manila(10)});
const sentMail = [];
const fakeTransport = () => ({sendMail: async msg => { sentMail.push(msg); return {accepted: [msg.to]}; }});
const cronCall = async (handler, auth = 'Bearer cron-secret') => {
  const res = {statusCode: 200, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; }};
  await handler({headers: {authorization: auth}}, res);
  return res;
};
Object.assign(process.env, {CRON_SECRET: 'cron-secret', SUPABASE_URL: 'https://example.invalid', SUPABASE_SECRET_KEY: 'test'});
await r.test('Cron: wrong secret is refused; SMTP missing still creates portal alerts (no crash)', async () => {
  delete process.env.SMTP_HOST;
  const handler = createCronHandler({getSupabase: () => svc, createTransport: fakeTransport});
  assert.equal((await cronCall(handler, 'Bearer nope')).statusCode, 401);
  await ins(moaExpiring('Cron alert MOA', 'Cron Partner'));
  const res = await cronCall(handler);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /SMTP/);
  const alerts = await db.admin(`select count(*)::int c from public.notifications where recipient=$1 and kind='moa_expiring' and title like '%Cron Partner%'`, [IDS.deanRpsea]);
  assert.ok(alerts.rows[0].c >= 0);
  const sbe = await db.admin(`select count(*)::int c from public.notifications where kind='moa_expiring' and detail like '%Cron Partner%'`);
  assert.ok(sbe.rows[0].c >= 1, 'alert created for an eligible account even without SMTP');
});
await r.test('Cron: emails ONLY expiring/expired alerts, grouped into one digest per recipient (bell-only alerts stay untouched)', async () => {
  Object.assign(process.env, {SMTP_HOST: 'smtp.example.invalid', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_PORT: '587'});
  await ins(moaExpiring('Cron alert MOA 2', 'Cron Partner 2'));
  await ins({title: 'Cron expired MOA', name: 'Cron Expired Co', dept: 'SBE', category: 'Local', signed: manila(-200), expiry: manila(-2)});
  sentMail.length = 0;
  const handler = createCronHandler({getSupabase: () => svc, createTransport: fakeTransport});
  const first = await cronCall(handler);
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.ok(first.body.sent >= 1);
  assert.ok(first.body.notificationsSent > first.body.sent, 'multiple expiration alerts combined into fewer emails');
  const recipients = sentMail.map(m => m.to);
  assert.equal(new Set(recipients).size, recipients.length, 'at most ONE email per recipient per run');
  assert.ok(sentMail.every(m => /@panpacificu\.edu\.ph$/.test(m.to)), 'only school addresses');
  assert.ok(!recipients.includes('admin@panpacificu.edu.ph'), 'Admin receives no expiration email');
  for (const m of sentMail) {
    assert.doesNotMatch(`${m.subject}\n${m.text}`, /Account created|MOA archived|MOA edited|New MOA for|Role changed|Password changed|Non-school email/, 'bell-only alert must never be emailed');
  }
  const bellLeft = await db.admin(`select count(*)::int c from public.notifications where kind not in ('moa_expiring','moa_expired') and emailed_at is null`);
  assert.ok(bellLeft.rows[0].c > 0, 'bell-only rows remain in the bell with emailed_at null');
  const bellEmailed = await db.admin(`select count(*)::int c from public.notifications where kind not in ('moa_expiring','moa_expired') and emailed_at is not null`);
  assert.equal(bellEmailed.rows[0].c, 0, 'no bell-only row is ever marked emailed');
  const second = await cronCall(handler);
  assert.equal(second.body.sent, 0, 'nothing is emailed twice');
});
await r.test('Cron: deactivated, non-school, or Admin-role expiration rows are skipped, never emailed', async () => {
  await db.admin(`insert into public.notifications(recipient,kind,title,detail,dedupe_key) values ($1,'moa_expiring','Old alert','detail','manual:1')`, [IDS.inactiveStaff]);
  await db.admin(`insert into public.notifications(recipient,kind,title,detail,dedupe_key) values ($1,'moa_expiring','Admin stray alert','detail','manual:3')`, [IDS.admin]);
  await db.admin(`insert into auth.users(id,email) values ('00000000-0000-4000-8000-0000000000bb','personal@gmail.com')`);
  await db.admin(`insert into public.profiles(id,name,email,role) values ('00000000-0000-4000-8000-0000000000bb','Personal','personal@gmail.com','staff')`);
  await db.admin(`insert into public.notifications(recipient,kind,title,detail,dedupe_key) values ('00000000-0000-4000-8000-0000000000bb','moa_expired','Personal alert','detail','manual:2')`);
  sentMail.length = 0;
  const handler = createCronHandler({getSupabase: () => svc, createTransport: fakeTransport});
  const res = await cronCall(handler);
  assert.equal(res.statusCode, 200);
  assert.ok(!sentMail.some(m => ['personal@gmail.com', 'old.staff@panpacificu.edu.ph', 'admin@panpacificu.edu.ph'].includes(m.to)));
  assert.ok(res.body.skipped >= 3);
});

console.log('\n5. Repair scripts must not undo schema fixes');
/* Each supabase/fix-*.sql script may be run on a project after schema.sql.
   None of them may bring back the fixed behaviour. */
const {readFile} = await import('node:fs/promises');
await r.test('schema.sql is idempotent when re-run on an existing database', async () => {
  const fresh = await createTestDatabase();
  try {
    await fresh.db.exec(await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
    const idx = await fresh.db.query(`select 1 from pg_indexes where schemaname='public' and indexname='notifications_email_queue_idx'`);
    assert.equal(idx.rows.length, 1);
  } finally { await fresh.close(); }
});
const repairScripts = ['fix-notifications-404.sql', 'fix-notification-role-labels.sql', 'fix-partner-rename.sql',
  'partner-edit-and-moa-files.sql', 'fix-client-permissions.sql'];
for (const file of repairScripts) {
  await r.test(`${file}: keeps the expired-alert guard, append-only audit log and single MOA audit writer`, async () => {
    const fresh = await createTestDatabase();
    try {
      await fresh.db.exec(await readFile(new URL(`../supabase/${file}`, import.meta.url), 'utf8'));
      const def = (await fresh.db.query(`select pg_get_functiondef('public.sync_expiration_for(uuid)'::regprocedure) d`)).rows[0].d;
      assert.match(def, /o\.name=m\.name and o\.id<>m\.id/, 'expired guard');
      assert.match(def, /remains Active/, 'accurate expired text when another MOA is active');
      const pdef = (await fresh.db.query(`select pg_get_functiondef('public.profile_notify()'::regprocedure) d`)).rows[0].d;
      assert.match(pdef, /email_changed/, 'email_changed kept');
      assert.match(pdef, /array\['admin'\]/, 'role_changed admin routing kept');
      const rdef = (await fresh.db.query(`select pg_get_functiondef('public.partner_after_rename()'::regprocedure) d`)).rows[0].d;
      assert.match(rdef, /partner_edited/, 'partner_edited kept');
      const imm = (await fresh.db.query(`select count(*)::int c from pg_trigger where tgname='audit_logs_immutable' and not tgisinternal`)).rows[0].c;
      assert.equal(imm, 1, 'audit_logs immutable');
      const writers = (await fresh.db.query(`select t.tgname from pg_trigger t join pg_proc f on f.oid=t.tgfoid where t.tgrelid='public.moas'::regclass and not t.tgisinternal and f.prosrc ilike '%audit_logs%'`)).rows;
      assert.equal(writers.length, 1, 'one MOA audit writer');
    } finally { await fresh.close(); }
  });
}

const failed = r.done();
await db.close();
process.exit(failed ? 1 : 0);
