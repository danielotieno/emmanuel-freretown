# ACK Emmanuel Freretown - Kengeleni Platform

The church's digital platform at ackemmanuelfreretown.org. Release 1 is the membership registry (self and assisted registration, admin review, status check). Release 2 is elections and online voting.

This system holds sensitive personal data: church membership reveals religious affiliation, which is sensitive under Kenya's Data Protection Act, 2019. Treat every change with that in mind.

## How we work

- **One issue, one branch, one pull request.** Work comes from the GitHub issues, in order. Branch as `<issue-number>-<short-name>` (e.g. `12-phone-otp`) and open the PR with `Closes #<issue-number>`. Don't mix unrelated changes into a PR; open an issue for them instead.
- Every PR fills in the template checklist (`.github/pull_request_template.md`) and passes CI before merge.
- **Every PR is reviewed before merge, twice:**
  1. The author reviews their own diff against the rules below.
  2. An independent reviewer reviews it. In Claude Code, ask: "independent review of PR #N with the code-reviewer agent". The agent (`.claude/agents/code-reviewer.md`) starts fresh in its own worktree with only the PR number, never the author's conclusions.
  - Compare the two reviews in the PR's Review section.
  - Fix every in-scope blocker and should-fix in the same PR, and re-run the checks. If a blocker fix changed more than a few lines, run the reviewer again.
  - Only findings outside the issue's scope become new issues.
  - Nobody merges with an open blocker. Branch protection on `main` requires the three CI jobs to pass (since the repository went public, 27 Nov 2026), but it can't see review findings: open blockers are still on us.
- A decision that changes an ADR or a business rule is its own issue and PR, agreed before the code that depends on it.
- Never put real members' details in issues, PRs, commits, test fixtures or screenshots. Use synthetic data.

## Read before working

- `CONTEXT.md` — domain vocabulary. Use these terms exactly in code, tests and docs.
- `docs/product/requirements.md` — what Release 1 must do (business rules BR-*, functional requirements FR-*, non-functional NFR-*)
- `docs/architecture/domain-model.md` — entities, invariants, lifecycles, elections design
- `docs/architecture/database-design.md` — the source of truth for tables and constraints
- `docs/architecture/adr/` — decisions already made; don't relitigate them silently
- `PRODUCT.md` — audience and design intent (used by Impeccable)
- `DESIGN.md` — palette, contrast rules, typography, breakpoints, imagery, and the 13 design rules (§10) every UI change is checked against. Use its tokens; don't invent colours or type sizes

If a requirement is ambiguous, ask. Don't invent rules (for example, there is no FWO length rule yet).

## Dates

- Registration build complete: 26 November 2026
- Registration open to members: about 30 November – 1 December 2026
- Voting pilot (non-binding, paper is official): 13 December 2026, Jerusalem and Zion Freretown HBCs
- Official elections: January 2027

## Stack

