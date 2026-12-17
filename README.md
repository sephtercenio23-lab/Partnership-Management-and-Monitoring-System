# Panpacific University Partnership Management and Monitoring System

Vercel + Supabase full-stack starter. Static responsive HTML/CSS/JS, Supabase Auth/Postgres/private Storage and Vercel account administration API. No local mock data in production. Status and alerts are calculated at query time in Philippine time. Expiration alerts appear under the bell / Notifications page and are emailed to school addresses by the daily Vercel Cron job. PDF reports use browser Print / Save PDF.

## 1. Supabase setup
1. Create a NEW Supabase project at https://supabase.com/dashboard. Do not reuse the scholarship database.
2. In SQL Editor run `supabase/schema.sql` once, as the project database owner. Ensure it completes without errors. The file is idempotent, so it is also the repair script: re-running it keeps your data and restores any missing table privileges. Optionally run `supabase/seed-demo.sql` once for 150 fictional agreements.
3. In Authentication settings enable email/password and disable public signups. In Authentication > Users create your first user with a strong password and confirmed email. Copy the user's UUID.
4. In SQL Editor run the following after replacing the placeholders with the actual UUID and email (`supabase/add-first-admin.sql` does the same thing and also repairs broken profiles):
   ```sql
   insert into public.profiles(id,name,email,role) values ('YOUR-USER-UUID','System Administrator','YOUR-EMAIL','super_admin');
   ```
5. Copy the project URL, publishable key and server secret key from project settings. Legacy anon/service_role keys may also be used respectively. Never publish the secret key.

## 2. GitHub
Extract this ZIP. Upload the contents (not the outer directory) to a new private repository. Ensure `.gitignore` and `.env.example` are included. Do not upload actual credentials or MOA PDFs. Do not overwrite the scholarship repository.

## 3. Vercel
Import this GitHub repository in Vercel. Set framework to Other, root to repository root, no build command, output directory `public`, and install command `npm install`. The included `vercel.json` configures static hosting and a daily notification-email cron. Add `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (or legacy `SUPABASE_ANON_KEY`), and the server-only `SUPABASE_SECRET_KEY` (or legacy `SUPABASE_SERVICE_ROLE_KEY`) as Vercel environment variables. The server key must belong to the same Supabase project as `SUPABASE_URL` and must never be exposed in browser code. Add `CRON_SECRET`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` for notification emails; use the provider's SMTP credentials and verified sender address. `SMTP_SECURE` is optional (defaults to true only on port 465). These values can be the same as the custom SMTP configuration in Supabase Auth. Deploy. Set Supabase Authentication Site URL to your deployed Vercel URL, then create test accounts and verify both password recovery and a notification email. The client loads the pinned Supabase SDK from esm.sh; internet access is required.

## 3b. One account per role
With the server-only credentials in your environment, run:

```bash
SUPABASE_URL=https://YOUR-PROJECT.supabase.co \
SUPABASE_SECRET_KEY=YOUR_SERVER_ONLY_KEY \
npm run seed:accounts
```

`scripts/seed-accounts.mjs` creates (or repairs) `dean@panpacificu.edu.ph`,
`staff@panpacificu.edu.ph`, `admin@panpacificu.edu.ph` and
`superadmin@panpacificu.edu.ph`, assigns the Dean to the first department, and
prints the password for each account. Re-running it is safe; it resets those
test passwords so the printed credentials always work.

## 4. Branding
The official Panpacific University logo is installed. Files in `public/`:

| File | Purpose |
| --- | --- |
| `pu-logo.png` | Full logo (crest + wordmark), transparent background — documented brand asset |
| `pu-crest.png` | Square crest badge used in the app header/sidebar and the sign-in form lockup |
| `pu-crest-light.png` | White silhouette of the crest for the dark green sign-in panel (no white box needed) |
| `favicon.png` | 256×256 transparent-square tile built from the crest, used as favicon and Apple touch icon |

On the sign-in screen the logos are shown **as the bare image** — no white
rounded box, background, border, shadow or padding — next to the "Panpacific
University / Partnership Portal" text. The dark green panel uses the white
silhouette (`pu-crest-light.png`) so the crest stays readable.

If a logo file is missing the UI falls back to a gold **PU** tile, so nothing breaks.

