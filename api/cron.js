import {serverSupabase} from '../lib/server-supabase.js';
import {EMAIL_NOTIFICATION_KINDS} from '../lib/server-common.js';
import nodemailer from 'nodemailer';

/* ============================================================================
   Daily notification email job (Vercel Cron).
   1. Creates any missing expiration notifications for every eligible account
      (the browser bell does the same on sign-in, so the job is a backstop).
   2. Emails ONLY unsent expiration alerts (moa_expiring, moa_expired). All
      other notification kinds stay strictly in the in-app bell.
   3. Combines all unsent expiration alerts for each recipient into ONE single
      daily summary email so a recipient never receives a burst of individual
      emails all at once.

   Supabase's Auth SMTP setting cannot send these custom messages, so this job
   connects to the same SMTP server directly using SMTP_* variables.
   ============================================================================ */
export {EMAIL_NOTIFICATION_KINDS};
export const EMAIL_NOTIFICATION_ROLES = ['dean', 'staff', 'super_admin'];
export const MAX_ITEMS_PER_SECTION = 50;

const EMAIL_KIND_SET = new Set(EMAIL_NOTIFICATION_KINDS);
const EMAIL_ROLE_SET = new Set(EMAIL_NOTIFICATION_ROLES);
const SCHOOL_EMAIL = /^[A-Za-z0-9._%+-]+@panpacificu\.edu\.ph$/i;
const PAGE_SIZE = 500;
const MAX_ROWS = 5000;
const UPDATE_CHUNK_SIZE = 200;

const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const cleanSubject = s => String(s || 'Partnership Portal notification').replace(/[\r\n]+/g, ' ').trim().slice(0, 180);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const portalUrl = () => {
  const configured = process.env.PARTNERSHIP_PORTAL_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!configured) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(configured) ? configured : `https://${configured}`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch { return null; }
};

function renderSectionHtml(heading, color, items) {
  if (!items.length) return '';
  const shown = items.slice(0, MAX_ITEMS_PER_SECTION);
  const extra = items.length - shown.length;
  const rows = shown.map(n => {
    const detail = String(n.detail || '').trim();
    return `<li style="margin:0 0 8px"><strong>${esc(n.title)}</strong>${detail ? `<br><span style="color:#475569">${esc(detail)}</span>` : ''}</li>`;
  }).join('');
  const more = extra > 0
    ? `<p style="color:#475569;font-size:13px">…and ${extra} more. Sign in to the Partnership Portal to view all.</p>`
    : '';
  return `<h3 style="color:${color};margin:20px 0 8px;font-size:16px">${esc(heading)} (${items.length})</h3><ul style="padding-left:20px;margin:0">${rows}</ul>${more}`;
}

function renderSectionText(heading, items) {
  if (!items.length) return '';
  const shown = items.slice(0, MAX_ITEMS_PER_SECTION);
  const extra = items.length - shown.length;
  const lines = shown.map(n => {
    const detail = String(n.detail || '').trim();
    return detail ? `- ${n.title}\n  ${detail}` : `- ${n.title}`;
  });
  if (extra > 0) lines.push(`...and ${extra} more. Sign in to the Partnership Portal to view all.`);
  return `${heading} (${items.length}):\n${lines.join('\n')}`;
}

export function buildEmail({name, items, link}) {
  const greetingName = String(name || '').trim();
  const greeting = greetingName ? `Hello ${greetingName},` : 'Hello,';
  const footerNote = 'Email alerts are sent only for expiring or expired agreements. All other notifications appear in the portal bell.';

  if (items.length === 1) {
    const n = items[0];
    const subject = cleanSubject(n.title);
    const detail = String(n.detail || '').trim();
    const html = `<div style="font-family:Arial,sans-serif;color:#1e293b;line-height:1.5">` +
      `<h2 style="color:#1b4557;margin:0 0 12px">${esc(n.title)}</h2>` +
      `<p>${esc(greeting)}</p>` +
      (detail ? `<p>${esc(detail)}</p>` : '') +
      `<p>Sign in to the Partnership Portal to review this notification${link ? `.<br><a href="${esc(link)}">Open Partnership Portal</a>` : '.'}</p>` +
      `<p style="color:#64748b;font-size:12px;margin-top:20px">${esc(footerNote)}</p></div>`;
    const text = [
      n.title,
      '',
      greeting,
      detail ? `\n${detail}` : '',
      `\nSign in to the Partnership Portal to review this notification${link ? `:\n${link}` : '.'}`,
      `\n${footerNote}`
    ].join('\n').replace(/\n{3,}/g, '\n\n');
    return {subject, html, text};
  }

  const expired = items.filter(n => n.kind === 'moa_expired');
  const expiring = items.filter(n => n.kind === 'moa_expiring');
  const parts = [];
  if (expired.length) parts.push(`${expired.length} expired`);
  if (expiring.length) parts.push(`${expiring.length} expiring soon`);
  const subject = cleanSubject(
    parts.length === 2
      ? `Partnership Portal: ${parts.join(', ')}`
      : expired.length
        ? `Partnership Portal: ${plural(expired.length, 'expired agreement')}`
        : `Partnership Portal: ${plural(expiring.length, 'agreement')} expiring soon`
  );
  const intro = `Here is your daily summary of ${plural(items.length, 'new agreement expiration alert')}.`;
  const digestNote = 'This single daily summary combines your new expiration alerts so they are not sent one by one. All other notifications appear in the portal bell.';
  const html = `<div style="font-family:Arial,sans-serif;color:#1e293b;line-height:1.5">` +
    `<h2 style="color:#1b4557;margin:0 0 12px">Partnership Portal — Expiration Summary</h2>` +
    `<p>${esc(greeting)}</p>` +
    `<p>${esc(intro)}</p>` +
    renderSectionHtml('Expired agreements', '#c0392b', expired) +
    renderSectionHtml('Expiring soon', '#b45309', expiring) +
    `<p style="margin-top:20px">Sign in to the Partnership Portal to review these alerts${link ? `.<br><a href="${esc(link)}">Open Partnership Portal</a>` : '.'}</p>` +
    `<p style="color:#64748b;font-size:12px;margin-top:20px">${esc(digestNote)}</p></div>`;
  const sections = [
    renderSectionText('Expired agreements', expired),
    renderSectionText('Expiring soon', expiring)
  ].filter(Boolean).join('\n\n');
  const text = [
    'Partnership Portal — Expiration Summary',
    '',
    greeting,
    '',
    intro,
    '',
    sections,
    '',
    `Sign in to the Partnership Portal to review these alerts${link ? `:\n${link}` : '.'}`,
    '',
    digestNote
  ].join('\n');
  return {subject, html, text};
}

