import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');
const [app,css,moas,accounts,password,migration,readme]=await Promise.all([
  read('public/app.js'),read('public/style.css'),read('api/moas.js'),
  read('api/accounts.js'),read('api/password.js'),
  read('supabase/partner-edit-and-moa-files.sql'),read('README.md')
]);

/* Dashboard: 3 + 3, token colours, 36px section rhythm, one column <=640px. */
assert.match(css,/grid-template-columns:repeat\(3,1fr\)/);
assert.match(css,/@media\(max-width:640px\)\{\.stats\{grid-template-columns:1fr\}\}/);
assert.doesNotMatch(css,/\.stats\{grid-template-columns:1fr 1fr\}/);
for(const [token,colour] of [
  ['--stat-total','#1E3A8A'],['--stat-active','#2E7D32'],['--stat-inactive','#C0392B'],
  ['--stat-local','#0EA5E9'],['--stat-international','#7C3AED'],['--stat-expiring','#F59E0B']
])assert.match(css,new RegExp(`${token}:${colour}`));
assert.match(css,/\.dashboard-section\{margin-top:36px\}/);
assert.match(app,/class="dashboard-section"/);

/* MOA bug, files and View modal. */
/* One shared definition: date-utils.js is the only copy; moas.js imports and re-exports it. */
assert.match(moas,/import \{isDate, ?todayPH\} from .\.\.\/public\/date-utils\.js./);
assert.match(moas,/export \{isDate, ?todayPH\}/);
assert.match(moas,/export async function validateAttachment\(/);
assert.match(app,/import \{isDate,todayPH\} from '\.\/date-utils\.js'/);
assert.match(app,/payload\.file_path=path/);
assert.match(app,/Choose a PDF only to replace it; leave empty to keep it/);
assert.match(app,/No signed copy uploaded\./);
assert.match(app,/iframe id="pdfPreview"/);
assert.match(app,/Open in new tab/);
assert.match(app,/>Download</);
assert.match(app,/createSignedUrl\(r\.file_path,60\*60,\{download:name\}\)/);
assert.match(app,/options\(\['Active','Inactive','Expiring soon'\],filter\.status\)/);
assert.match(app,/filter\.status==='Expiring soon'\?r\.expiring:r\.status===filter\.status/);

/* Excel replaces CSV and only filtered rows are passed to the workbook. */
assert.doesNotMatch(app,/Export CSV|id="csv"|partnership-report\.csv/);
assert.match(app,/id="excel">Export Excel/);
assert.match(app,/createMoaWorkbook\(ExcelJS,visible\(\)\)/);
assert.match(app,/reportFileName\(todayPH\(\)\)/);
assert.match(readme,/Excel and print actions/);
assert.doesNotMatch(readme,/CSV/);

/* Password confirmation on every set/change/reset flow. */
assert.match(app,/passwordSet\('change'/);
assert.match(app,/passwordSet\('forgot'/);
assert.match(app,/passwordSet\('acct'/);
assert.match(app,/data-pw-rule="match"/);
assert.match(app,/Passwords match/);
assert.match(app,/PW_MATCH_MSG/);
assert.match(app,/\/api\/password/);
assert.match(accounts,/export function validatePasswordConfirmation\(/);
assert.match(password,/export function validatePasswordChange\(/);
assert.match(app,/modalEl\.querySelectorAll\('\[data-password-field\]'\)\.forEach/);

/* Partner edit: permission in UI and in database policy/RPC. */
assert.match(app,/data-partner-edit=/);
assert.match(app,/rename_partner/);
assert.match(app,/canEdit=edit\(\)/);
assert.match(migration,/create policy partner_edit/);
assert.match(migration,/grant update on public\.partners to authenticated/);
assert.match(migration,/create or replace function public\.rename_partner/);
assert.match(migration,/create trigger partner_rename_moas/);
assert.match(migration,/file_replace/);
assert.match(migration,/file_remove/);
assert.match(migration,/allowed_mime_types=array\['application\/pdf'\]/);

console.log('UI, export, password and database contract checks passed');