**Colour scheme and navigation** are taken from the Scholarship portal front end
(https://github.com/sephtercenio23-lab/Scholarship-website) so the two systems look
like one product. The tokens live in the `:root` block of `public/style.css` and
match that repo exactly:

```css
--green:#38761d; --green-dark:#2c5c16; --heading:#1b4557; --text:#1c4587;
--bg:#f5f8f3; --card:#fff; --accent:#f4b183; --border:#e1e8dd;
--muted:#6b7a8f;  --danger:#c0392b;    --radius:10px;
```

Typography is **Poppins** (Google Fonts, needs internet; falls back to the
system UI font offline). The navigation bar is a clone of that project's
`css/sidebar.css`: fixed 260 px gradient sidebar (heading blue → dark green),
white logo tile, pill-shaped links with Tabler-style icons, the active link
filled green, a collapse toggle at 78 px, a bottom user chip with initials, and
the fixed 44 px mobile bar. Icons are inline SVG (no icon font needed). Do not
copy credentials from that repository — only its styling.

## 5. Validation rules (client, server and database)
| Rule | Where it is enforced |
| --- | --- |
| Only `@panpacificu.edu.ph` emails (trimmed, case-insensitive) | sign-in form, Forgot password, account forms → `api/accounts.js` |
| Password: 8+ characters, 1 uppercase, 1 special character, live rules and matching confirmation fields | new account, password reset, My Account change password; `api/accounts.js` and `api/password.js` re-check both values server-side |
| Sign-in shows only "Invalid email or password." | client |
| Numbers-only fields (`inputmode="numeric"`, non-digits stripped on type/paste), letters-only names (space, hyphen, apostrophe, period), alphanumeric names and addresses | client (inline red error + red border, submit disabled) and `api/moas.js` / `api/accounts.js` |
| MOA: title, partner, department, category, date signed required; expiration optional and never before the date signed; dates are `date` only | MOA form → `api/moas.js` → `moas_before()` trigger |
| Marking an MOA Inactive by hand requires a reason and a date | MOA dialog → `moa_before()` trigger |
| Status is never an input; it is computed from the Asia/Manila date when records are read (Active → Inactive after expiration; no expiration stays Active until marked Inactive) | `moa_status` view |
| Text is trimmed and stripped of control characters / angle brackets before saving | client `clean()` + both API endpoints |

`api/moas.js` is the server-side path for add/update MOA, so the checks are not
only in the browser. Accounts still go through `api/accounts.js`.

## 5b. Email setup: password recovery and notifications

### A. Configure password recovery

The recovery page uses Supabase Auth's mail service directly. **Before testing**,
open the Supabase project used by the portal:

1. Under Authentication → Email Templates → **Reset password**, replace the
   entire message body with the following HTML and save it. Do not include
   `{{ .ConfirmationURL }}`: the link and code share one single-use token,
   and mail security scanners can consume the link before the code is used.

   ```html
   <h2>Reset your password</h2>
   <p>Your Partnership Portal reset code is <strong>{{ .Token }}</strong>.</p>
   <p>Enter it on the Forgot password page. Do not share it with anyone.</p>
   <p>If you did not request a reset, ignore this email.</p>
   ```

2. Under Authentication → Providers → Email, leave **Email OTP Length** at its
   default or choose another supported length. The portal accepts Supabase's
   6–10 digit codes.
3. Keep your existing Supabase SMTP settings (configure custom SMTP if you
   have not already; Supabase's built-in mailer is heavily rate-limited).
   Request a fresh code in the portal and verify it before setting the
   password. The Vercel SMTP settings below are not used for recovery.

### B. Configure SMTP in Vercel for notifications

1. In Vercel, open the portal project → **Settings → Environment Variables**.
   Add these variables for the Production environment (add Preview too only if
   your previews use a separate test Supabase project):

   | Variable | Value |
   | --- | --- |
   | `SMTP_HOST` | Provider SMTP hostname |
   | `SMTP_PORT` | Provider SMTP port, commonly `587` or `465` |
   | `SMTP_USER` | Provider SMTP username |
   | `SMTP_PASS` | Provider SMTP password / app password |
   | `SMTP_FROM` | Verified sender, e.g. `Partnership Portal <notifications@yourdomain.edu.ph>` |
   | `SMTP_SECURE` | Optional: `true` for TLS on 465; otherwise leave unset for automatic mode |
   | `CRON_SECRET` | A long random secret; Vercel's scheduled request uses this bearer secret |

   The cron also requires the existing `SUPABASE_URL` and server-only
   `SUPABASE_SECRET_KEY` (or legacy `SUPABASE_SERVICE_ROLE_KEY`). Keep all
   SMTP and server keys out of frontend code and GitHub. You may reuse the
   SMTP values entered in Supabase, but enter them separately in Vercel.
2. Save the variables and redeploy so the serverless function receives them.
   `vercel.json` runs `/api/cron` daily at 01:00 UTC (09:00 in the
   Philippines). It creates missing expiration alerts, then emails **only**
   unsent `moa_expiring` and `moa_expired` alerts to eligible accounts (Deans
   for their own department, and Partnership Office Director / Authorized Staff
   and Super Admin for all departments). Multiple alerts for the same recipient
   are combined into **one single daily summary email** instead of sending a
   separate email per notification. All other notifications (new/edited/archived/
   restored/manually inactive MOAs, partner edits/status changes, account and
   security alerts, and settings changes) are **bell-only** and are never
   emailed. `emailed_at` prevents an expiration alert from being emailed again.
3. Verify delivery by creating a test expiration alert (for example, add a test
   MOA whose expiration date falls within the warning period), then check the
   next cron run in Vercel →
   **Deployments → Functions / Logs**. Vercel Cron may also be invoked
   manually from the Cron section. A successful response includes `sent`
   (emails sent), `notificationsSent` (alerts included) and `skipped` counts.
   If delivery fails, confirm the sender is verified and
   review the SMTP error in the function logs. A `sent: 0` response does not
   verify SMTP connectivity: it can mean there were no eligible queued alerts.
   Confirm `sent` is positive and check the recipient inbox (and spam folder).
   SMTP acceptance is not a guarantee of final delivery. If the job reports
   that marking an accepted email failed, resolve the database error; a retry
   may send that notification again.

The Forgot password flow is deliberately generic so its initial response does
not disclose whether an email is registered. Recovery codes expire according to
Supabase's configured OTP expiry. Administrators can still set a temporary
password immediately from **Accounts → Edit**.

Every new-password flow (change, forgot/reset, create and set/reset account
password) has **New password** and **Confirm password** fields, each with its own
show/hide **eye** button. The live rules checklist includes a "Passwords match"
indicator, submit stays disabled until both fields are valid, and the server
repeats both checks. Password fields are cleared when a modal closes; passwords
are never logged. There is no separate first-login or invite screen in this app.

## 6. Troubleshooting

| What you see | Cause | Fix |
| --- | --- | --- |
| `permission denied for table profiles` (42501) — in the browser (403 on `/rest/v1/profiles`) **or** in the Create account dialog (banner + `POST /api/accounts` 400) | RLS policies restrict rows but a role was never granted table privileges. The browser case means `authenticated` is missing GRANTs; the Create account case means `service_role` is, because the account API writes `profiles`/`audit_logs` server-side with `SUPABASE_SECRET_KEY` and `service_role` bypasses RLS but not SQL privileges | SQL Editor → run `supabase/fix-client-permissions.sql` (or re-run `schema.sql`). Both print a verification table where every row shows `can_select = true`, and `api_can_insert` / `api_can_update` are `true` for `profiles`, `audit_logs`, `moas`, `partners`. |
| `syntax error at or near "npm"` (42601) in the SQL Editor | `npm run check` is a local terminal command, not SQL | Run it on your computer in the repository root; the SQL Editor only accepts SQL. |
| `relation "public.profiles" does not exist` (42P01) | `schema.sql` was never run | Run all of `supabase/schema.sql`. |
| Console shows 404/400 for `sync_notifications` / `notifications` / `moa_status`, or **"Create account" does nothing** | The deployed Supabase database is missing schema objects — either the `notifications` table / `sync_notifications()` RPC, or the `profiles.dept` column (error `record "prof" has no field "dept"`, which also aborts `POST /api/accounts`). This is separate from the GitHub/Vercel code deployment: pushing code does not fix it | In Supabase → SQL Editor, run the whole `supabase/fix-notifications-404.sql` file, confirm the verification table shows `exists = true` / `can_select = true`, then hard-reload the app (Ctrl+Shift+R). If other objects are also missing, run the whole `supabase/schema.sql` instead. Both files are idempotent and preserve existing records. |
| Creating an account returns 403 even though the portal shows Admin | The account API cannot find an active Admin profile for the authenticated user in its configured Supabase project, or the profile belongs to another project | Confirm Vercel `SUPABASE_URL` and server-only key are from the same Supabase project used by `SUPABASE_PUBLISHABLE_KEY`; confirm the signed-in user's profile has `active = true` and role `admin` or `super_admin`. The API now returns a specific reason instead of a generic “Forbidden.” |
| Site shows "This account has no profile" (console: `PGRST116` / `Cannot coerce the result to a single JSON object`) | Signed-in user has no `profiles` row | Press **Copy SQL** on that page and run it in the SQL Editor, or run `supabase/add-first-admin.sql` with your email. |
| `POST /api/forgot-password` returns `503 (Service Unavailable)` on the Forgot password page | A stale deployment still has the removed custom-SMTP recovery endpoint | Deploy the latest commit. The current recovery page calls Supabase Auth directly and needs a Reset password template containing `{{ .Token }}`. |
| Console shows `Multiple GoTrueClient instances detected` on the recovery page | An old build created two Supabase clients in one page load | Deploy the latest commit. The recovery page and workspace now create one client in mutually exclusive startup branches. |

The page itself now explains these database errors on screen instead of showing a blank page, so you can always tell what is missing. See `supabase/README.md` for details.

**Upgrading an existing project:** after deploying this version, re-run
`supabase/schema.sql` once in Supabase → SQL Editor (it is idempotent and keeps
all existing records) so the updated notification triggers and indexes
(`moa_edited`, `partner_edited`, `partner_inactive` / `partner_reactivated` for
Deans, `moa_restored`, `setting_changed`, `email_changed`, `role_changed` for
Admins, accurate `moa_expired` wording, and the partial email-queue index) are
installed. If you also need to rewrite older stored notifications that showed
the raw role key `staff`, run `supabase/fix-notification-role-labels.sql` once
afterward. It
makes account notifications display the readable role name
(**Partnership Office Director / Authorized Staff**, not the raw key `staff`)
and repairs notifications that were already saved with the key. Then run
`supabase/partner-edit-and-moa-files.sql` once in Supabase → SQL Editor. It adds
the signed-copy file name, the `rename_partner()` RPC, the partner-edit RLS
policy/grant, storage replacement policies and the rebuilt `moa_status` view.
Then re-run `supabase/schema.sql` (idempotent) if other schema objects are old. It
makes the expiration date optional, adds `moas.marked_inactive`, `moas.title`,
`moas.inactive_reason`, `moas.inactive_date`, `profiles.dept`, the `partners`,
`notifications` and `login_attempts` tables, creates the `partners` seed from
the partner names already on MOA records, adds the notification triggers and
RPC helpers (`log_login()`, `sync_notifications()`, `mark_notifications_read()`,
`log_failed_login()`), and rebuilds the `moa_status` view so a record with no
expiration date stays Active until it is marked Inactive.

## 7. Test before using real data
Run `npm test` for JavaScript syntax and recovery-flow regression checks. Verify login, account deactivation, access restrictions using direct REST calls, all roles, file upload/download, renewal history, report export, archiving, date boundaries (expiry today remains active), a record with no expiration date (stays Active until marked Inactive), the forgot-password page and code verification form on 360 / 390 / 768 / 820 / 1024 / 1440 px widths, and that no page scrolls horizontally at 360 / 768 / 1024 / 1440 px. The partner dropdown reads `partners`; if that table is missing the form still lists the names already stored on MOA records. Review RLS and serverless account endpoint with your adviser. JavaScript syntax was checked during packaging; database execution, Vercel deployment and browser integration were not tested here. Account management changes name/role/status and resets password; email changes are not implemented. Departments can be added, not renamed/deleted. Account actions and audit writes are separate requests; production requires transactional/reconciliation controls, rate limiting and operational monitoring. Report logging covers Excel and print actions, not merely opening the report page. The client and server make a best-effort removal of an unused upload if a record save fails; the server removes the replaced PDF after a successful edit. Notifications are generated by database triggers/RPC and emailed by
`api/cron.js` through the configured SMTP server; without the SMTP environment
variables the portal bell still works but no notification email is sent. The
forgot-password page uses Supabase Auth email independently. The project is a functional implementation starter, not a security-certified production system. Back up data and obtain university approval before storing confidential agreements.
