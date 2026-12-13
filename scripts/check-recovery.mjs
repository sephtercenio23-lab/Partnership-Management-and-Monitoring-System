import assert from 'node:assert/strict';
import {access, readFile} from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const app = await readFile(new URL('public/app.js', root), 'utf8');

/* The custom SMTP endpoint returned 503 whenever Vercel SMTP was unavailable.
   Recovery now uses Supabase Auth's own mail service and email template. */
assert.doesNotMatch(app, /\/api\/forgot-password/, 'Recovery must not call the removed SMTP endpoint');
assert.match(app, /auth\.resetPasswordForEmail\(address\)/, 'Recovery must use Supabase Auth email');
assert.match(app, /auth\.verifyOtp\(\{email:addr,token,type:'recovery'\}\)/, 'Recovery must verify a recovery OTP');
await assert.rejects(access(new URL('api/forgot-password.js', root)), 'Remove the obsolete custom-SMTP endpoint');

/* Only one GoTrueClient may be constructed per page load. The normal app and
   the recovery page each get one client, in mutually exclusive startup branches. */
assert.equal([...app.matchAll(/\bcreateClient\(/g)].length, 2, 'Expected exactly two createClient call sites');
assert.match(app, /if\(new URLSearchParams\(location\.search\)\.has\('forgot-password'\)\)\{[\s\S]*?createClient\(/, 'Recovery client must be in the recovery branch');
assert.match(app, /\}else\{\s*s=createClient\(/, 'Workspace client must be in the other startup branch');
const forgotPage = app.slice(app.indexOf('function forgotPage('), app.indexOf('async function signOut('));
assert.doesNotMatch(forgotPage, /\bcreateClient\(/, 'forgotPage must reuse its startup client');

/* Supabase projects can configure 6-10 digit email OTPs. */
assert.match(app, /maxlength="10" pattern="\[0-9\]\{6,10\}"/, 'The code field must allow 6-10 digits');
assert.match(app, /\^\\d\{6,10\}\$/, 'The code validator must accept 6-10 digits');

console.log('Recovery flow checks passed');