Next.js (App Router), TypeScript strict, React, Tailwind CSS v4, shadcn/ui (staff portal only, themed with DESIGN.md's tokens in `src/components/ui`), Zod, Drizzle ORM 0.45.x (ADR 0003), PostgreSQL on Neon (EU/Frankfurt), Cloudflare Workers via `@opennextjs/cloudflare` with Hyperdrive (query caching disabled), Better Auth (staff only), Paraglide JS (English + Kiswahili), Mobile Sasa (SMS, D43), Cloudflare Cron Triggers (jobs), Cloudflare Turnstile, Cloudflare Workers Logs (errors and alerts; no Sentry, D69), Vitest, Playwright, pnpm.

## Routes

| URL | Purpose |
|---|---|
| `ackemmanuelfreretown.org/` | Public landing page: welcome, Sunday services, daily activities, theme of the year, ministries, HBCs, registration, visit and contact |
| `/about` | About us: the church's history, the Kengeleni bell, mission, values and beliefs |
| `/give` | Giving: M-Pesa Pay Bill and its steps, giving in person, where gifts go. Static, no photos |
| `/registration` | Self-registration, including "I am new / no FWO yet" |
| `/registration/status` | Check my status (OTP first) |
| `/vote` | Elections: schedule when closed, ballot when open |
| `/vote/results` | Official results after a phone code, for members who could vote in each election (D57, D80). Never a pilot's |
| `/api/webhooks/sms-delivery` | Mobile Sasa delivery reports, signed with the webhook secret (#14) |
| `admin.ackemmanuelfreretown.org` | Staff: the overview (what waits for review, registrations received, members by HBC; an officer sees their own desk), then review queue, officer desk, members, settings. Separate host, separate host-only cookie, behind Cloudflare Access |
| `admin.ackemmanuelfreretown.org/desk` | Officer desk: assisted registration (FR-3, #18). Registration Officers only |
| `admin.ackemmanuelfreretown.org/members` | Member records (FR-6, #22): list (filtered by HBC, department and status), search, view, edit, HBC transfer and status, and the CSV export (FR-12, #25, a POST to `/members/export`). Membership Administrators |
| `admin.ackemmanuelfreretown.org/units` | HBCs and departments (FR-9, #23): rename, reorder, deactivate, and how many members each has. None is added: the list is fixed (D63). Membership Administrators |
| `admin.ackemmanuelfreretown.org/corrections` | Corrections by staff (FR-5, #21). Registration Officers and Membership Administrators |
| `admin.ackemmanuelfreretown.org/audit` | The full audit log (FR-11, #24). Super Administrators only. Each registration's and member's own trail is on its page |
| `admin.ackemmanuelfreretown.org/staff` | Staff accounts (FR-10, #91): add staff, grant and revoke roles (Election Committee Member with a member record or "none", D62), reset an authenticator app or password, sign out everywhere. Super Administrators only |
| `admin.ackemmanuelfreretown.org/elections` | Elections administration (#204): rounds and elections, an election's details and lifecycle (the tally and the declaration of results among it, #36), nominations (members picked by search), and the public key and its fingerprint (committee only, ADR 0004 §1). Election Committee Members and Super Administrators |
| `admin.ackemmanuelfreretown.org/election-day` | Election day (#35, D72): check in members who vote on paper, and enter and confirm the paper totals, per election. After voting closes, `/election-day/<id>/online` (#36): online ballots beside online participation, the ballot export (a POST to `…/online/export`), online totals entered and confirmed, a pilot's comparison with paper, and the key's destruction. Election Committee Members only |
| `admin.ackemmanuelfreretown.org/change-password` | Any staff member changes their own password; a temporary one must be replaced here first (#91) |

## Code layout

```
src/
  modules/            business logic; no imports from `next`
    organisation/     HBCs, departments
    registration/     intake, revisions, review, corrections
    membership/       members, statuses, HBC history
    verification/     phone OTP, verification evidence
    access/           staff users, roles, scopes
    audit/            append-only log, retention redaction
    notifications/    SMS outbox, templates (en/sw)
    observability/    logger, safe errors, console guard, alerts (no personal data)
    elections/        Release 2
  app/                Next.js routes: thin adapters only
  db/                 Drizzle schema, migrations, seeds
  jobs/               Worker entry: fetch (OpenNext), daily cron, job queue
```

Each module exposes a small public API from its `index.ts`. Other code imports only from there. A dependency-cruiser rule enforces this.

## Non-negotiable rules

1. **Authorisation lives in module functions and server actions.** Middleware and layout guards are for redirects only, never the security boundary.
2. **No personal data in logs, alerts, analytics or URLs.** Names, phone numbers, FWO numbers and OTP codes never leave the database except in the UI of an authorised user and in the SMS to the member's own phone.
3. **Public endpoints never reveal whether an FWO number or phone exists.** Duplicate FWOs are flagged for the administrator, not shown to the public. Every non-match on the status check returns the same message.
4. **Every state change writes an audit entry in the same transaction.**
5. **Database access only through modules.** No Drizzle in components or route files.
6. **Migrations are generated, reviewed and committed.** Never `drizzle-kit push` against staging or production. Constraints Drizzle can't express go in custom SQL migrations exactly as in `database-design.md`.
7. **Ballots never carry a member reference or a timestamp.** Don't add one for "debugging".
8. **OTP codes are stored hashed.** Every endpoint that can send an SMS has Turnstile and rate limits.
9. **All member-facing text goes through Paraglide.** No hard-coded strings on public pages or in SMS. English is required; Kiswahili is optional (D44): add it where you can, and a missing Kiswahili message falls back to English.
10. **Public pages stay light:** under 200 KB on first load, usable on 3G. The homepage may add one responsive hero photo within D46's caps, and it and `/about` may carry further photos below the first screen, lazy-loaded and at most 50 KB each (D46 as amended); `/give`, `/registration`, the status check and `/vote` carry none. Prefer server components; no heavy client libraries on `/registration` or `/vote`.
11. **Don't add a dependency without a reason** written in the PR description. Pin versions.

## Testing and done

A change is done when:
- types, lint and dependency rules pass
- unit tests cover the business rules it touches
- integration tests run against real Postgres (a Neon development branch, any local Postgres, or CI's service container), not mocks. Docker is not required
- an authorisation test exists for every role/action pair it adds
- the four critical journeys pass in Playwright: self-registration, assisted registration, approval, status check
- docs are updated if behaviour or a decision changed

## Commands

| Command | Use |
|---|---|
| `pnpm dev` | Dev server: public site on `localhost:3000`, staff portal on `admin.localhost:3000` |
| `pnpm check` | Types, lint, dependency rules, formatting, unit tests. Run before every commit |
| `pnpm test` / `pnpm test:integration` | Unit tests / integration tests against real Postgres at `TEST_DATABASE_URL` |
| `pnpm e2e` | Playwright on the four viewports (the staff portal on two), with axe and the 200 KB budget (port 3100) |
| `pnpm db:generate` / `pnpm db:custom --name=x` | Generate a migration / create an empty SQL migration |
| `pnpm db:migrate` | Apply migrations to `DATABASE_URL` |
| `pnpm db:app-login` | Create or rotate the app's login (`ack_app`, member of `app_runtime`); the app never connects as the owner |
| `pnpm staff:bootstrap --email x --name y` | Create the first Super Administrator with owner credentials; asks for the password, refuses if one exists (`environments.md` §8) |
| `pnpm testing:remove-registration --reference REG-XXXXX` | Remove one test registration, and any member approved from it, with owner credentials (D66, `environments.md` §9). Never for a real member's record |
| `pnpm testing:seed-elections` | Seed two synthetic demo pilot elections (Jerusalem, Zion Freretown) ready for the committee's key, with owner credentials; `--opens`/`--closes` set the window, `--remove` takes them out again. Refuses a database that looks like production; never run it there |
| `pnpm db:backup-login` / `pnpm db:drift` | Read-only backup login (`ack_backup`) / compare a live schema with the migrations (`DRIFT_EXPECTED_URL`, `DRIFT_ACTUAL_URL`) |
| `pnpm preview` / `pnpm smoke:worker` | Run the built Worker locally in workerd / smoke-test it (after an OpenNext build). The smoke test also fires the daily cron, so `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` must point at a migrated database as the app's login |
| `pnpm deploy:staging` / `pnpm deploy:production` | Build and deploy to a named Cloudflare environment by hand. Normally the Deploy workflow does it, building first and migrating before the upload (see ADR 0002 amendment) |

Conventions set up with the scaffold:

- Host routing lives in `src/middleware.ts` (Edge). Don't migrate it to Next 16's `proxy.ts` until OpenNext supports Node middleware on Cloudflare officially: it returned 500 on any request with a cookie when tested.
- Every page sends a nonce-based Content-Security-Policy, built in `src/lib/csp.ts` and sent from `src/middleware.ts`. Pages must render dynamically (the nonce is per request). Adding a third-party script or frame means adding its origin there. Turnstile is allowed on `/registration*` and `/vote*` and, on the staff host, the officer desk at `/desk` only, so links into those pages are plain `<a>`, never `<Link>`: a client-side navigation keeps the previous page's policy and blocks Turnstile.
- `wrangler.jsonc` top level is local only; deploys always name `--env staging` or `--env production`.
- Non-production environments never contain real members' data (ADR 0002 amendment).
- Server code calls messages with an explicit locale: `m.key({}, { locale })`, with `locale` from `getLocale()` in `src/app/_lib/i18n.ts`.
- Routes get the request's database handle from `getDb()` in `src/app/_lib/db.ts` and pass it to module functions.
- Log only through `createLogger` (`src/modules/observability`); routes get the request's logger from `getLogger()` in `src/app/_lib/log.ts`. Log ids, counts and outcomes, never personal data. Module functions wrap queries in `safeQuery` (`src/db`) so a raw Drizzle or Postgres error never leaves a module. See `docs/operations/observability.md`.
- The Worker entry is `src/jobs/worker.ts`: OpenNext's `fetch`, the daily Cron Trigger and the job queue consumer. Daily jobs live in `src/jobs/daily.ts` and call module functions; queue messages carry `{ type, id }` only, never personal data. Something an operator must act on goes through `reportError` (observability module): an error-level `alert` log line, the only alerting there is (D69, `docs/operations/observability.md`).
- Every signed-in staff page renders inside `StaffShell` (`src/app/admin/_components/staff-shell.tsx`) after its own `requireStaff`, naming its section. The shell only shows links; it is never the security boundary (rule 1). A new staff page needs a navigation entry there.
- New tables need `app_runtime` (and, unless they hold credentials, `readonly_ops`) grants in the same migration (see `0002_privileges_and_redaction.sql`).
