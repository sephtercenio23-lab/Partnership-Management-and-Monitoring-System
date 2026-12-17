import assert from 'node:assert/strict';
import {createHandler, EMAIL_NOTIFICATION_KINDS, MAX_ITEMS_PER_SECTION} from '../api/cron.js';

Object.assign(process.env, {
  CRON_SECRET: 'test-secret',
  SUPABASE_URL: 'https://example.invalid',
  SUPABASE_SECRET_KEY: 'test',
  SMTP_HOST: 'smtp.example.invalid',
  SMTP_USER: 'user',
  SMTP_PASS: 'pass'
});

const defaultRow = {id: 1, kind: 'moa_expiring', title: 'MOA expiring soon: Alpha', detail: 'Partner Alpha (SOC) · expires on 2027-01-10.', recipient: 'user-id'};
const defaultProfile = {id: 'user-id', name: 'Staff Director', email: 'person@panpacificu.edu.ph', role: 'staff', active: true};

async function run({
  auth = 'Bearer test-secret',
  rows = [defaultRow],
  profiles = [defaultProfile],
  mailError,
  failOnRecipient,
  markError,
  accepted,
  ignoreKindFilter = false
} = {}) {
  const markedIds = [], messages = [], queriedKinds = [];
  let closed = false;
  const db = {
    rpc: async () => ({error: null}),
    from(table) {
      if (table === 'profiles') {
        return {
          select: () => ({
            in: async (_col, ids) => ({
              data: profiles.filter(p => ids.includes(p.id)),
              error: null
            })
          })
        };
      }
      const state = {kinds: null, gtId: 0, limit: 500};
      const q = {
        select() { return q; },
        in(_col, vals) { state.kinds = vals; queriedKinds.push(vals); return q; },
        is() { return q; },
        order() { return q; },
        gt(_col, val) { state.gtId = val; return q; },
        limit(n) { state.limit = n; return q; },
        then(resolve, reject) {
          const filtered = rows
            .filter(r => r.id > state.gtId && (ignoreKindFilter || !state.kinds || state.kinds.includes(r.kind)))
            .slice(0, state.limit);
          return Promise.resolve({data: filtered, error: null}).then(resolve, reject);
        },
        update(values) {
          return {
            in: async (_col, ids) => {
              if (markError) return {error: {message: 'database unavailable'}};
              assert.ok(values.emailed_at);
              markedIds.push(...ids);
              return {error: null};
            }
          };
        }
      };
      return q;
    }
  };
  const handler = createHandler({
    getSupabase: () => db,
    createTransport: () => ({
      sendMail: async msg => {
        messages.push(msg);
        if (mailError || (failOnRecipient && msg.to === failOnRecipient)) throw Error('SMTP unavailable');
        return {accepted: accepted ?? [msg.to]};
      },
      close() { closed = true; }
    })
  });
  const res = {statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; }};
  await handler({headers: {authorization: auth}}, res);
  return {res, markedIds, messages, queriedKinds, closed};
}

assert.deepEqual(EMAIL_NOTIFICATION_KINDS, ['moa_expiring', 'moa_expired']);

/* 1. Auth & single expiring alert. */
let r = await run({auth: 'wrong'});
assert.equal(r.res.statusCode, 401);
assert.equal(r.messages.length, 0);

r = await run();
assert.equal(r.res.statusCode, 200);
assert.equal(r.res.body.sent, 1);
assert.equal(r.res.body.notificationsSent, 1);
assert.equal(r.res.body.skipped, 0);
assert.deepEqual(r.markedIds, [1]);
assert.deepEqual(r.queriedKinds[0], ['moa_expiring', 'moa_expired']);
assert.equal(r.messages[0].to, 'person@panpacificu.edu.ph');
assert.equal(r.messages[0].subject, 'MOA expiring soon: Alpha');
assert.equal(r.closed, true);

/* 2. Bell-only notifications are never emailed or marked as emailed. */
const bellOnlyKinds = [
  'moa_added', 'moa_edited', 'partner_edited', 'partner_inactive', 'partner_reactivated',
  'moa_inactive', 'moa_archived', 'moa_restored', 'setting_changed',
  'account_created', 'account_deactivated', 'email_rejected', 'failed_logins',
  'email_changed', 'role_changed', 'password_changed'
];
const bellRows = bellOnlyKinds.map((kind, i) => ({id: i + 1, kind, title: `Bell ${kind}`, detail: 'Bell only', recipient: 'user-id'}));
r = await run({rows: bellRows});
assert.equal(r.res.body.sent, 0);
assert.equal(r.res.body.notificationsSent, 0);
assert.equal(r.messages.length, 0);
assert.equal(r.markedIds.length, 0);

/* Defense in depth: even if the DB query returned a bell-only row, cron ignores it. */
r = await run({rows: bellRows, ignoreKindFilter: true});
assert.equal(r.res.body.sent, 0);
assert.equal(r.messages.length, 0);
assert.equal(r.markedIds.length, 0);

/* 3. Multiple alerts for the same recipient are combined into ONE digest email,
      never blasted as separate emails all at once. */
