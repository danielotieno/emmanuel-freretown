# Environments: Neon, Hyperdrive and Cloudflare

How to set up and maintain staging and production (issue #6, ADR 0002 and its amendments). These steps run in the technical lead's Neon and Cloudflare accounts (D40), so they need the account owner or an invited administrator. Nothing on this page should ever contain a password or connection string.

## Status

| # | Item | Status |
|---|---|---|
| 1 | Neon project `ack-production` (Postgres 18, 7-day restore) in AWS Frankfurt, account on Launch; one branch, `production` | Done 24 Nov 2026 (confirm the 7-day restore window in its settings) |
| 2 | Neon project `ack-nonprod` (Postgres 18) in AWS Frankfurt, default branch renamed `staging`, one branch per developer | Done 24 Nov 2026: `staging` and `dev-do` |
| 3 | Migrations applied as the owner; `ack_app` login created in each database | Done 24 Nov 2026: `dev-do`, `staging` and `production` (Postgres 18.7; `ack_app` verified on each; integration tests pass on `dev-do`) |
| 4 | Local development connects as `ack_app` | Done in the repo (`.env.example`, `wrangler.jsonc`) |
| 5 | Hyperdrive configs for staging and production, caching disabled; ids in `wrangler.jsonc` | Done 24 Nov 2026: `ack-staging` and `ack-production`, both connecting as `ack_app` with caching disabled; ids in `wrangler.jsonc` |
| 6 | Custom domains: apex, `admin.`, `staging.`, `admin-staging.` | Created by the first deploy (`backups-and-rollback.md`). Also turn on **Always Use HTTPS** for the zone (SSL/TLS → Edge Certificates); the live smoke test checks it |
| 7 | Cloudflare Access in front of `admin.` and `admin-staging.` | Done 24 Nov 2026: team `ack-emmanuel`; apps `ACK staff portal (production)` and `(staging)` with reusable policies `ACK staff (production)` and `(staging)`; One-time PIN only, instant auth, 24-hour sessions |
| 8 | Secrets in Cloudflare; local ones documented in `.dev.vars.example` | Example done; secrets added as each feature lands |
| 9 | Job queues `ack-jobs-staging` and `ack-jobs-production` (#10) | Done 24 Nov 2026: both created with `wrangler queues create`. A Worker bound to a missing queue fails to deploy, so a new environment needs its queue first |
| 10 | `CF_ACCESS_AUD` secret in staging and production (§5); first Super Administrator in each (§8) | Secrets done 26 Nov 2026: `BETTER_AUTH_SECRET` and `CF_ACCESS_AUD` set in staging and production. First Super Administrator: staging done 26 Nov 2026 (before the #17 deploy; signing in needs it); production to do after #17 is deployed |
| 11 | Cloudflare account on **Workers Paid** (ADR 0002, D60) | Done 28 Nov 2026 (go-live item 20). The plan is per account, so it covers both environments |

## The rules

- **Production and non-production never share a Neon project, and production is never branched into non-production.** A Neon branch copies all data, so a branch of production would put real members' religious affiliation in a less protected place (ADR 0002 amendment).
- **The app never connects as the owner.** Every environment has two kinds of connection:
  - **Owner** (`neondb_owner`, or `postgres` locally): runs migrations only. Its connection string is the `DATABASE_URL` used by `pnpm db:migrate` and, later, the deploy pipeline (#7).
  - **App login** (`ack_app`): a member of `app_runtime` that owns nothing (database-design.md §4). Hyperdrive and local development use this one, so a missing grant fails in development, not in production.
- Hyperdrive caching is **disabled** for every config. The registry must never serve a stale status or a stale "already voted".
- **A deliberate cache (#88):** the homepage's list of active HBCs (ids and names, no personal data) is held in Cloudflare's Cache API for 6 hours in each Cloudflare data centre, under `https://<host>/_cache/hbcs-active/v1`, so bot traffic doesn't keep Neon awake. Registration and the status check are never cached. After an administrator renames or retires an HBC, the homepage can show the old list for up to 6 hours. To refresh it everywhere, purge that URL in the Cloudflare dashboard (Caching → Configuration → Custom Purge), or deploy with the key's version bumped (`v1` → `v2` in `src/app/(public)/page.tsx`), or wait.
- **A second cache (#226):** whether online voting is open, coming or neither (one word, no personal data), which decides the homepage's band leading to `/vote` and, while voting is open, the header's Vote pill on every public page (#248), is held the same way under `https://<host>/_cache/online-voting/v1`, for a time that depends on the answer: "none" 6 hours (between elections, so public pages still let Neon sleep), "coming" 1 hour, "open" 5 minutes. So a new election's band can take up to 6 hours to appear after its nominations open, the open band up to 1 hour after voting opens (the coming band already leads to `/vote`), and the band goes up to 5 minutes after voting closes. `/vote` itself always reads the database, and the footer always links to it. To show a change at once, purge that URL as above.
- Connection strings and secrets live in Cloudflare, GitHub Actions secrets or a local `.env` / `.dev.vars`. Never in the repository, an issue or a chat.

## 1. Neon projects

Neon lives in the technical lead's personal Neon account (D40). A Neon account has **one plan for all its projects**, so production and non-production share it. The account is on **Launch** (D26): production needs its 7-day restore window and must never be paused by a monthly limit, and `ack-nonprod` sleeps when unused, so it costs cents. Both projects are billed by usage, with no monthly minimum, and the US$20 ceiling covers the whole account.

1. Project **`ack-production`**: Postgres **18**, region **AWS Europe Central 1 (Frankfurt)**. In its settings, set the restore window (history retention) to **7 days**. Its only branch is the default, **`production`**. Delete any other branch Neon creates. The only other branches it should ever have are the short-lived restore branches the deploy pipeline makes before a migration (#7).
2. Project **`ack-nonprod`**: Postgres 18, same region. Keep its restore window short (1 day is plenty) to keep its storage cost near zero.
3. In `ack-nonprod`, rename the default branch to **`staging`**. Create one branch per developer from it (for example `dev-<initials>`) and, on each developer branch, a second database named `ack_test` if you run the integration tests there. A local Postgres 18 is faster and recommended for them (README, "Running the integration tests locally"): the full suite takes minutes against a remote branch and seconds locally. "Reset from parent" refreshes a developer branch from staging. Nothing in this project is ever copied from production.

Notes:
- **The region can't be changed after a project is created.** If a project is in the wrong region, delete it (while it holds no real data) and create it again.
- Two separate projects, never two branches of one project. Branches share their project's credentials and console access, and a branch made from production copies real members' data.
- So the church doesn't depend on one person's login: share `ack-production` with a second account (a church email held by the Vicar) as a collaborator, and keep a note of who has access in the parish's records.

Use each database's **direct** connection string (the host without `-pooler`) for migrations and for Hyperdrive. Hyperdrive does its own pooling. Change `sslmode=require` in the copied string to **`sslmode=verify-full`**: the `pg` driver treats them the same today, but its next major version weakens `require` to encrypt without checking the server's certificate.

## 2. Migrate and create the app login

For each database (production, staging, each developer branch), on a trusted machine:

```bash
export DATABASE_URL='<owner connection string, direct endpoint>'   # paste, don't commit
pnpm db:migrate
APP_URL=$(pnpm -s db:app-login)   # creates ack_app, or rotates its password; prints the string once
```

`db:app-login` refuses to finish if the login would be a superuser, could create roles or databases, could replicate, bypasses row-level security, owns anything, belongs to any role other than `app_runtime`, or doesn't inherit `app_runtime`. When rotating, the message names what to fix, and no new password is saved. Neon roles belong to a branch, and a new branch copies its parent's roles and passwords. So run it on every branch, including right after creating a developer branch, so each branch has its own `ack_app` password.

For a developer branch or a local Postgres, paste `$APP_URL` into `.env` as `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.

## 3. Hyperdrive (staging and production)

With `APP_URL` from step 2 for that environment:

```bash
pnpm exec wrangler hyperdrive create ack-staging --connection-string="$APP_URL" --caching-disabled
pnpm exec wrangler hyperdrive create ack-production --connection-string="$APP_URL" --caching-disabled
```

Each returned id goes in `wrangler.jsonc`, under that environment's `hyperdrive` binding, in a pull request (both are there now). The ids are not secrets. Confirm caching is off with `pnpm exec wrangler hyperdrive get <id>`.

**Rotating the app password:** run step 2's `db:app-login` again, then `pnpm exec wrangler hyperdrive update <id> --connection-string="$APP_URL"`. The old password stops working immediately, so do it outside registration hours.

## 4. Domains

The `ackemmanuelfreretown.org` zone must be on Cloudflare in the church account. The four hostnames are already declared as Worker **custom domains** in `wrangler.jsonc`:

| Hostname | Environment |
|---|---|
| `ackemmanuelfreretown.org` | production, public |
| `admin.ackemmanuelfreretown.org` | production, staff |
| `staging.ackemmanuelfreretown.org` | staging, public |
| `admin-staging.ackemmanuelfreretown.org` | staging, staff (one level deep, so the free certificate covers it) |

The first deploy to each environment (#7) creates the DNS records and certificates. Remove any existing DNS record for those names first, or the deploy fails.

## 5. Cloudflare Access (staff hosts)

In Cloudflare Zero Trust → Access → Applications, add a **self-hosted** application for `admin.ackemmanuelfreretown.org` and another for `admin-staging.ackemmanuelfreretown.org`:

- Policy: **Allow**, with an explicit list of staff email addresses. Super Administrators keep the list current when staff change.
- Login method: one-time PIN by email, added under Zero Trust → Integrations → Identity providers. Don't select the built-in "Cloudflare" provider on the apps; staff don't have Cloudflare accounts.
- Keep the allow-lists as reusable policies (Access controls → Policies), one per environment, so a staff change is one edit. When someone leaves, also revoke their session under Team & Resources → Users.
- Session duration: 24 hours.

Access is a gate in front of the staff portal, not its security boundary. It also names the person: a staff member can sign in only to the staff account with the email address Access checked by one-time PIN (D59), so each staff account's email must be the one on the allow-list. Staff still sign in to the app with a password and a second factor, and authorisation stays in the modules and server actions (CLAUDE.md rule 1).

**The app checks Access's JWT too (#17).** Every staff page, action and auth endpoint verifies the `Cf-Access-Jwt-Assertion` header Access adds: signed by the team's current key, issued by `https://ack-emmanuel.cloudflareaccess.com`, for this environment's application, not expired. So a request that reaches the Worker without passing Access is still refused. It needs two settings per environment:

- `CF_ACCESS_TEAM_DOMAIN`: `ack-emmanuel.cloudflareaccess.com`, already in `wrangler.jsonc` `vars` for staging and production.
- `CF_ACCESS_AUD`: the application's **Application Audience (AUD) tag**, from Zero Trust → Access → Applications → the app → Overview (Basic information). It isn't secret; it's a Wrangler secret only so it can be set without a code change:

  ```bash
  pnpm exec wrangler secret put CF_ACCESS_AUD --env staging
  ```

  ```bash
  pnpm exec wrangler secret put CF_ACCESS_AUD --env production
  ```

Without both, staging and production refuse **every** staff request (the staff host answers 404), so set them before the first deploy that includes #17. Recreating an Access application gives it a new AUD tag; update the secret when that happens. Locally, with neither set, the check is skipped.

## 6. Secrets

Each feature adds its own secret when it lands; `.dev.vars.example` lists the expected names. For staging and production:

```bash
pnpm exec wrangler secret put BETTER_AUTH_SECRET --env staging
pnpm exec wrangler secret put BETTER_AUTH_SECRET --env production
```

Secrets in use:

| Name | Issue | What |
|---|---|---|
| `BETTER_AUTH_SECRET` | #17 | Staff sessions: signs cookies and encrypts authenticator secrets and backup codes. 32+ random characters. Changing it signs every staff member out and makes their authenticator apps unusable (each must be reset), so don't rotate it casually |
| `CF_ACCESS_AUD` | #17 | The Access application's AUD tag (§5). Staff requests are refused without it |
| `TURNSTILE_SECRET_KEY` | #13 | Turnstile server-side verification (the widget's secret key) |
| `RATE_LIMIT_SECRET` | #13 | HMAC key for rate-limit keys (phone numbers, IPs); 32+ random characters |
| `OTP_SECRET` | #15 | HMAC key for OTP codes and verification tokens; 32+ random characters. Changing it invalidates codes and tokens issued in the last few minutes, nothing else |
| `MOBILESASA_API_TOKEN` | #14 | Mobile Sasa `mbs_` token with the "send messages" scope (D43) |
| `MOBILESASA_WEBHOOK_SECRET` | #14 | Mobile Sasa's webhook signing secret (portal: Settings → Webhooks) |

Plain variables (not secret): `APP_ENVIRONMENT`, set in `wrangler.jsonc` to `local`, `staging` or `production` (D69; it was `SENTRY_ENVIRONMENT`). In staging and production it keeps test mode, the Turnstile test key and the local Access bypass off, so never remove it from an environment's `vars`. `SENTRY_DSN` is no longer used: delete it from both environments once #197 is deployed (`observability.md`). `TURNSTILE_SITE_KEY` (#16), the widget's public site key, set per environment in `wrangler.jsonc` `vars`. Create the widget in Cloudflare (Turnstile → Add widget, Managed mode) for the environment's public hostname and its staff hostname (`admin.` or `admin-staging.`), since the officer desk sends codes too (#18); without the key, staging and production show no widget and nobody can get a code. Locally and in CI the app falls back to Cloudflare's always-pass test key. `E2E_TEST_MODE` is for automated tests only and must never be set in staging or production; it also refuses to run where a Mobile Sasa token exists. `MOBILESASA_SENDER_ID` (default `MOBILESASA`, the shared sender, until our own is approved) and `MOBILESASA_CALLBACK_URL` (`https://<host>/api/webhooks/sms-delivery` for the environment). Set them as secrets too, or in `wrangler.jsonc` `vars` per environment.

Use different values in each environment. The deploy pipeline's own secrets (Cloudflare API token, owner `DATABASE_URL` per environment for migrations) are GitHub Actions secrets, set up in #7.

**The OTP SMS's fill line (D65).** `OTP_SMS_FILL_LINE` is a plain variable in `wrangler.jsonc`, not a secret. When it is `"1"`, the code SMS sent from self-registration and the status check ends with `@<site hostname> #<code>`, which lets the member's phone fill the code in. It is on for staging and absent, so off, for production. Before adding it to production's `vars`: on staging, ask for a code on a Safaricom number and on an Airtel number, in English, and check that the SMS arrives, that its last two lines are intact, and that Android Chrome offers to fill the code in. Staging's hostname is longer, so a Kiswahili code there is a two-part SMS (163 characters); on the production host both languages fit in one (145 and 155). If codes stop arriving after it is turned on, remove the variable and deploy: nothing else depends on it.

## 7. Job queues

The Worker consumes and produces a Cloudflare Queue for background job retries (`database-design.md` §6, #10). Bindings aren't inherited, so each environment names its own queue in `wrangler.jsonc`, and the queue must exist before a Worker bound to it can deploy. Create both once:

```bash
pnpm exec wrangler queues create ack-jobs-staging
```

```bash
pnpm exec wrangler queues create ack-jobs-production
```

Queues are included in Workers Paid (ADR 0002). Messages carry a job type and a row id only, never personal data. `pnpm dev` and `pnpm preview` use a local simulated queue (`ack-jobs-local`); nothing needs creating for them.

The daily Cron Trigger (`0 1 * * *`) needs no setup: `wrangler deploy` registers it. To see recent runs, open the Worker in the Cloudflare dashboard → Settings → Trigger events, or filter Workers Logs on `event = "jobs.daily_finished"`.

## 8. The first Super Administrator

Staff users are never seeded from the repository (database-design.md §5). Once per environment, after the migrations, create the first Super Administrator on a trusted machine with the owner's connection string:

```bash
DATABASE_URL='<owner connection string, direct endpoint>' pnpm staff:bootstrap --email <their address> --name "<their name>"
```

The email and name stay in your shell history; on a shared machine, close the terminal afterwards and delete that line from your history file (`~/.zsh_history` or `~/.bash_history`). Run the command in one terminal tab, after setting `DATABASE_URL` there: the script ignores `.env`, and prints the database host before asking for anything, so check it. It asks twice for their password (not shown; at least 12 characters), then creates the staff user, their password login and a GLOBAL Super Administrator grant, with audit entries, in one transaction. It refuses if an active Super Administrator already exists. Run it with the person beside you so they type their own password, or have them run it.

Then the Super Administrator opens the staff host (`admin.` or `admin-staging.`), passes Cloudflare Access (their email must be on the environment's allow-list, §5), signs in with the password and sets up an authenticator app. They can reach nothing else until they do. The 30-minute idle timeout applies to them (D32).

Give `--email` exactly the address the person signs in to Cloudflare Access with (§5): from #91 a staff member can use only the staff account with the email Access checked (D59), so any other address, an alias included, is refused at sign-in as a wrong password.

**Before deploying #91 to an environment**, compare its staff accounts with its Access allow-list: `SELECT name, email FROM "user"` as the owner, and every email must be on the list exactly (capitals don't matter). If one isn't, fix the account before the deploy. Afterwards, a Super Administrator locked out this way is recovered with the owner's connection string: `UPDATE "user" SET email = lower('<their Access email>') WHERE id = '<their staff user id>';`, then they sign in again. Note the change for the audit trail in the parish's records, as owner changes aren't in the audit log.

Every other staff member is added by a Super Administrator at `/staff` (#91, D59), never with this script. Add their email to the environment's Cloudflare Access allow-list too; the portal shows a temporary password once, to hand over in person or by phone call. Ask the second Super Administrator (D40) to reset your own authenticator app or password.

Locally, `pnpm dev` serves the staff portal on `http://admin.localhost:3000`; put a `BETTER_AUTH_SECRET` in `.dev.vars` first.

## 9. Removing a test registration

For testing only (D66): a reviewer or staff member has registered to try the system and wants to register again with the same phone or FWO number. The application can't delete a registration or a member, by design, so this runs on a trusted machine with the owner's connection string. It names the registration by its reference, the `REG-…` the tester saw on screen and by SMS, never by a name or a phone number:

```bash
DATABASE_URL='<owner connection string, direct endpoint>' pnpm testing:remove-registration --reference REG-XXXXX
```

The script ignores `.env` and prints the database host. Before it asks you to type the reference again, it shows what it found, with nothing personal: the registration's status, how it was made (online or at the desk), the day it was received, and whether a member was approved from it. Check those against what the tester told you. The audit entry names no person: the removal is made by whoever holds the owner's connection string, which is the technical lead alone. In one transaction it deletes the registration with its revisions, departments, decisions and verification evidence, the SMS queued about it, the phone challenges of its phone numbers, and, if it was approved, the member created from it with their HBC and department history. The audit entries about them stay, with their values blanked, and one entry (`registration.remove_test`) records the removal. It can't be undone.

What it leaves:

- The rate-limit counters. They hold no readable phone number and empty within the hour, so a tester who has just asked for three codes waits up to an hour before the next.
- An FWO number issued to a test new member. The highest-issued setting is not rolled back, so that number is not suggested again; the Church Secretary may still enter it by hand for someone else.
- A "shares an FWO number" or "shares a phone" flag on another registration that was flagged because of the removed one. Reject or correct that one as usual, or remove it too if it is also a test.

Never use it for a real member's record. A member who has died or moved away is marked so on their record (FR-6), and their details are removed a year later (D45). Once registration is open to members, think twice before running it against production at all: check the reference with the tester first.
