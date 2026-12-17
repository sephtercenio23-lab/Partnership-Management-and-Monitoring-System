# Database setup and troubleshooting

Everything in this folder is **SQL**. It is pasted into
**Supabase dashboard → SQL Editor**, never into a terminal.

## First-time setup (new Supabase project)

1. Create the project (do not reuse the scholarship project).
2. SQL Editor → paste the **whole** contents of `schema.sql` → **Run**.
   It creates the tables, RLS policies, triggers, storage bucket, status view
   and the table privileges the browser client needs. It is **idempotent**:
   running it twice keeps your data and repairs anything missing.
3. Authentication → Users → create your first user (confirmed email).
4. SQL Editor → run, with your real values:
   ```sql
   insert into public.profiles(id,name,email,role)
   values ('YOUR-USER-UUID','System Administrator','YOUR-EMAIL','super_admin');
   ```
5. Optional: run `seed-demo.sql` once for 150 fictional agreements.

## Upgrading an existing project for Edit partner and signed-copy previews

After deploying the current code, paste the whole contents of
`partner-edit-and-moa-files.sql` into SQL Editor → **Run**. It is idempotent and
keeps all existing rows. The upgrade adds `moas.file_name`, rebuilds
`moa_status`, adds the `rename_partner(text,text)` RPC, the partner-rename
trigger and the `partner_edit` RLS policy/grant, and repairs the private
`moa-documents` bucket and its read/add/replace/remove policies. Run `schema.sql` instead on a brand-new
project (it already contains all of these objects).

## Error: `permission denied for table profiles` (42501)

Two different situations produce this exact text:

**A. In the browser** — the site shows only the words *permission denied for
table profiles*, or the console shows a **403** on `/rest/v1/profiles`.
RLS policies choose **which rows** a user may see; they do **not** grant SQL
privileges on the table itself, so the `authenticated` role needs `GRANT`s.

**B. In the Create account dialog** — the red banner reads
`permission denied for table profiles` and the console shows
`POST /api/accounts → 400`. `POST /api/accounts` runs server-side with
`SUPABASE_SECRET_KEY`, which maps to Supabase's `service_role`.
`service_role` bypasses RLS but **not** ordinary SQL privileges, and an older
schema never granted it `INSERT` on `profiles` / `audit_logs`. The API therefore
fails before it can create anything — nothing is wrong with the form or the code.

Fix for both (takes 10 seconds): SQL Editor → paste all of
`fix-client-permissions.sql` → **Run** → reload the site. `schema.sql` already
contains the same grants, so running `schema.sql` again works too.

Afterwards the last query in either file prints a table where **every row shows
`can_select = true`**, and `api_can_insert` / `api_can_update` are `true` for the
tables the API writes (`profiles`, `audit_logs`, `moas`, `partners`) — that is
your confirmation.

The API now answers this case with a 500 whose message names
`fix-client-permissions.sql`, so the banner tells you what to run instead of
showing the raw Postgres text.

## Error: `This account has no profile` / `PGRST116`

The site says *This account has no profile* (console detail:
`Cannot coerce the result to a single JSON object`) and offers a **Copy SQL**
button.

Reason: your email/password login is valid, but `public.profiles` has no row for
that user id, so the portal cannot resolve your role. RLS intentionally forbids
creating profiles from the browser.

Fix: open the page, press **Copy SQL**, and run that statement in
**Supabase → SQL Editor**. Or run `add-first-admin.sql` from this folder and
replace `YOUR-EMAIL@pu.edu.ph` with your account's email. The script is
idempotent and also repairs a deactivated or downgraded profile. Its final
`select` lists every profile with `role`, `active` and `has_login`.

## Error: `syntax error at or near "npm"` (42601)

`npm run check` is a command for **your own computer's terminal**, not for the
SQL Editor, which only understands SQL. Run it locally in the repository root:

```bash
npm install
npm run check
```

## Error: `relation "public.profiles" does not exist` (42P01)

The schema was never installed. Run all of `schema.sql`.

## Console 404s / 400s for `sync_notifications` / `notifications` / `moa_status`
## and "I cannot create accounts"

Symptom (browser console):

```
POST https://<project>.supabase.co/rest/v1/rpc/sync_notifications  404 (Not Found)
GET  https://<project>.supabase.co/rest/v1/notifications?select=*  404 (Not Found)
POST https://<project>.supabase.co/rest/v1/rpc/sync_notifications  400 (Bad Request)
POST https://<project>-<slug>.vercel.app/api/accounts              400 (Bad Request)
[PU] Could not load notifications: record "prof" has no field "dept"
```

`404` = the table/function is missing. `400` with **`record "prof" has no
field "dept"`** = the `profiles.dept` column is missing, which is also what
makes **account creation fail**: `POST /api/accounts` loads the signed-in
admin's profile with `select('*')`, so the same missing column aborts the
request and the "Create account" dialog used to close with no visible reason.

These are database objects, not Vercel API routes. PostgREST answers **404**
when the table/function is missing from its schema cache — the deployed
Supabase project never received the current schema (or received an older one
from before notifications existed). Pushing code to GitHub / redeploying on
Vercel does **not** fix this; the database itself must be repaired.