r = await run({
  rows: [
    {id: 10, kind: 'moa_expiring', title: 'MOA expiring soon: A & <B>', detail: 'Partner A', recipient: 'u1'},
    {id: 11, kind: 'moa_expired', title: 'MOA expired: C', detail: 'Partner C is now Inactive.', recipient: 'u1'},
    {id: 12, kind: 'moa_expiring', title: 'MOA expiring soon: D', detail: 'Partner D', recipient: 'u1'},
    {id: 13, kind: 'moa_archived', title: 'MOA archived: E', detail: 'Must stay bell only', recipient: 'u1'},
    {id: 14, kind: 'moa_expiring', title: 'MOA expiring soon: F', detail: 'Partner F', recipient: 'u2'},
    {id: 15, kind: 'moa_expiring', title: 'MOA expiring soon: G', detail: 'Partner G', recipient: 'u2'}
  ],
  profiles: [
    {id: 'u1', name: 'Super <Admin>', email: 'sa@panpacificu.edu.ph', role: 'super_admin', active: true},
    {id: 'u2', name: 'Dean SOC', email: 'dean@panpacificu.edu.ph', role: 'dean', active: true}
  ]
});
assert.equal(r.res.statusCode, 200);
assert.equal(r.res.body.sent, 2, 'exactly 1 email per recipient');
assert.equal(r.res.body.notificationsSent, 5, '5 expiration alerts included across 2 emails');
assert.equal(r.messages.length, 2);
assert.deepEqual(r.markedIds.sort((a, b) => a - b), [10, 11, 12, 14, 15], 'archived row 13 untouched');
assert.equal(r.messages[0].subject, 'Partnership Portal: 1 expired, 2 expiring soon');
assert.match(r.messages[0].html, /A &amp; &lt;B&gt;/, 'HTML escaped');
assert.match(r.messages[0].html, /Super &lt;Admin&gt;/, 'recipient name HTML escaped');
assert.doesNotMatch(r.messages[0].html, /MOA archived/, 'bell-only alert excluded');
assert.match(r.messages[0].text, /Expired agreements \(1\)/);
assert.match(r.messages[0].text, /Expiring soon \(2\)/);
assert.equal(r.messages[1].subject, 'Partnership Portal: 2 agreements expiring soon');

/* 4. Large backlog for one recipient still sends 1 email, caps displayed items
      per section, and marks all rows as emailed (chunked). */
const many = Array.from({length: MAX_ITEMS_PER_SECTION + 210}, (_, i) => ({
  id: i + 1,
  kind: 'moa_expired',
  title: `MOA expired: Item ${i + 1}`,
  detail: `Partner ${i + 1}`,
  recipient: 'user-id'
}));
r = await run({rows: many});
assert.equal(r.res.statusCode, 200);
assert.equal(r.res.body.sent, 1);
assert.equal(r.res.body.notificationsSent, many.length);
assert.equal(r.markedIds.length, many.length);
assert.equal(r.messages[0].subject, `Partnership Portal: ${many.length} expired agreements`);
assert.match(r.messages[0].html, /and 210 more/);
assert.match(r.messages[0].text, /\.\.\.and 210 more/);

/* 5. SMTP error, empty accepted, mark error, partial failure leaves later rows unmarked. */
r = await run({mailError: true});
assert.equal(r.res.statusCode, 502);
assert.equal(r.markedIds.length, 0);

r = await run({accepted: []});
assert.equal(r.res.statusCode, 502);
assert.equal(r.markedIds.length, 0);

r = await run({
  rows: [
    {id: 1, kind: 'moa_expiring', title: 'A', detail: 'A', recipient: 'u1'},
    {id: 2, kind: 'moa_expiring', title: 'B', detail: 'B', recipient: 'u2'}
  ],
  profiles: [
    {id: 'u1', name: 'One', email: 'one@panpacificu.edu.ph', role: 'staff', active: true},
    {id: 'u2', name: 'Two', email: 'two@panpacificu.edu.ph', role: 'staff', active: true}
  ],
  failOnRecipient: 'two@panpacificu.edu.ph'
});
assert.equal(r.res.statusCode, 502);
assert.equal(r.res.body.sent, 1);
assert.deepEqual(r.markedIds, [1], 'first recipient marked, failed second recipient left for retry');

r = await run({markError: true});
assert.equal(r.res.statusCode, 500);
assert.match(r.res.body.error, /may be sent again/);

/* 6. Inactive, non-school, and Admin-role recipients are skipped and marked processed. */
r = await run({profiles: [{...defaultProfile, active: false}]});
assert.equal(r.res.body.skipped, 1);
assert.equal(r.messages.length, 0);
assert.deepEqual(r.markedIds, [1]);

r = await run({profiles: [{...defaultProfile, email: 'outside@gmail.com'}]});
assert.equal(r.res.body.skipped, 1);
assert.equal(r.messages.length, 0);

r = await run({profiles: [{...defaultProfile, role: 'admin'}]});
assert.equal(r.res.body.skipped, 1);
assert.equal(r.messages.length, 0);

r = await run({profiles: [{...defaultProfile, active: false}], markError: true});
assert.equal(r.res.statusCode, 500);

console.log('Notification cron tests passed (mock SMTP and database)');
