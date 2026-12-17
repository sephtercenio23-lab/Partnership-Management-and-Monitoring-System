/* Helpers shared by the Vercel API functions in api/. Kept outside api/ so
   Vercel does not publish this file as its own endpoint. */

/* The one password policy used by account creation, admin resets, My Account
   and the recovery screen. The browser repeats it for UX only. */
export const PW_RE = /^(?=.*[A-Z])(?=.*[^A-Za-z0-9]).{8,}$/;
export const PW_MSG = 'Password needs at least 8 characters, 1 uppercase letter and 1 special character.';

export function bad(message) {
  const e = Error(message);
  e.status = 400;
  return e;
}

/* Trim, collapse whitespace and strip control characters / angle brackets so
   stored text cannot carry markup into another user's page. */
export const clean = v => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().replace(/\s+/g, ' ');

export function bearerToken(req) {
  return req.headers?.authorization?.match(/^Bearer (.+)$/)?.[1] || null;
}

export function parseBody(req) {
  return typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
}

/* A missing column / relation / function means the Supabase project never got
   the current schema; a 42501 means the grants are missing. Both become an
   instruction the operator can act on instead of a bare 400. */
const SCHEMA_DRIFT = /42703|42P01|42883|PGRST20[2-5]|does not exist|Could not find the (table|function)|has no field/i;
const PERMISSION_DENIED = /42501|permission denied for (table|relation|schema|sequence|function)/i;
const SCHEMA_HINT = 'The Supabase database is missing part of the current schema, so this action cannot run. Open Supabase -> SQL Editor, paste the whole contents of supabase/schema.sql and press Run (it is safe to run again), then reload the site and retry.';
const PERMISSION_HINT = 'The Supabase database is missing the privileges the server needs. Open Supabase -> SQL Editor, paste the whole contents of supabase/schema.sql and press Run (it is safe to run again), then reload the site and retry.';

export function actionableError(e) {
  const msg = String(e?.message || e || '');
  const text = `${e?.code || ''} ${msg}`;
  let hint = '';
  if (SCHEMA_DRIFT.test(text)) hint = SCHEMA_HINT;
  else if (PERMISSION_DENIED.test(text)) hint = PERMISSION_HINT;
  if (!hint) return null;
  const x = Error(hint);
  x.status = 500;
  x.detail = msg;
  return x;
}

/* Send the most useful error to the browser. Database messages raised on purpose
   (P0001 from our triggers) are shown as they are. */
export function sendError(res, e) {
  const x = actionableError(e) || e;
  return res.status(x.status || 400).json({error: x.message || 'Request failed', detail: x.detail || undefined});
}

/* Only agreement expiration alerts are emailed; every other notification is
   delivered strictly to the in-app bell. */
export const EMAIL_NOTIFICATION_KINDS = ['moa_expiring', 'moa_expired'];

/* Best-effort in-app notification helpers shared by account/password endpoints.
   A notification failure must never abort the account or password change. */
export async function notifyUsers(s, ids, row) {
  try {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length) return;
    await s.from('notifications').insert(unique.map(id => ({recipient: id, ...row})));
  } catch (ignore) {}
}

export async function adminRecipients(s, includeAdmins = true) {
  try {
    const {data} = await s.from('profiles').select('id,role').eq('active', true);
    return (data || [])
      .filter(p => p.role === 'super_admin' || (includeAdmins && p.role === 'admin'))
      .map(p => p.id);
  } catch (ignore) {
    return [];
  }
}

export async function notifyPasswordChanged(s, {userId, name, email, selfDetail, adminDetail}) {
  await notifyUsers(s, [userId], {
    kind: 'password_changed',
    title: 'Your password was changed',
    detail: selfDetail
  });
  const superAdmins = (await adminRecipients(s, false)).filter(pid => pid !== userId);
  await notifyUsers(s, superAdmins, {
    kind: 'password_changed',
    title: 'Password changed: ' + (name || email || 'account'),
    detail: adminDetail || email || ''
  });
}
