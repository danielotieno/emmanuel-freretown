# Retention schedule

| | |
|---|---|
| Status | v1, 27 Nov 2026 (#26) |
| Owner | The Vicar (data protection in the parish); the technical lead keeps it current |
| Promised to members in | The privacy notice, "How long we keep it" (`messages/en.json`, `privacy_keep_body`) |
| Decisions | BR-14 (D13), D45 (Q13), D51–D53 (elections, Release 2), D26 (backups) |

Every place the platform holds personal data, how long it stays, and what removes it. "Removed" means the values are deleted or overwritten in place; a record of the decision (status, dates, reasons, FWO number) stays, as CONTEXT.md's "Avoid: delete" says. Daily jobs run at 04:00 in Mombasa (`src/jobs/daily.ts`, database-design.md §6); a job that fails writes an `alert` line to Workers Logs (D69), and the next night's run picks up what was missed.

When a period or a place changes, update this file, the privacy notice (with a new version) and the DPIA together.

## The register (Neon, Frankfurt)

| Data | Where | Kept | Removed by |
|---|---|---|---|
| A member's name, phone number and department memberships | `member`, `department_membership` | While they are a member. One year after they are marked deceased or transferred out, removed (D45) | `retention.redact_members` → `redact_closed_member()`. The year counts from the `member.change_status` audit entry that closed the record |
| A member's FWO number, status, status reason, SMS language, HBC history, dates | `member`, `member_hbc_assignment` | Permanently. The FWO number stays so it is never issued again (D2, BR-02), no longer linked to a name after D45 | Never |
| A registration's details (name, FWO, phone, HBC, departments) | `registration_revision`, `registration_revision_department`, `verification_evidence` (phone) | Rejected or withdrawn: 12 months after the decision (BR-14). Approved: as the member's record, removed with it (D45; the FWO number and HBC stay, as on the member) | `retention.redact` → `redact_expired_registration()`; `retention.redact_members` for approved ones |
| A registration's reference, channel, status, dates; decision reasons | `registration`, `registration_decision` | Permanently. Staff are told not to write names or numbers in reasons | Never |
| Audit entries | `audit_entry` | Permanently, append-only (FR-11). Personal values in `before`/`after` are removed with the record they are about: all values for a registration under BR-14; the name, phone and departments for a member under D45, keeping reasons and statuses | The two retention functions above; the application cannot change or delete an entry |
| One-time codes and their verification tokens | `phone_challenge` | 24 hours (the notice says "within two days": the job runs daily). Stored only as HMACs | `otp.purge` |
| Rate-limit counters (phone and IP) | `rate_limit_bucket` | 1 day. Keys are HMACs, never readable numbers or addresses | `ratelimit.purge` |
| SMS sent: phone number, template and parameters (reference and status only, FR-8) | `sms_outbox` | 90 days | `sms.purge` |
| Held phone changes (D58, #139): the number asked for, the reason, who asked and who decided | `phone_change_request` | The number asked for: until the request is decided (approved, rejected or withdrawn), when it is cleared; a pending request is withdrawn when the record is closed. The rest permanently, like other reasons: staff are told not to write names or numbers in them. The old and new numbers in its audit entries go with the member's record (D45) | Cleared by the database on the decision; `retention.redact_members` for the audit values |
| Imports of the parish list | `member_import` | Permanently: counts, consent confirmation and the administrator. No member's details | Never |
| Election records (Release 2) | — | Electorate and participation: one week after the final result (D51). Nominations: two weeks (D52). Turnout counts: permanently (D53). Office-holders: permanently, with the name as it was when elected (D52, D77). Who signed a list check, on what date, and who it marked as not belonging (`election_list_check`, `election_list_removal`, #139): removed with the electorate (D51, D62), and the member's id taken out of its `election.list_removal` audit entries and the signer's role and date out of its `election.record_list_check` entry; a department roster's signer the same way: a confirmation names the list check it was signed on, and is unlinked from it before it is removed, staying a confirmation (#171). Per-candidate counts, unsuccessful candidates in the results, the online ballots and, at a pilot, the online result: one week (D52); the totals per position and a pilot's comparison with paper are kept. An open complaint holds all of them until it is settled (D53, D74); an official election's tie, until its re-run's result (D51), with a daily alert while past the week. An election and its re-runs are removed together, counted from the last re-run's result, and a complaint about any of them holds them all (D77). A pilot's tie is settled on paper: removed on time, and the tied candidates' names kept permanently, like the elected (D75) | `elections.remove_records`, daily (#121; `database-design.md` §7.10) |

## Staff accounts (Neon)

Staff are people too: their names, emails and IP addresses are personal data.

| Data | Where | Kept | Removed by |
|---|---|---|---|
| Name, email, roles | `user`, `role_assignment` | While they are staff. Disabled accounts keep the row, because audit entries name them | Never (a disabled account keeps no way to sign in) |
| Password hash, authenticator secret, backup codes | `account`, `two_factor` | While the account exists. Never readable by `readonly_ops` | With the account |
| Sessions (IP address, browser) | `session` | 24 hours at most (Better Auth's expiry); idle timeouts of 30 minutes or 4 hours end use earlier (D32) | `session.purge` once expired; an idle-timed-out session is also deleted when next used |
| Sign-in verification values | `verification` | Until they expire | `session.purge` |
| Sign-in rate-limit counters (key = IP and path) | `staff_rate_limit` | 1 day after the last request | `session.purge` |

## Outside the register

| Place | What | Kept | Notes |
|---|---|---|---|
| Neon point-in-time history | Every change to the database | 7 days (the restore window, D26) | Neon project setting (`environments.md`). Pre-deploy restore branches: 7 days |
| Backups (Cloudflare R2, EU) | Encrypted nightly dumps | 35 days | Lifecycle rule `expire-35-days` (`backups-and-rollback.md`). A removal under BR-14 or D45 is therefore gone from every backup 35 days later |
| GitHub Actions (backup job) | The dump passes through the runner and is encrypted there; only the encrypted file is written to the runner's disk | For the length of the job, then removed | `backups-and-rollback.md` |
| Cloudflare Workers logs | Request lines and structured log lines: ids, counts and outcomes, never names, phones, FWO numbers or codes (CLAUDE.md rule 2) | 7 days (Workers Paid, D60) | Set by the plan (`observability.md`); the notice says "up to 7 days" |
| Sentry (EU), no longer used | Error events sent before it was removed, with request data, user, IP, breadcrumbs and personal data stripped | Until the project and organisation are deleted (D69, #197); record the date here | `observability.md`, "Removing Sentry" |
| Cloudflare Access | Staff email and sign-in events for the staff host | Cloudflare's Access log retention for the account; confirm and record it here | Staff only, never members |
| Mobile Sasa | Phone number and message text of each SMS sent | Mobile Sasa's own retention, under its terms as processor (D43); confirm and record it here | Messages carry the reference and status only (FR-8) |
| Exported CSV files (FR-12) | Every active member's name, FWO, phone, HBC, departments | Wherever the administrator saved it. The page asks them to keep it only where needed and delete it when done; each export is audited with its row count | Outside the platform's control |
| The officer desk's unfinished form | A member's details being typed | That browser tab's `sessionStorage`, until the form is sent or the tab is closed; cleared on sign-out | Never on the server |
| Paper | Members who decline storage outside Kenya (BR-15), paper ballots and tallies, and the signed department and HBC lists, names only (D62) | The church office's paper records; the signed lists with the election committee, which destroys them seven days after the election's final result, or once an open complaint is settled (D62) | Outside the platform; Q17 |

## Open items

- Cloudflare Access and Mobile Sasa retention: confirm each in the provider's settings or terms and record it above.
- Sentry: record the date its project and organisation were deleted (D69).
- Removal on request (erasure, or withdrawing consent to storage outside Kenya): proposed in #74, not decided. Until then, see `data-subject-requests.md`.
- Registrations never decided (left submitted, or waiting for a correction) keep their details until a decision: #141.