async function fetchPendingEmailNotifications(s) {
  const rows = [];
  let lastId = 0;
  while (rows.length < MAX_ROWS) {
    let q = s.from('notifications')
      .select('id,kind,title,detail,recipient')
      .in('kind', EMAIL_NOTIFICATION_KINDS)
      .is('emailed_at', null)
      .order('id')
      .limit(Math.min(PAGE_SIZE, MAX_ROWS - rows.length));
    if (lastId > 0) q = q.gt('id', lastId);
    const {data: batch, error} = await q;
    if (error) throw error;
    if (!batch?.length) break;
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    const tailId = Number(batch[batch.length - 1].id);
    if (!Number.isFinite(tailId) || tailId <= lastId) break;
    lastId = tailId;
  }
  return rows;
}

async function markEmailed(s, ids, stamp) {
  for (let i = 0; i < ids.length; i += UPDATE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + UPDATE_CHUNK_SIZE);
    const {error} = await s.from('notifications').update({emailed_at: stamp}).in('id', chunk);
    if (error) throw error;
  }
}

export function createHandler({getSupabase = serverSupabase, createTransport = nodemailer.createTransport} = {}) {
  return async function handler(req, res) {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(500).json({error: 'CRON_SECRET is not configured'});
    if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({error: 'Unauthorized'});
    if (!process.env.SUPABASE_URL || !(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY))
      return res.status(500).json({error: 'Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) in Vercel.'});

    /* Alerts are created first, so the bell shows them even when email is not
       configured yet. Only the email step below depends on SMTP. */
    let s;
    try {
      s = getSupabase();
      const sync = await s.rpc('sync_all_expiration_notifications');
      if (sync.error) throw sync.error;
    } catch (e) { return res.status(500).json({error: e.message || 'Notification job failed'}); }

    const host = process.env.SMTP_HOST, user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
    const port = Number(process.env.SMTP_PORT || 587);
    if (!host || !user || !pass || !Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(503).json({
        error: 'SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASS are required. Portal alerts were created, but no email was sent.',
        alertsCreated: true
      });
    }
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
    const from = process.env.SMTP_FROM || user;
    const transporter = createTransport({host, port, secure, auth: {user, pass}});
    try {
      const rows = (await fetchPendingEmailNotifications(s))
        .filter(r => EMAIL_KIND_SET.has(r.kind));
      if (!rows.length) return res.json({ok: true, sent: 0, skipped: 0, notificationsSent: 0});

      const byRecipient = new Map();
      for (const n of rows) {
        let list = byRecipient.get(n.recipient);
        if (!list) { list = []; byRecipient.set(n.recipient, list); }
        list.push(n);
      }

      const recipientIds = [...byRecipient.keys()];
      const profiles = [];
      for (let i = 0; i < recipientIds.length; i += UPDATE_CHUNK_SIZE) {
        const chunk = recipientIds.slice(i, i + UPDATE_CHUNK_SIZE);
        const {data, error: pErr} = await s.from('profiles')
          .select('id,email,name,role,active')
          .in('id', chunk);
        if (pErr) throw pErr;
        if (data?.length) profiles.push(...data);
      }
      const byId = new Map(profiles.map(p => [p.id, p]));

      const link = portalUrl();
      let sent = 0, skipped = 0, notificationsSent = 0;

      for (const [recipientId, items] of byRecipient) {
        const p = byId.get(recipientId);
        const itemIds = items.map(n => n.id);
        /* Deactivated, non-school, or ineligible-role (e.g. Admin) recipients are
           marked as processed so the job does not retry them forever. Their
           in-app alert remains on the bell. */
        const eligible = !!p?.active && SCHOOL_EMAIL.test(p.email) && EMAIL_ROLE_SET.has(p.role);
        if (!eligible) {
          await markEmailed(s, itemIds, new Date().toISOString());
          skipped += items.length;
          continue;
        }
        const {subject, html, text} = buildEmail({name: p.name, items, link});
        try {
          const result = await transporter.sendMail({from, to: p.email, subject, html, text});
          if (!result?.accepted?.length) throw Error('SMTP server did not accept the recipient');
        } catch (e) {
          return res.status(502).json({
            error: 'SMTP server rejected a message',
            detail: String(e.message || e).slice(0, 500),
            sent,
            skipped,
            notificationsSent
          });
        }
        sent++;
        notificationsSent += items.length;
        try {
          await markEmailed(s, itemIds, new Date().toISOString());
        } catch (markError) {
          throw Error('Email accepted but could not mark notification as emailed; it may be sent again: ' + markError.message);
        }
      }
      return res.json({ok: true, sent, skipped, notificationsSent});
    } catch (e) {
      return res.status(500).json({error: e.message || 'Notification job failed'});
    } finally {
      if (typeof transporter?.close === 'function') transporter.close();
    }
  };
}

export default createHandler();