Fix (2 minutes):

1. Supabase dashboard → **SQL Editor** → **New query**.
2. Paste the **whole** contents of `fix-notifications-404.sql` (this folder)
   → **Run**. It is idempotent and keeps all existing data. It creates the
   `notifications` table, the `sync_notifications()` /
   `mark_notifications_read()` / `sync_all_expiration_notifications()` RPCs,
   the RLS policy, the table/function privileges, and the `moa_status` view,
   then reloads the PostgREST schema cache (`notify pgrst, 'reload schema'`).
3. The last query prints a verification table — every row must show
   `exists = true` and `can_select = true`.
4. Reload the site (hard refresh: **Ctrl+Shift+R**). The 404s are gone and
   account creation works again.

If other objects are also missing (`partners`, `audit_logs`, `moa_status`,
triggers, …), run the whole `schema.sql` instead — it creates everything
and is equally safe to rerun.

Two client-side improvements make this state much less confusing:

- A missing-schema failure is cached for the session, so the same request is
  not retried on every sidebar navigation; one `[PU]` warning explains the fix
  instead of a wall of 404s.
- Errors raised while a dialog is open are shown **inside the dialog**. A toast
  sits below the modal overlay (`z-index` 3000 vs 4000), so before this change a
  failed "Create account" looked like the button did nothing.
- The API now answers schema drift with a 500 and an explanation naming the
  right repair file, instead of a bare 400 (`column profiles.dept does not
  exist`) that only appeared in the console. Missing privileges (42501) point at
  `fix-client-permissions.sql`; missing objects point at this file.

## Account creation API returns 403

The account endpoint checks the authenticated user's profile server-side. It
now distinguishes a missing profile, a deactivated account, and a non-admin
role. If the portal says Admin but the account action says the profile is
missing, make sure the site and API use the same Supabase project: Vercel's
`SUPABASE_URL` and server-only key (`SUPABASE_SECRET_KEY` or legacy
`SUPABASE_SERVICE_ROLE_KEY`) must match the project whose publishable/anon key
is configured for the browser. Do not paste the server-only key into frontend
code.

## Still 403 / empty screens?

* The signed-in account has no `profiles` row → run step 4 above.
* `active = false` on the profile → the app signs you out by design.
* Confirm the Vercel environment variables (`SUPABASE_URL`,
  `SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_ANON_KEY`, and
  `SUPABASE_SECRET_KEY` or `SUPABASE_SERVICE_ROLE_KEY`) and that the deployment
  points at the **same** Supabase project you edited.
* To check privileges as a signed-in user in SQL Editor:
  ```sql
  set role authenticated;
  select * from public.profiles limit 1;   -- must not raise 42501
  reset role;
  ```

## Account notification shows the raw role key (`staff`)

Symptom: the bell / Notifications page and the notification email read

```
Account created: Juan Dela Cruz
juan@panpacificu.edu.ph · staff
```

or, after a role change, `Your role is now staff.`

`staff` is the database key of the **Partnership Office Director / Authorized
Staff** role. The profile trigger `profile_notify()` used to write the raw key
into the notification text; the portal UI itself already shows the readable
role names.

Fix: Supabase dashboard → **SQL Editor** → paste the whole contents of
`fix-notification-role-labels.sql` → **Run**. The file is idempotent. It adds
`public.role_label(text)` (the same names as the `roles` map in
`public/app.js`), rebuilds `profile_notify()` to use it for account created /
deactivated / role changed notifications, rewrites the notifications already
stored with the raw key, and reloads the PostgREST schema cache. The final
query prints a verification table where every row must show `ok = true`.

Keeping the labels: if a role name ever changes, update the single `roles` map
in `public/app.js` **and** the `role_label()` case in the SQL files (and re-run
`fix-notification-role-labels.sql`). `npm test` (`scripts/test-role-labels.mjs`)
fails when the two drift apart.

## Upgrading notification rules and email filtering

Re-run the whole `supabase/schema.sql` file in Supabase → SQL Editor (safe to
run again; keeps all existing rows). It updates `sync_expiration_for()`,
`profile_notify()`, `moa_notify()`, `rename_partner()`,
`partner_after_rename()`, `rename_department()`, adds `settings_notify()` and
`dept_notify()` triggers, and creates the `notifications_email_queue_idx`
partial index for `moa_expiring` and `moa_expired` alerts. Only those two
expiration alert types are emailed by `api/cron.js` (grouped into one daily
summary email per recipient); all other notifications stay bell-only.

## Partner edit reports a missing database function

Run `fix-partner-rename.sql` in the SQL Editor of the **same project used by
Vercel**. It installs only the transactional rename RPC and its permissions,
without changing existing data or requiring the storage/view upgrade. Both
verification columns should be true; reload the app and retry. The full
`partner-edit-and-moa-files.sql` upgrade is still needed for signed-copy
previews and direct partner-update support. A deployment alone cannot install
SQL into an existing Supabase project.
