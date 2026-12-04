# Observability: logs, errors and alerts

How the platform records what happens without recording who it happened to (issues #9 and #48, CLAUDE.md rule 2, NFR-9, ADR 0002, DPIA risk R5). The aim: names, phone numbers, FWO numbers and OTP codes never reach Workers Logs. There is no error-tracking service: Sentry was removed on 3 December 2026 (D69, #197), so Workers Logs is the only place errors are seen. The main control is at the source (never log personal data, wrap queries in `safeQuery`); the rest are safety nets.

## The layers

| Layer | Where | What it does |
|---|---|---|
| Structured logger | `createLogger` in `src/modules/observability` | The only logging path (ESLint bans `console` elsewhere). One JSON object per line with `level`, `event` and `requestId`. Keys containing `phone`, `fwo`, `email`, `token`, `secret`, `cookie`, `apikey` (anywhere, so `cellphone` and `FWOId` count), the words `otp` and `name`, and keys such as `code`, `message`, `detail`, `params` become `[redacted]`, unless the value is a boolean (`phoneVerified: true`). Strings are scrubbed; only flat values are accepted. Name counts without the word (`attempts`, not `otpAttempts`) |
| Safe errors | `safeErrorFields`, `SafeError` | An error is logged as its name, SQLSTATE, constraint, table and stack frames. Its `message`, `detail`, `params`, `query` and `cause` are never read, except the message of our own `SafeError`, which is scrubbed. Engine errors' messages are dropped too: they echo input (`JSON.parse` quotes the text it failed on). Next.js's numeric `digest` is kept |
| Database errors | `safeQuery`, `toSafeDatabaseError`, `SafeDatabaseError` in `src/db` | Module functions wrap their queries in `safeQuery`. Any Drizzle or Postgres failure, including a dropped connection with no SQLSTATE, is rethrown as a `SafeDatabaseError` (`sqlState`, `constraint`, `table`) with no cause, so nothing downstream can print the original. `isUniqueViolation(error, "member_phone_uq")` lets a module turn a conflict into a flag (BR-06) |
| Console guard | `installConsoleGuard`, from `src/instrumentation.ts` | Production builds only (`next dev` keeps full errors; non-production holds synthetic data only). Wraps `console.*` for code we don't control, chiefly Next.js printing an unhandled error. Errors become their safe fields; strings and objects are scrubbed. The logger's own lines pass through untouched. It can't see what the runtime records itself: workerd logs an uncaught exception's message, which is why raw errors must not escape a module |
| Alerts | `reportError` in `src/modules/observability` (D69) | What an operator must act on is one error-level line with the event `alert`, written through the logger, so the same scrubbing applies: the error's safe fields (`errorName`, `errorCode`, `sqlState`, `constraint`, `digest`) plus the caller's fields (a job name, a route, counts). Errors thrown inside Next.js are logged as `request.failed` and raised as an alert by `onRequestError` in `src/instrumentation.ts`. Pass counts as numbers: the logger scrubs digit runs in strings (they could be FWO numbers or codes) |

Why all of this: Drizzle's `DrizzleQueryError` message ends with `params: <values>`, and a Postgres unique violation's `detail` is `Key (phone_e164)=(+2547…) already exists.` Without these layers, the first phone or FWO conflict would put a member's number in the logs. `tests/integration/observability.test.ts` triggers exactly that conflict on real Postgres and checks every path.

Scrubbing is a safety net, not permission. It can't recognise a name in free text. Log ids (`registrationId`), counts and outcomes, never values a member typed.

## Using the logger

```ts
// In a route or server action:
const log = await getLogger(); // src/app/_lib/log.ts, carries the request id
await submitRegistration(db, input, { log });

// In a module:
log.info("registration.submitted", { registrationId, channel: "SELF" });
log.error("otp.send_failed", error, { provider: "mobilesasa" });
```

`event` is a dotted lower-case name. Anything else is replaced with `invalid_event_name`, so data can't be smuggled in through it.

## Request ids

`src/middleware.ts` sets `x-request-id` on every request: Cloudflare's ray id when present, so our lines match Cloudflare's invocation log, otherwise a random UUID. The response carries it as `X-Request-Id`. A staff member reporting a problem can quote it, and it finds every line for that request in Workers Logs.

## Workers Logs

Set in `wrangler.jsonc` for every environment:

| Setting | Value | Why |
|---|---|---|
| `head_sampling_rate` | `1` (every request) | Low traffic (a few thousand members), and when something goes wrong during registration week we need every line. Well within the plan's limits (Free: 200,000 events a day; Paid: 20 million a month included). Revisit if traffic grows |
| `redact_query_string` | `true` | Query strings are removed from request URLs in logs. Our URLs never carry personal data (rule 2); this protects against a mistake or a crafted link |
| `logs.invocation_logs` | `true` | One line per request (method, URL, outcome), needed to see failures that log nothing themselves. Cloudflare doesn't document which request fields it records: after the first staging deploy, open one invocation log and check for headers (cookies), client IP and `cf` geo data. If present, note it in the DPIA, or turn invocation logs off |
| `traces.enabled` | `false` | Automatic tracing is in beta and records subrequest metadata we haven't reviewed. Turn it on only after checking its attributes contain no personal data |
| Retention | Set by the plan: 7 days on Workers Paid (D60) | Not configurable. Short retention suits us: logs are for live debugging, not records. The audit log (BR-12) is the record |

Cloudflare moves Workers Logs to Cloudflare Observability pricing on 1 December 2026; check the bill after the first month.

## Finding a failure

Nothing pages anyone or sends an email (D69). An error is seen only when someone looks at Workers Logs, and only for 7 days. Who looks, and how often, is not decided yet (#200). Until it is, look:

- **after every deploy**, on staging and then production;
- **during registration week, every day**, and the morning after a big registration event;
- **when a staff member or member reports a problem**: ask for the time and the page they were on. (Every response carries an `X-Request-Id` header, but no page shows it.)

Where:

- **The dashboard:** Cloudflare → Workers & Pages → the Worker (`ack-emmanuel-freretown-production` or `-staging`) → **Observability** → **Logs**. Filter with the query builder:
  - `event = "alert"`: everything that needs action (table below);
  - `level = "error"`: every error line;
  - `requestId = "<id>"`: every line of one request.
- **Live:** `wrangler tail` streams the Worker's lines as they happen (nothing from the past):

  ```bash
  pnpm exec wrangler tail --env production --format pretty
  ```

The alerts (`event = "alert"`), by `errorCode`, or by `errorName` for an unexpected error:

| What | Fields | Raised by | What to do |
|---|---|---|---|
| `sms_cap_warning`, `sms_cap_reached` | `sent`, `cap` | `reserveSms` at 80% of the daily cap and at the cap (D25) | The staff overview shows the same count. At the cap, codes pause and outbox SMS wait until the next day (D25); the cap is `sms_setting.daily_cap` (database-design.md) |
| `sms_low_balance` | `units`, `threshold` | the daily `sms.balance` job | Top up Mobile Sasa (it also sends its own low-balance SMS if a threshold is set in its portal) |
| `sms_account_problem` | `providerCode` (e.g. `mobilesasa_0402`) | a send the provider refused for balance, token or sender | Check the Mobile Sasa account; messages stay PENDING and are retried |
| `election_key_mismatch` | `electionId` | `castOnlineVote` refused an online vote because the election's key in the database isn't the one pinned in this release's `ELECTION_PUBLIC_KEYS`, or none is pinned (#34). Nothing was written; it repeats for every member who tries | Compare the election's key and fingerprint on the staff portal with `ELECTION_PUBLIC_KEYS` in the deployed `wrangler.jsonc`. If the pin is missing or wrong, release the right one (ADR 0004 §1); never change the database key to match. Until then, members vote on paper (D37) |
| `job_partly_failed` | `job`, `sqlState` (the first failure's) | a daily job that failed for some rows | Raised every night until fixed; check the job's `job.partly_failed` line |
| any other (`errorName`, `sqlState`) | `job` or `routePath`, `requestId` | a daily or queue job that threw, a failed SMS send, an unhandled request error | Find the matching `job.failed`, `queue.job_failed` or `request.failed` line |

What we gave up with Sentry: no notification, no grouping of repeated errors, no history beyond 7 days.

## Removing Sentry (one-off, after #197 is deployed)

1. Delete the old secret from each environment:

   ```bash
   pnpm exec wrangler secret delete SENTRY_DSN --env staging
   ```

   ```bash
   pnpm exec wrangler secret delete SENTRY_DSN --env production
   ```

2. Delete the Sentry project, then the organisation, so the error events it holds are removed. Record it in `docs/compliance/retention-schedule.md`.

## Adding to this

- A new kind of personal field: add its key to `DENIED_KEYS` or `DENIED_KEY_FRAGMENTS` in `scrub.ts`, with a test.
- A new third-party integration that logs: route its errors through `safeErrorFields` or `toSafeDatabaseError` before they reach a logger.
- A new condition an operator must act on: call `reportError` with a `SafeError` whose code names it, and add it to the alerts table above.
