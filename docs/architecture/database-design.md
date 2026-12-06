# Database Design — Release 1 (Registration)

| | |
|---|---|
| Status | v0.2 — privileges amended 24 Nov 2026 (credentials hidden from `readonly_ops`; Better Auth deletes; audit insert columns) |
| Date | 24 November 2026 |
| Database | PostgreSQL 18 on Neon, EU (Frankfurt) region (ADR 0002) |
| Related | `docs/architecture/domain-model.md` §3 |

This document is the source of truth for constraints. The Drizzle schema is written from it. Anything Drizzle cannot express (exclusion constraints, partial unique indexes with `NULLS NOT DISTINCT`, functions, grants) goes into a hand-written migration created with `drizzle-kit generate --custom`.

Election tables (Release 2) are in §7. #32 adds the elections core; #33–#36 add their tables to §7 before their migrations.

## 1. Conventions

- Primary keys: `uuid DEFAULT gen_random_uuid()`, except Better Auth tables (text ids) and `audit_entry` (identity bigint).
- Timestamps: `timestamptz`, stored in UTC, displayed in Africa/Nairobi.
- Statuses: `text` with `CHECK` constraints rather than Postgres enums, so values can be added and removed in ordinary migrations.
- Names: snake_case, singular table names.
- Phone format: E.164 Kenyan mobile, `^\+254[17][0-9]{8}$`.
- FWO format: digits only, without leading zeros, `^(0|[1-9][0-9]*)$`, stored as text. Leading zeros don't count (D61): `readFwoNumber` (membership module) drops them from whatever is typed, so "054" is stored and looked up as "54".

## 2. Schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------- organisation
CREATE TABLE hbc (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX hbc_name_uq ON hbc (lower(name));

CREATE TABLE department (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX department_name_uq ON department (lower(name));

-- ---------------------------------------------------------------- membership
-- One import of the parish list (D47, FR-13). Immutable: a record of who imported how many
-- rows, on whose consent confirmation. Never the file or any row's contents.
CREATE TABLE member_import (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  imported_by_user_id     text NOT NULL,
  consent_confirmed_on    date NOT NULL,        -- the date of the Vicar's confirmation (BR-15)
  privacy_notice_version  text NOT NULL,
  rows_imported           integer NOT NULL CHECK (rows_imported > 0),
  rows_skipped            integer NOT NULL CHECK (rows_skipped >= 0),
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE member (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fwo_number              text NOT NULL CHECK (fwo_number ~ '^(0|[1-9][0-9]*)$'),
  full_name               text CHECK (full_name IS NULL OR length(btrim(full_name)) BETWEEN 2 AND 120),
  phone_e164              text CHECK (phone_e164 ~ '^\+254[17][0-9]{8}$'),   -- null = no personal phone
  status                  text NOT NULL DEFAULT 'ACTIVE'
                          CHECK (status IN ('ACTIVE','INACTIVE','DECEASED','TRANSFERRED_OUT')),
  status_reason           text,
  language                text NOT NULL DEFAULT 'sw' CHECK (language IN ('en','sw')),
  source_registration_id  uuid,            -- FK added below
  import_id               uuid REFERENCES member_import(id),   -- D47: imported, not approved
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  version                 integer NOT NULL DEFAULT 0,
  personal_data_redacted_at timestamptz,   -- D45 (#26): set only by redact_closed_member()
  CHECK (status = 'ACTIVE' OR status_reason IS NOT NULL),
  -- A name until D45's removal; after it, no name and no phone.
  CHECK ((personal_data_redacted_at IS NULL AND full_name IS NOT NULL) OR
         (personal_data_redacted_at IS NOT NULL AND full_name IS NULL AND phone_e164 IS NULL)),
  -- Only a closed record is removed, and it stays closed (migration 0013).
  CHECK (personal_data_redacted_at IS NULL OR status IN ('DECEASED','TRANSFERRED_OUT')),
  -- Approved from a registration or imported, never both.
  CHECK (source_registration_id IS NULL OR import_id IS NULL)
);
CREATE UNIQUE INDEX member_fwo_uq ON member (fwo_number);       -- D2: unique forever
-- D20: one phone number per member. Deceased and transferred members release their
-- number, because Kenyan operators recycle numbers and families inherit phones.
CREATE UNIQUE INDEX member_phone_uq ON member (phone_e164)
  WHERE phone_e164 IS NOT NULL AND status IN ('ACTIVE','INACTIVE');

CREATE TABLE member_hbc_assignment (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id   uuid NOT NULL REFERENCES member(id),
  hbc_id      uuid NOT NULL REFERENCES hbc(id),
  valid_from  timestamptz NOT NULL DEFAULT now(),
  valid_to    timestamptz,
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  EXCLUDE USING gist (member_id WITH =, tstzrange(valid_from, valid_to) WITH &&)
);
CREATE UNIQUE INDEX member_hbc_one_open_uq
  ON member_hbc_assignment (member_id) WHERE valid_to IS NULL;
CREATE INDEX member_hbc_by_hbc_idx ON member_hbc_assignment (hbc_id) WHERE valid_to IS NULL;

CREATE TABLE department_membership (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id             uuid NOT NULL REFERENCES member(id),
  department_id         uuid NOT NULL REFERENCES department(id),
  state                 text NOT NULL CHECK (state IN ('DECLARED','CONFIRMED')),
  valid_from            timestamptz NOT NULL DEFAULT now(),
  valid_to              timestamptz,
  confirmed_by_user_id  text,
  confirmed_at          timestamptz,
  -- #171, D62: the department election whose signed list confirmed it (its list check, §7.11,
  -- which holds who signed and on what date). Cleared when D51 removes that list check.
  confirmed_in_election_id uuid,             -- REFERENCES election_list_check(election_id), §7.11
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK ((state = 'CONFIRMED') = (confirmed_at IS NOT NULL AND confirmed_by_user_id IS NOT NULL)),
  CHECK (confirmed_in_election_id IS NULL OR state = 'CONFIRMED'),
  EXCLUDE USING gist (member_id WITH =, department_id WITH =,
                      tstzrange(valid_from, valid_to) WITH &&)
);

-- ---------------------------------------------------------------- registration
CREATE TABLE registration (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference                  text NOT NULL CHECK (reference ~ '^REG-[2-9A-HJ-NP-Z]{5}$'),
  channel                    text NOT NULL CHECK (channel IN ('SELF','ASSISTED')),
  status                     text NOT NULL DEFAULT 'SUBMITTED'
                             CHECK (status IN ('SUBMITTED','CORRECTION_REQUESTED',
                                               'APPROVED','REJECTED','WITHDRAWN')),
  language                   text NOT NULL CHECK (language IN ('en','sw')),
  current_revision_no        integer NOT NULL DEFAULT 1,
  captured_by_user_id        text,
  event_label                text,
  fwo_conflict               boolean NOT NULL DEFAULT false,
  phone_conflict             boolean NOT NULL DEFAULT false,      -- BR-06
  member_id                  uuid REFERENCES member(id),
  decided_at                 timestamptz,
  personal_data_redacted_at  timestamptz,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  version                    integer NOT NULL DEFAULT 0,       -- optimistic concurrency
  CHECK ((channel = 'ASSISTED') = (captured_by_user_id IS NOT NULL)),
  CHECK ((status = 'APPROVED') = (member_id IS NOT NULL)),
  CHECK ((status IN ('APPROVED','REJECTED','WITHDRAWN')) = (decided_at IS NOT NULL)),
  CHECK (personal_data_redacted_at IS NULL OR status IN ('REJECTED','WITHDRAWN'))
);
CREATE UNIQUE INDEX registration_reference_uq ON registration (reference);
CREATE INDEX registration_queue_idx ON registration (status, created_at);

ALTER TABLE member
  ADD CONSTRAINT member_source_registration_fk
  FOREIGN KEY (source_registration_id) REFERENCES registration(id);

CREATE TABLE registration_revision (
  registration_id         uuid NOT NULL REFERENCES registration(id),
  revision_no             integer NOT NULL CHECK (revision_no >= 1),
  full_name               text CHECK (full_name IS NULL OR length(btrim(full_name)) BETWEEN 2 AND 120),
  fwo_number              text CHECK (fwo_number IS NULL OR fwo_number ~ '^(0|[1-9][0-9]*)$'),
  phone_e164              text CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+254[17][0-9]{8}$'),
  hbc_id                  uuid REFERENCES hbc(id),
  adult_declared          boolean NOT NULL CHECK (adult_declared),
  transfer_consent        boolean NOT NULL CHECK (transfer_consent),   -- BR-15
  is_new_member           boolean NOT NULL DEFAULT false,              -- BR-16
  no_personal_phone       boolean NOT NULL DEFAULT false,              -- BR-06, assisted only
  privacy_notice_version  text NOT NULL,
  submitted_by_user_id    text,                      -- null for self-registration
  submitted_at            timestamptz NOT NULL DEFAULT now(),
  redacted_at             timestamptz,
  PRIMARY KEY (registration_id, revision_no),
  CHECK (NOT (no_personal_phone AND phone_e164 IS NOT NULL)),
  CHECK (NOT no_personal_phone OR submitted_by_user_id IS NOT NULL),   -- only officers record it
  CHECK (redacted_at IS NOT NULL OR
         (full_name IS NOT NULL AND (hbc_id IS NOT NULL OR is_new_member)
          AND (phone_e164 IS NOT NULL OR no_personal_phone)
          AND (fwo_number IS NOT NULL OR is_new_member)))
);
-- D49: a new member may not know their HBC (hbc_id null); the Secretary sets it with the FWO
-- number (#105). Approval refuses either missing, so every member has both.
-- The Secretary enters the newly issued FWO as a new revision before approval.
-- member.fwo_number stays NOT NULL, so an approved member always has one.
CREATE INDEX registration_revision_fwo_idx ON registration_revision (fwo_number);

CREATE TABLE registration_revision_department (
  registration_id  uuid NOT NULL,
  revision_no      integer NOT NULL,
  department_id    uuid NOT NULL REFERENCES department(id),
  PRIMARY KEY (registration_id, revision_no, department_id),
  FOREIGN KEY (registration_id, revision_no)
    REFERENCES registration_revision(registration_id, revision_no)
);

CREATE TABLE registration_decision (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id  uuid NOT NULL REFERENCES registration(id),
  action           text NOT NULL
                   CHECK (action IN ('APPROVE','REJECT','REQUEST_CORRECTION','WITHDRAW')),
  reason           text,
  actor_user_id    text NOT NULL,
  at               timestamptz NOT NULL DEFAULT now(),
  CHECK (action = 'APPROVE' OR reason IS NOT NULL)
);
CREATE INDEX registration_decision_reg_idx ON registration_decision (registration_id, at);

-- ---------------------------------------------------------------- verification
CREATE TABLE phone_challenge (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164   text NOT NULL CHECK (phone_e164 ~ '^\+254[17][0-9]{8}$'),
  purpose      text NOT NULL CHECK (purpose IN ('REGISTRATION','STATUS_CHECK','VOTE')),  -- VOTE: #34
  code_hash    text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at   timestamptz NOT NULL,
  verified_at  timestamptz,                 -- the right code was entered (#15)
  token_hash   text,                        -- HMAC of the single-use verification token
  consumed_at  timestamptz,                 -- the token was redeemed by a submission
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((verified_at IS NULL) = (token_hash IS NULL)),
  CHECK (consumed_at IS NULL OR verified_at IS NOT NULL)
);
CREATE INDEX phone_challenge_rate_idx ON phone_challenge (phone_e164, created_at);
CREATE UNIQUE INDEX phone_challenge_token_uq ON phone_challenge (token_hash);

CREATE TABLE verification_evidence (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id  uuid NOT NULL REFERENCES registration(id),
  kind             text NOT NULL
                   CHECK (kind IN ('PHONE_OTP','IN_PERSON','FWO_CONFIRMED_BY_SECRETARY')),
  phone_e164       text,
  actor_user_id    text,
  event_label      text,
  at               timestamptz NOT NULL DEFAULT now(),
  redacted_at      timestamptz,
  CHECK (kind <> 'PHONE_OTP' OR phone_e164 IS NOT NULL OR redacted_at IS NOT NULL),
  CHECK (kind = 'PHONE_OTP' OR actor_user_id IS NOT NULL)
);
CREATE INDEX verification_evidence_reg_idx ON verification_evidence (registration_id);

-- ---------------------------------------------------------------- access
-- Better Auth generates: "user", session, account, verification, two_factor, staff_rate_limit
-- (pnpm auth:schema, from src/modules/access/auth.ts). session.two_factor_verified is ours: true
-- only for a session created after an authenticator or backup code, and requireStaff refuses
-- any other (#17). staff_rate_limit is Better Auth's rate-limit store (key = IP and path).
-- No passkey table: the second factor is an authenticator app (FR-10, #17).
-- Self sign-up is disabled in Better Auth config; Super Administrators create staff users.
-- "user".must_change_password is ours too: true while the staff member holds a temporary
-- password from a Super Administrator, which requireStaff makes them replace first (#91).

CREATE TABLE role_assignment (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             text NOT NULL REFERENCES "user"(id),
  role                text NOT NULL
                      CHECK (role IN ('SUPER_ADMIN','MEMBERSHIP_ADMIN','REGISTRATION_OFFICER')),
  scope_type          text NOT NULL DEFAULT 'GLOBAL'
                      CHECK (scope_type IN ('GLOBAL','HBC','DEPARTMENT')),
  scope_id            uuid,
  granted_by_user_id  text NOT NULL,
  granted_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  CHECK ((scope_type = 'GLOBAL') = (scope_id IS NULL))
);
CREATE UNIQUE INDEX role_assignment_active_uq
  ON role_assignment (user_id, role, scope_type, scope_id) NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------- audit
CREATE TABLE audit_entry (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  actor_type   text NOT NULL CHECK (actor_type IN ('STAFF','PUBLIC','SYSTEM')),
  actor_id     text,
  action       text NOT NULL,                 -- e.g. 'registration.approve'
  entity_type  text NOT NULL,
  entity_id    text NOT NULL,
  before       jsonb,
  after        jsonb,
  request_id   text,
  redacted_at  timestamptz
);
CREATE INDEX audit_entry_entity_idx ON audit_entry (entity_type, entity_id, at);
CREATE INDEX audit_entry_actor_idx ON audit_entry (actor_id, at);

-- ---------------------------------------------------------------- notifications
CREATE TABLE sms_outbox (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164           text NOT NULL CHECK (phone_e164 ~ '^\+254[17][0-9]{8}$'),
  template             text NOT NULL,          -- e.g. 'registration.submitted'
  language             text NOT NULL CHECK (language IN ('en','sw')),
  params               jsonb NOT NULL DEFAULT '{}',   -- reference and status only; never names
  status               text NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING','SENT','DELIVERED','FAILED')),
  attempts             integer NOT NULL DEFAULT 0,
  provider_message_id  text,
  last_error           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz,
  delivered_at         timestamptz
);
CREATE INDEX sms_outbox_pending_idx ON sms_outbox (created_at) WHERE status = 'PENDING';

-- SMS settings administrators can change (D25), seeded by migration 0005:
-- daily_cap = 1000, low_balance_units = 1500.
-- D30: the highest FWO number ever issued, recorded once by the Church Secretary and raised
-- whenever a higher number is issued (#101). One row; a uuid id so its audit entries are
-- filed like every other record's.
CREATE TABLE fwo_setting (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  singleton           boolean NOT NULL DEFAULT true CHECK (singleton),
  highest_issued      text NOT NULL CHECK (highest_issued ~ '^(0|[1-9][0-9]*)$'),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id  text NOT NULL
);
CREATE UNIQUE INDEX fwo_setting_singleton_uq ON fwo_setting (singleton);

CREATE TABLE sms_setting (
  key                 text PRIMARY KEY CHECK (key IN ('daily_cap','low_balance_units')),
  value               integer NOT NULL CHECK (value >= 0),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id  text
);

-- SMS sent per Africa/Nairobi day, OTP codes included, for the daily cap (D25).
CREATE TABLE sms_daily_usage (
  day   date PRIMARY KEY,
  sent  integer NOT NULL DEFAULT 0 CHECK (sent >= 0)
);

-- ---------------------------------------------------------------- rate limiting
CREATE TABLE rate_limit_bucket (
  key           text NOT NULL,          -- e.g. 'otp:phone:<hmac>' or 'form:ip:<hmac>'
  window_start  timestamptz NOT NULL,
  count         integer NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
```

OTP codes are never stored, only `code_hash` (HMAC-SHA256 with a server secret). Rate-limit keys are HMAC-SHA256 of the phone number or IP with a server secret (a plain hash of a phone number can be reversed by trying every number), so the table holds no readable personal data.

**Rate limits (#13).** `rate_limit_bucket` is a sliding log: each allowed attempt adds a row at its own timestamp, and a check sums the rows of the last window. The verification module checks a request's limits together, in one transaction, under advisory locks on their keys taken in a fixed order: either every limit has room and each counts the attempt, or none counts it, so concurrent requests never get more than a limit through and a refused request uses up nothing. The OTP limits are FR-2's (3 per phone per hour, a resend after 60 seconds) plus 20 per IP per hour (150 per staff member per hour instead, at the officer desk, #18, D68); an IPv6 address counts by its /64, which one client normally controls. Many phones share an IP (mobile carriers, church Wi-Fi), hence the generous IP limit; Turnstile runs before all of them. The other SMS a staff member's action sends count against that same staff limit and the phone's hourly limit too (`checkStaffSmsLimits`): the desk's confirmation to a number no code has checked (#18), and the SMS of a request for a correction (#159), whose number a staff correction may have entered unchecked. An approval's SMS counts against the administrator's limit only: it texts a phone once, and anyone who knows a number can use up its limit by asking for status-check codes. A decision counts its SMS inside its own transaction, so a decision refused for any reason counts nothing, and one refused by a limit changes nothing.

**Daily SMS cap (D25).** Every SMS calls `reserveSms` (notifications module), which raises today's `sms_daily_usage.sent` in one statement only while it is under `sms_setting.daily_cap`. At the cap OTP sending pauses (the public sees the normal message) and outbox messages stay PENDING until the next day's `sms.sweep`. The one request that reaches 80% and the one that reaches the cap each write an `alert` log line (D69; `observability.md`, "Finding a failure"); the staff overview shows the count against the cap. An outbox message counts on its first attempt only. The statement locks today's row until its transaction ends, so it never runs inside a transaction that also calls the provider; otherwise every SMS would wait for the slowest send.

**Phone OTP (#15, FR-2).** `requestPhoneChallenge` (verification module) refuses a number that isn't a Kenyan mobile, then checks Turnstile, then the rate limits, before anything is stored or sent. Each send creates a challenge valid for 5 minutes (database clock). Once its SMS is sent, it expires any earlier unverified challenge for the same phone and purpose, so only the newest code works; if the send fails or the daily cap pauses it, the code the member already has keeps working. The 6-digit code comes from the platform's secure random source and is stored as `code_hash` = HMAC-SHA256(`OTP_SECRET`, challenge id and code); it exists otherwise only in memory and in the SMS, and is never logged. `verifyPhoneChallenge` locks the row, compares in constant time and counts each wrong or malformed code; after 5 attempts even the right code is refused. An expired or already verified challenge is refused without using an attempt. A correct code sets `verified_at` and returns a random single-use token, stored only as `token_hash`. A token is spent in one `UPDATE … WHERE consumed_at IS NULL`, for the same phone and purpose, within 15 minutes of verification, inside the transaction that submits the form: a failed submission leaves it usable, a committed one spends it. For a registration, `redeemRegistrationVerification` spends a REGISTRATION token and, only if that succeeds, writes `PHONE_OTP` evidence and a `registration.verify_phone` audit entry, so evidence can't exist without a spent token for that phone. For the status check, `redeemStatusCheckVerification` spends a STATUS_CHECK token. Sending, checking and redeeming are not audited themselves (domain-model.md §3, "Not audited").

**Self-registration (#16, FR-1).** `submitSelfRegistration` (registration module) stores everything in one transaction: the registration (SUBMITTED, SELF, a random `REG-XXXXX` reference from an alphabet without 0, O, 1 and I, drawn again on a collision), revision 1 with the declarations and `privacy_notice_version`, the declared departments, the spent REGISTRATION token with its `PHONE_OTP` evidence, a `registration.submit` audit entry and the confirmation SMS in the outbox (sent after the response). `fwo_conflict` is set when the FWO belongs to a member (any status) or to another SUBMITTED or CORRECTION_REQUESTED registration's current revision (BR-03); `phone_conflict` when the phone belongs to an ACTIVE or INACTIVE member or to another open registration's current revision (BR-06, #158). Any other open registration with the same FWO number or phone is flagged too (`flagOthersSharing`: `fwo_conflict` or `phone_conflict`, a version bump and a `registration.flag_conflict` entry with the cause `another_registration`; #158, #163), so the queue's conflict filters find both of a pair and the administrator compares them (D33) or calls both people (D28). The flagging statement runs whether or not anything matches. Both checks go through the membership module, and the public sees the same result either way. The audit entry records the flags and counts, not a second copy of the personal details, which are in the revision.

**Assisted registration (#18, FR-3).** `submitAssistedRegistration` (registration module) stores the same records as self-registration in one transaction, through the same helpers (`intake.ts`): channel ASSISTED with `captured_by_user_id` (the officer) and `event_label`; revision 1 with `submitted_by_user_id` set to the officer and `no_personal_phone` when the member has no phone of their own (BR-06: then no phone number and no SMS). Evidence follows FR-3: with the member's phone at the desk, the officer sends a code (counted against the officer's hourly limit, 150 (D68), instead of the per-IP one, plus FR-2's per-phone limits, after Turnstile) and `redeemRegistrationVerification` spends it as `PHONE_OTP` with the officer as actor; without the phone, or with no personal phone, `recordInPersonVerification` writes `IN_PERSON` evidence (officer, event, no phone number: the number, if any, stays unverified) and a `registration.verify_in_person` audit entry. A phone that wasn't at the desk still gets the confirmation SMS, at a number no code has checked, so that submission first passes `checkDeskSms` (rule 8): Turnstile, then the officer's and the phone's hourly limits, shared with the codes. The `registration.submit` audit entry has the officer as actor and records the verification method and the officer's confirmations (read-back, verbal consent), not the details. Conflicts are flagged as for self-registration and never shown to the officer. The unfinished form is kept only in the officer's browser tab (sessionStorage), never on the server. The desk draws a random uuid per member, kept with that form, and it becomes `registration.id`: a retry after a lost response finds the stored registration (`findAssistedSubmission`, the capturing officer's only) and gets the same reference, and a copy that races past that check fails on `registration_pkey` and is answered from the stored row. No second registration, audit entry or SMS.

**Review and approval (#19, FR-4).** The queue (`listReviewQueue`, registration module) lists SUBMITTED registrations oldest first with FR-4's filters (HBC, channel, the FWO-conflict, phone-conflict and new-member flags, event); viewing it is not recorded (D31). `openRegistrationForReview` records `registration.view` before returning anything. Each decision runs in one transaction that locks the registration row (`SELECT … FOR UPDATE`) and requires the status SUBMITTED and the version the reviewer saw, so a concurrent decision waits and then fails as stale with a plain message; the update itself is also `WHERE version = $seen`. Approval (`approveRegistration`) refuses the capturing officer (BR-10), a registration with no FWO number (BR-16), a deactivated HBC or department, an FWO held by a member or by another open registration (BR-03: the reviewer sees its reference and rejects the duplicate first), and a phone held by a member or by another open registration: all *now*, checked again, whatever the flags said at submission. A phone on another open registration blocks approval too (BR-06, #158): the review page names that registration's reference, and the administrator calls both people (D28) and has one corrected or rejected first. It then creates the member through the membership module (`createMember`: the member, one open HBC period, DECLARED departments, a `member.create` audit entry), whose insert runs in a savepoint so `member_fwo_uq` or `member_phone_uq` (a race those checks can't see) come back as the same plain refusals. It sets the registration APPROVED with its member (the trigger sets `decided_at`), writes the decision and `registration.approve`, and queues the approval SMS, which first counts against the administrator's hourly limit (rule 8, #159; refused as `sms_limit_staff`, changing nothing). Reject and request-correction need a reason (3–500 characters, staff only), kept after retention redaction (BR-14), so the forms tell staff not to write names, phone or FWO numbers in it; a correction request queues the correction SMS, counted against the administrator's and the phone's hourly limits (`sms_limit_phone` too), a rejection sends none (FR-8). A member with no personal phone gets no SMS. Decisions are inserted naming only the columns app_runtime may insert (`registration_id, action, reason, actor_user_id`), as `audit.write` does, because Drizzle's `insert()` would also name `id` and `at`. Withdrawing (`withdrawRegistration`, #123, requirements §6) is the same kind of decision with a reason, taken by a Membership Administrator, but accepts CORRECTION_REQUESTED as well as SUBMITTED at the version seen, so a registration whose member never comes back for a correction can be closed; it writes the `WITHDRAW` decision and `registration.withdraw` (the status before, and the reason) and sends no SMS (FR-8). The withdrawn registration stops counting as open (BR-03, BR-06), and BR-14's redaction removes its details 12 months later. The review page offers it in both states; a correction's page links Membership Administrators there.

**New members' FWO numbers (#101, BR-16, D30).** A Membership Administrator (the Church Secretary) records the highest FWO number ever issued in `fwo_setting` (`setHighestFwoIssued`, registration module: digits only, leading zeros dropped (D61), inserted or updated in one statement, audited as `fwo_setting.update` with the old and new values, a counter filed under the setting and never written beside a registration's entries). It can't be set below a number the platform has issued: "issued by the platform" means a revision of a new member's registration that carries an FWO number, which only `issueFwoNumber` writes. FWO numbers are stored without leading zeros (D61), so the suggestion has none either: after 53 it is 54, and a Secretary who types "054" issues the same number. "The next number above" orders them as numbers (`::numeric`), not as text, so 100 comes after 99. The suggestion (`suggestFwoNumber`) is one more than the larger of the setting and every member's FWO number. Numbers typed on open registrations are left out: anyone can type one on the public form, and BR-03 refuses issuing a number another open registration holds anyway. Until the setting is recorded nothing can be issued: without it the suggestion could reuse an old number (D2).

On a SUBMITTED registration of a new member whose current revision has no FWO number, `issueFwoNumber` first locks the setting's row, so two numbers are never issued at once, then locks the registration at the version the reviewer saw, as decisions do. It refuses a number that isn't digits only (BR-01), belongs to a member (BR-02) or to another open registration (BR-03), or was issued by the platform before, to a registration since rejected or withdrawn (D2). Consent (D35, BR-15): while the member's revision carries the current privacy-notice version, the declarations, consent and version carry over; if the notice has changed since, the Secretary, who is with the member, ticks that the member agrees to the current notice, and the new revision records the current version; without the tick the number is refused. It then adds revision n + 1: every field of revision n with the FWO number and `submitted_by_user_id` set to the administrator, and the declared departments again. It moves `current_revision_no` on and bumps the version, records `FWO_CONFIRMED_BY_SECRETARY` evidence (the administrator, the time), raises `fwo_setting` to the issued number if it is higher, so it is never suggested again (D2), and writes one `registration.issue_fwo` audit entry: the revision number, whether the suggestion was taken, whether the setting was raised, the notice consented to when it changed, and the HBC id when the Secretary set it, never the number, so retention redaction removes every trace of it with the registration (BR-14). All in one transaction. The registration can then be approved (#19).

**New members without an HBC (#105, D49).** A new member who didn't know their HBC (D49, #105: stored with `hbc_id` null, allowed by `registration_revision_complete_check` only when `is_new_member`) gets it from `issueFwoNumber`: the Secretary chooses an active HBC with the number, `issueFwoNumber` refuses without one (`hbc_required`) or with an inactive one (`hbc_unavailable`), and the audit entry records the HBC id. Approval refuses a registration with no HBC (`no_hbc`, BR-04), as it refuses one with no FWO number, so every member has both. The review queue shows "HBC to be set", and the status check shows a received registration's HBC as to be set by the Church Secretary.

**Import of the parish list (#104, FR-13, D47).** A Membership Administrator uploads a CSV file at `/members/import` on the staff host. The file is read in memory and never stored: `decodeCsvFile` (membership module) accepts UTF-8 only, drops a byte-order mark and turns every line end into LF, because a browser posting text back turns line ends into CRLF and the preview and the confirmation must hash the same text. `parseCsv` reads RFC 4180 CSV with commas or semicolons, and `readImportFile` and `checkImportRows` check every row against the rules and the database: FWO number digits only (BR-01), its leading zeros dropped, so a file with 0042 and 42 repeats one number (D61), and held by no member (BR-02); name 2–120 characters counted as Postgres counts them (code points); no control characters; phone blank (no personal phone) or a Kenyan mobile held by no active or inactive member (BR-06, D20); an active HBC (BR-04) and active departments (BR-05), matched by name ignoring case, spaces and curly apostrophes, and never matched when two active units' names differ only in those ways; language `en` or `sw`, English when blank (D44). Rows sharing an FWO number or a phone within the file are all skipped: the file can't say which is right. The preview lists every skipped row's number and rule; nothing is stored. Confirming imports the text the preview returned (kept in the page's action state, not a form field) with its SHA-256 digest and the count shown, the date of the Vicar's consent confirmation and the tick. `importParishList` (registration module) runs one transaction: `importMembers` (membership module) checks every row again and refuses if the text or the count changed, or if nothing can be imported, answering with a fresh preview; then it writes one `member_import` row, every valid row as an ACTIVE member with `import_id`, its open HBC period and DECLARED departments, in bulk statements (the same records `createMember` writes for one approval), a `member.create` audit entry per member (`importId`, HBC, number of departments, no personal phone) and one `member_import.create` entry with the counts, through `audit.writeMany`. In the same transaction, `flagOpenRegistrations` gives SUBMITTED and CORRECTION_REQUESTED registrations whose current revision has an imported FWO number or phone `fwo_conflict` or `phone_conflict` (BR-03, BR-06) and a version bump, each with a `registration.flag_conflict` audit entry, so the review queue's filters find them. A FWO number or phone taken between the checks and the insert fails the unique index, and the whole import rolls back with a plain message to preview again. No SMS is sent. Phones are not marked as checked: the member table records no phone verification. Nothing from the file reaches the logs or error reports; refusals name a row number and a rule only.

**Corrections by staff (#21, FR-5, BR-09, D35).** A correction request (#19) has already sent the member an SMS asking them to contact the church office or visit the desk. A Registration Officer or a Membership Administrator (`requireStaff(["REGISTRATION_OFFICER", "MEMBERSHIP_ADMIN"])`, so a Super Administrator too) finds the registration at `/corrections` on the staff host (`listCorrections`: CORRECTION_REQUESTED, the longest waiting first; not recorded, D31), opens it (`openRegistrationForCorrection`: only a registration waiting for a correction is opened, recording `registration.view` as for review; anything else answers `not_waiting` before any personal data is read or the access recorded, so officers can't read other registrations through this page) and sees the administrator's reason, the current details and every earlier revision. `submitCorrection` (registration module) runs one transaction: it locks the registration at the version the staff member saw and requires CORRECTION_REQUESTED, so a second correction or a decision in between fails as stale; checks the fields as the desk does (`checkCorrection`), with "No personal phone" (BR-06) and an active HBC and departments (BR-04); and adds revision n + 1 with `submitted_by_user_id` set to the staff member and its declared departments. Whether the member is new carries over from revision n, and so does a new member's FWO number or its absence: only the Church Secretary enters it (`issueFwoNumber`, BR-16), so a correction never writes an FWO number on a new member's revision. A new member may keep the HBC unknown only while no number has been issued (D49, `hbc_required`). Consent follows D35 exactly as for issuing an FWO number: it carries over while the privacy notice is unchanged; otherwise the staff member ticks that the member agrees to the current notice and the revision records the current version. The registration goes back to SUBMITTED on the new revision with `fwo_conflict` and `phone_conflict` worked out again for the corrected details (BR-03, BR-06; the registration's own FWO number and phone never conflict with themselves), and a version bump; another open registration with the corrected FWO number or phone is flagged too, as at submission (#158, #163). One `registration.correct` audit entry names the changed details, never their values (BR-14). No decision row (the revision is the record) and no SMS. The review page lists the earlier revisions and marks `PHONE_OTP` evidence whose number a correction has since replaced.

**Member records (#22, FR-6, D20, D31).** A Membership Administrator (`requireStaff("MEMBERSHIP_ADMIN")`, so a Super Administrator too) works with members at `/members` on the staff host. The list (`listMembers`, membership module) shows members by name with their current HBC and status, filtered by HBC, department and status (ids in the URL, never personal data), and is not recorded (D31). The search (`searchMembers`) matches an FWO number however it is written (leading zeros don't count, D61), a phone in any Kenyan form (matched in E.164) or part of a name ignoring case (`%` and `_` are literal); its terms are posted, never put in a URL or a log (rule 2), and it records `member.search` with the number of results before answering. Opening a record (`openMember`) records `member.view` first, then shows the details, every HBC period and the open department memberships. Three changes, each needing a reason (3–500 characters) and each in one transaction that locks the member row at the version the administrator saw (`SELECT … FOR UPDATE`; a concurrent change waits, then fails as stale) and bumps the version: `editMemberDetails` changes the name, the phone (or no personal phone, BR-06), the SMS language and the departments (a removed department's period ends at `now()`; an added one opens DECLARED and must be active; one the member already has stays even if deactivated since), refusing a phone another active or inactive member holds through `member_phone_uq` in a savepoint (D20), and writes `member.edit` with the changed values before and after and the reason; `transferMemberHbc` ends the open HBC period and opens one in another active HBC at the same `now()` (ADR 0003), writing `member.transfer_hbc`; `changeMemberStatus` follows the lifecycle (`ACTIVE ⇄ INACTIVE`, either to `DECEASED` or `TRANSFERRED_OUT`), keeps the reason as `status_reason` and writes `member.change_status`. A change that changes nothing is refused, so no empty entry is written. The FWO number can't be changed (D2: a changed number would free the old one for reuse). A deceased or transferred-out member's record is closed: it can be opened but not changed, and their phone is released for another member because `member_phone_uq` counts active and inactive members only (D20); the record keeps no date of the change itself, so the retention job (#26) can count D45's year from the `member.change_status` entry. No SMS is sent. Open registrations are not re-flagged when a member's phone changes: approval checks the phone again (#19).

**HBCs and departments (#23, FR-9).** A Membership Administrator (`requireStaff("MEMBERSHIP_ADMIN")`, so a Super Administrator too) manages both at `/units` on the staff host: rename, move up or down, deactivate and reactivate. None is added there (D63): the parish's HBCs and departments are fixed, and a new one would come by a reviewed migration, as the first ones did. Nothing is deleted: registrations, members and audit entries refer to a unit by id, so a rename shows everywhere and the audit log keeps the old name. Each change (`renameUnit`, `moveUnit`, `setUnitActive`, organisation module) runs in one transaction that first locks every unit of its kind in sort order (`SELECT … FOR NO KEY UPDATE`), so changes to a kind queue and each sees the whole list. Not `FOR UPDATE`: that conflicts with the `FOR KEY SHARE` lock every foreign-key check takes, so it would block, and could deadlock with, registrations, approvals and imports that refer to a unit. A name is NFC, trimmed with single spaces, 2–80 characters (the tables' CHECK), without control or invisible format characters, and refused when another unit of the same kind has the same `unitKey` (case, spacing and curly quotes ignored): the import of the parish list matches units that way (FR-13), and `hbc_name_uq` / `department_name_uq` catch a race. A move swaps a unit with its neighbour and numbers the list 1, 2, 3… again. The last active HBC can't be deactivated (BR-04). Audit entries, in the same transaction: `<kind>.rename` (old and new name), `<kind>.reorder` (old and new position, one per unit whose position changed), `<kind>.deactivate` and `<kind>.activate`; `<kind>.create` entries remain in the log from before D63. A deactivated unit can't be chosen on new registrations, corrections, transfers or member edits (`checkUnitsForRegistration`, `listActive*`); members and registrations already in it keep it, but approval and issuing an FWO number check the units again, so a registration waiting for review that chose it can't be approved until it is corrected; the page says so, and reactivating undoes it. Viewing the page is not recorded (D31). The homepage's cached HBC list shows a change within six hours (#88).

**Staff accounts (#91, FR-10, D59).** Super Administrators (`requireStaff("SUPER_ADMIN")`) manage staff at `/staff` on the staff host; the functions are in the access module. `createStaffUser` checks the name (NFC, trimmed, single spaces, at most 200 characters, no control or format characters), the email (lowercased; `user_email_unique` catches a duplicate) and at least one role, then in one transaction inserts the user with `must_change_password` true, their Better Auth credential login with the hash of a generated temporary password (16 characters from 55 unambiguous letters and digits, in groups of four), a GLOBAL grant for each role, and the audit entries. The temporary password goes back to the Super Administrator's form once and is never stored or logged in clear. Every other change locks the staff user's row first (`FOR NO KEY UPDATE`, so a sign-in inserting a session doesn't wait) and refuses the Super Administrator's own account, except granting themselves a role: `grantRole` (refused as unchanged by `role_assignment_active_uq` if already held), `revokeRole` (sets `revoked_at`; revoking SUPER_ADMIN first locks every active SUPER_ADMIN grant `FOR UPDATE` and refuses the last one, so concurrent revokes queue and, under READ COMMITTED, the one that waited counts again without the grant just revoked), `resetSecondFactor` (deletes the `two_factor` row and sets `two_factor_enabled` false, so the next set-up is audited, and ends every session), `resetPassword` (a new temporary password and `must_change_password` true; ends every session) and `revokeSessions`. Roles and sessions are read on every request, so each change applies from the staff member's next page. `requireStaff` refuses with `password_change_required` while `must_change_password` is true, before the authenticator app is set up or after its code at sign-in; `/change-password` (`changeOwnPassword`, open to any staff member otherwise) checks the current password, takes a new one of 12–128 characters, clears the flag and ends the staff member's other sessions, in one transaction with `staff_user.change_password`. It is a server action, not Better Auth's `/change-password` endpoint, so it sits behind the same session checks as every other page; Better Auth's endpoint stays off. The account is bound to the person Cloudflare Access checked (D59, from the review of #148): signing in (`handleAuthRequest`) is refused, as a wrong password, for any email but the one in the Access JWT, and `requireStaff` revokes a session whose user's email isn't it (`identity_mismatch`, answered with a 404), so knowing someone's password, a temporary one included, is not enough to use their account. Compared lowercased; a token without an email (a service token) never matches; skipped only where Access is (loopback hosts in development and tests). Viewing the pages is not recorded (D31). To remove someone: revoke their roles, sign them out everywhere and take them off the Cloudflare Access allow-list.

**Export (#25, FR-12, D31, D47).** A Membership Administrator (`requireStaff("MEMBERSHIP_ADMIN")`, so a Super Administrator too) downloads one CSV file from the Members page. The form POSTs to a route handler at `/members/export`, never a GET, so no link, prefetch or reload runs an export. The handler refuses (404) a POST whose `Origin` isn't the staff portal (`isSameOriginPost`, `src/lib/hosts.ts`), as Next.js does for server actions: the session cookie is SameSite=Lax, which stops another site's POST but not a form on another page of the same site, such as the public site or staging. `exportActiveMembers` (membership module) reads every ACTIVE member, approved or imported (an imported member counts as approved, D47), by name: FWO number as stored (without leading zeros, D61), name, phone as `0712 345 678` (blank for no personal phone), the open HBC, and the open department memberships separated as in the import. The columns have the import's header names. Before returning the file it records `member.export` with the number of rows and entity id `*` (BR-12, D31): who, when and how many, never the contents; if the entry can't be written, there is no file. `toCsv` writes a UTF-8 byte-order mark (so Excel reads accented names), CRLF line ends and every field quoted, and gives any field starting with `=`, `+`, `-`, `@`, a tab or a carriage return a leading apostrophe, so a spreadsheet treats it as text, not a formula (CSV injection). The phone's local form needs no apostrophe, and its spaces keep Excel from reading it as a number. The response is `no-store`, and the file name carries only the date in Nairobi. The page tells staff to delete the file when done.

**Audit trail viewer (#24, FR-11, D31).** Administrators read the log through the audit module; the application still cannot change it. A registration's trail is at the foot of its review page and a member's at the foot of their record, for Membership Administrators and Super Administrators: `readTrail` (audit module) returns that entity type and id's entries, 50 a page, newest first by entry id (the order they were written), with their values; "Older entries" pages back (`?trail=<id>`, an entry id), so no entry is ever out of reach, even as each opening adds one. It is called only after `openRegistrationForReview` or `openMember` has recorded the opening (`registration.view`, `member.view`), so reading a trail is recorded as that access, and the trail lists every opening too. The full log at `/audit` is for Super Administrators only (`requireStaff("SUPER_ADMIN")`): `readLog` returns 50 entries at a time, newest first, paged by entry id (`?before=<id>`, an id, never personal data). There, the module, not the page, withholds every entry's values (before, after, reasons) except those of an allowlist of types known to hold no member's details: HBCs, departments, the FWO setting, staff users, the import's counts, and searches' and exports' counts (entity id `*`). Entries about a registration or member link to their record, whose page shows the values and records the opening. So the log is a list page and viewing it is not recorded (D31), yet no member's details are read through it without a trace. A new entity type (a Release 2 nomination, say) is withheld until it is reviewed and added to the allowlist (`VALUES_SHOWN_IN_LOG`). An entry redacted by retention (BR-14, D45) shows when its details were removed.

**Status check (#20, FR-7, D24, D48).** The page at `/registration/status` asks for a phone and an FWO number or reference (`parseStatusKey`: digits, leading zeros dropped, D61; a reference in any case), sends a STATUS_CHECK code through `requestPhoneChallenge` (Turnstile and the rate limits, rule 8), and only after the code is verified calls `checkRegistrationStatus` (registration module). It spends the token with `redeemStatusCheckVerification` and reads the record in the same transaction, so one code buys one answer and every guess at another number costs a new code. Matching, in order: an ACTIVE member with this phone and FWO number, approved or imported (`findActiveMemberForStatusCheck`, membership module): "Registered member"; otherwise the newest registration whose current revision has this phone and this FWO number or reference (given a reference, the member check runs first with that registration's FWO number, so a member always sees their member record whichever number they give): SUBMITTED is "Received", CORRECTION_REQUESTED, REJECTED and WITHDRAWN are "contact the church office", APPROVED is the member it created if still ACTIVE with this phone. Everything else, including inactive, deceased and transferred members and redacted registrations (no phone left), is the one same "not found" answer. A match shows the name and current HBC (D48), never the phone or departments. Nothing is audited (the reader is the member, not staff, and nothing changes but the token); logs carry the outcome only. The page is sent with `Cache-Control: no-store` (middleware) and keeps what was typed in the form posts, never the URL.

**OTP codes never go through the outbox.** The outbox keeps its parameters in the database until purged, and codes are stored only as a hash (rule 8). An OTP is sent directly through the provider after `reserveSms`; if it fails, the member asks for a new code. Every other SMS (FR-8) goes through the outbox.

## 3. Rules enforced outside constraints

| Rule | Where |
|---|---|
| Registrations start `SUBMITTED`; a final registration (APPROVED, REJECTED, WITHDRAWN) never changes status, `decided_at` or `member_id`; `decided_at` is the database clock; reference, channel and capturing officer never change (domain-model invariant 7) | `registration_guard` trigger (migration `0001_constraints.sql`) |
| A member's `created_at` and every HBC and department period's start and end are the database clock's; a closed period never changes; a department period is confirmed once, in place (#219) | `member_guard`, `member_hbc_assignment_guard` and `department_membership_guard` triggers and column grants (migration `0027`, §4 "The electorate's inputs"); the owner is exempt |
| Every member has at least one open HBC assignment | `createMember` (membership module), called by `approveRegistration`, creates it in the same transaction; integration test asserts no member without an open assignment |
| The capturing officer cannot approve (BR-10) | `approveRegistration` (registration module), integration and Playwright tests |
| HBC and department must be active on new registrations | Application validation: `checkUnitsForRegistration` in the organisation module, called inside the registration transaction |
| Every state change writes an audit entry | Application service, in the same transaction; integration tests per action |
| SMS go only to Kenyan mobile numbers | CHECK on every phone column, plus `normalizeKenyanPhone` (verification) before any rate limit, Turnstile check or SMS is spent |
| Optimistic concurrency on review actions | Row lock, then `UPDATE … WHERE id = $1 AND version = $2`; a changed version or zero rows updated = stale (#19) |

## 4. Database roles and privileges

| Role | Used by | Privileges |
|---|---|---|
| `app_owner` | Migrations only (CI deploy step) | Owns all objects |
| `ack_app` (login) | The application, through Hyperdrive, and local development | Member of `app_runtime` only; owns nothing; not superuser, no `CREATEROLE` or `CREATEDB`. Created or rotated with `pnpm db:app-login` (`docs/operations/environments.md`) |
| `ack_backup` (login) | Nightly backup and weekly drift check (GitHub Actions) | Member of `pg_read_all_data` only: reads every table, including staff credentials so a restore is complete; writes nothing; owns nothing. Created or rotated with `pnpm db:backup-login` (`docs/operations/backups-and-rollback.md`) |
| `app_runtime` | The application and background jobs | `SELECT, INSERT` on all tables; `UPDATE` on mutable tables only (including `sms_setting` and `sms_daily_usage`, migration 0005); no `UPDATE` or `DELETE` on `audit_entry`, `registration_revision`, `registration_decision`, `verification_evidence`, `member_import`; `DELETE` only on `phone_challenge`, `rate_limit_bucket`, `sms_outbox` and Better Auth's `session`, `verification`, `account`, `two_factor`, `staff_rate_limit` (expired sessions, second-factor resets and expired rate-limit rows); `INSERT` on `audit_entry` and `registration_decision` only for content columns, so the application cannot set `at` or `redacted_at`; `UPDATE` on `registration` only for review-workflow columns (not `reference`, `channel`, `captured_by_user_id`, `created_at`, `personal_data_redacted_at`); `UPDATE` on `member` only for `full_name`, `phone_e164`, `status`, `status_reason`, `language`, `updated_at` and `version` (migration 0012), so the application can't mark an existing member's details removed: only `redact_closed_member()` can. Its table-wide `INSERT` stays (Drizzle's `insert()` names every column), and the CHECKs keep any member row with `personal_data_redacted_at` closed, nameless and phoneless; `member_guard` refuses a `created_at` other than `now()`. `UPDATE` on `member_hbc_assignment` only for `valid_to`, and on `department_membership` only for `state`, `valid_to`, `confirmed_by_user_id` and `confirmed_at` (migration 0027), with guards that date periods by the database clock and keep closed ones fixed (§4, "The electorate's inputs") |
| `readonly_ops` | Super Administrators for investigations | `SELECT` only, except staff credentials (`account`, `session`, `verification`, `two_factor`); every session is logged by the provider |

```sql
REVOKE UPDATE, DELETE ON audit_entry, registration_revision,
                         registration_decision, verification_evidence FROM app_runtime;
REVOKE INSERT ON audit_entry, registration_decision FROM app_runtime;
GRANT INSERT (actor_type, actor_id, action, entity_type, entity_id, before, after, request_id)
  ON audit_entry TO app_runtime;
GRANT INSERT (registration_id, action, reason, actor_user_id) ON registration_decision TO app_runtime;
-- fwo_setting (#101): set and raised, never deleted.
GRANT SELECT, INSERT, UPDATE ON fwo_setting TO app_runtime;
GRANT SELECT ON fwo_setting TO readonly_ops;
-- member_import (#104) is a record of what happened: inserted, never changed.
GRANT SELECT, INSERT ON member_import TO app_runtime;
GRANT SELECT ON member_import TO readonly_ops;
REVOKE SELECT ON account, session, verification, two_factor FROM readonly_ops;
```

The full set of grants is in `src/db/migrations/0002_privileges_and_redaction.sql`.

Drizzle's `insert()` lists every column of the table and sends `DEFAULT` for the ones not given, so it cannot write `audit_entry` or `registration_decision` as `app_runtime`: the database refuses the columns `app_runtime` may not insert, such as `at`. Insert into these tables with an explicit column list instead, as `audit.write` does.

Retention redaction (BR-14) runs through one function owned by `app_owner`. The function checks eligibility itself, using only data the application cannot backdate, so the application role cannot use it to erase anything that isn't due:

- `registration.decided_at` is set by the `registration_guard` trigger from the database clock, and a final registration can never change status, decision time or member (§3);
- `registration_decision.at` cannot be written by `app_runtime` (column privileges);
- every table is schema-qualified and `pg_temp` is searched last, so a temporary table cannot stand in for a real one.

```sql
CREATE FUNCTION public.redact_expired_registration(p_registration_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.registration r
     SET personal_data_redacted_at = now()
   WHERE r.id = p_registration_id
     AND r.status IN ('REJECTED','WITHDRAWN')
     AND r.decided_at < now() - interval '12 months'
     AND r.personal_data_redacted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.registration_decision d
        WHERE d.registration_id = r.id
          AND d.action IN ('REJECT','WITHDRAW')
          AND d.at < now() - interval '12 months');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'registration % is not eligible for redaction', p_registration_id;
  END IF;

  UPDATE public.registration_revision
     SET full_name = NULL, fwo_number = NULL, phone_e164 = NULL,
         hbc_id = NULL, redacted_at = now()
   WHERE registration_id = p_registration_id;

  DELETE FROM public.registration_revision_department WHERE registration_id = p_registration_id;

  UPDATE public.verification_evidence
     SET phone_e164 = NULL, redacted_at = now()
   WHERE registration_id = p_registration_id;

  UPDATE public.audit_entry
     SET before = NULL, after = NULL, redacted_at = now()
   WHERE entity_type = 'registration' AND entity_id = p_registration_id::text;

  INSERT INTO public.audit_entry (actor_type, action, entity_type, entity_id)
  VALUES ('SYSTEM', 'registration.redact', 'registration', p_registration_id::text);
END $$;

REVOKE ALL ON FUNCTION public.redact_expired_registration(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redact_expired_registration(uuid) TO app_runtime;
```

**Former members (D45, #26).** `redact_closed_member(member_id)` is built the same way as `redact_expired_registration`. It removes a member's details only when the record is DECEASED or TRANSFERRED_OUT, not yet removed, and the latest `member.change_status` audit entry for it closed it with that status more than a year ago: the entry's `at` is the one date the application cannot set, so a status changed without its entry is never due. It keeps the FWO number (D2, BR-02), status, status reason, language and HBC history, and the reasons and statuses in audit entries, which lose only the keys that hold personal values. The daily job `retention.redact_members` (`redactClosedMembers`, audit module) finds the members due with the same condition and calls it for each. Removal on request, proposed in #74, would reuse its body once decided.

```sql
REVOKE UPDATE ON member FROM app_runtime;
GRANT UPDATE (full_name, phone_e164, status, status_reason, language, updated_at, version)
  ON member TO app_runtime;

CREATE FUNCTION public.redact_closed_member(p_member_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_registration_id uuid;
  v_personal_keys text[] := ARRAY['fullName', 'phoneE164', 'departmentIds'];
BEGIN
  UPDATE public.member m
     SET full_name = NULL, phone_e164 = NULL, personal_data_redacted_at = now(),
         updated_at = now(), version = m.version + 1
   WHERE m.id = p_member_id
     AND m.status IN ('DECEASED', 'TRANSFERRED_OUT')
     AND m.personal_data_redacted_at IS NULL
     AND (SELECT a.after ->> 'status' = m.status AND a.at < now() - interval '1 year'
            FROM public.audit_entry a
           WHERE a.entity_type = 'member'
             AND a.entity_id = m.id::text
             AND a.action = 'member.change_status'
           ORDER BY a.id DESC
           LIMIT 1)
  RETURNING m.source_registration_id INTO v_registration_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'member % is not eligible for removal', p_member_id;
  END IF;

  DELETE FROM public.department_membership WHERE member_id = p_member_id;

  UPDATE public.audit_entry
     SET before = before - v_personal_keys, after = after - v_personal_keys, redacted_at = now()
   WHERE entity_type = 'member' AND entity_id = p_member_id::text;

  -- The registration the member was approved from, if any: its revisions keep the FWO number
  -- and HBC, as the member record does.
  IF v_registration_id IS NOT NULL THEN
    UPDATE public.registration_revision
       SET full_name = NULL, phone_e164 = NULL, redacted_at = now()
     WHERE registration_id = v_registration_id;

    DELETE FROM public.registration_revision_department
     WHERE registration_id = v_registration_id;

    UPDATE public.verification_evidence
       SET phone_e164 = NULL, redacted_at = now()
     WHERE registration_id = v_registration_id;

    UPDATE public.audit_entry
       SET before = before - v_personal_keys, after = after - v_personal_keys,
           redacted_at = now()
     WHERE entity_type = 'registration' AND entity_id = v_registration_id::text;
  END IF;

  INSERT INTO public.audit_entry (actor_type, action, entity_type, entity_id)
  VALUES ('SYSTEM', 'member.redact', 'member', p_member_id::text);
END $$;

REVOKE ALL ON FUNCTION public.redact_closed_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redact_closed_member(uuid) TO app_runtime;
```

**The electorate's inputs (#219).** The electorate is frozen from `member.created_at` (D22), the HBC periods and the department periods (D54, §7.6), so the application must not be able to choose those dates. For every role but the tables' owner, the database clock dates them, and a period, once closed, never changes:

- a member's `created_at` is the insert's `now()`;
- an HBC or department period starts at the insert's `now()`, open (`valid_to` NULL), and a department period starts DECLARED: a confirmation never starts a period (§7.6, D62);
- a period is closed once, at the update's `now()`; it never reopens and its member, unit and start never change;
- a department period is confirmed in place, DECLARED → CONFIRMED with `confirmed_at` the update's `now()`, only while it is open; a confirmation can't be undone or rewritten by the application.
- a department period is confirmed only on its department's signed list (#171, D62): `confirmed_in_election_id` names a DEPARTMENT election of that department, with nominations open, whose list check was recorded in the same transaction (`recorded_at = now()`); the period began no later than that election's nominations opened, and its member was created before then and is `ACTIVE` or `INACTIVE`. `confirmed_in_election_id` changes only with the confirmation; the owner clears it when D51 removes that list check (§7.10, §7.11).

The paths that change these tables do exactly that: approval (`createMember`), the import (D47), a member edit that removes or adds a department, an HBC transfer (one `now()` closes the old period and starts the new), and the roster confirmation (#171). `app_runtime` keeps its table-wide `INSERT` (Drizzle's `insert()` names every column and sends `DEFAULT`, which is `now()`), so the triggers check the values; its `UPDATE` on the two period tables is narrowed to the columns those paths change. A guard refuses with `check_violation`; it never rewrites the value, so a code path that sends another date fails loudly. The owner is exempt (`pg_has_role(current_user, <table owner>, 'USAGE')`, true for the owner and a superuser): migrations, `redact_closed_member()` (which deletes a former member's department periods), and the scripts and test helpers run with owner credentials that date demo members' approval and periods back (`testing:seed-elections`, the end-to-end tests). Who signed a confirmation, and on what date, is the list check its `confirmed_in_election_id` names: a department's roster is confirmed on the same signed sheet as its list check (§7.11), so the period carries no copy of the signer, and D51's removal of the list check takes them away. The foreign key to `election_list_check` is in a custom migration (`0036`), since the schema files can't import each other both ways.

```sql
REVOKE UPDATE ON member_hbc_assignment, department_membership FROM app_runtime;
GRANT UPDATE (valid_to) ON member_hbc_assignment TO app_runtime;
GRANT UPDATE (state, valid_to, confirmed_by_user_id, confirmed_at)
  ON department_membership TO app_runtime;
GRANT UPDATE (confirmed_in_election_id) ON department_membership TO app_runtime;   -- #171, 0036

CREATE FUNCTION public.member_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF NEW.created_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a member''s created_at is the database clock' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER member_guard
  BEFORE INSERT ON public.member
  FOR EACH ROW EXECUTE FUNCTION public.member_guard();

CREATE FUNCTION public.member_hbc_assignment_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS DISTINCT FROM now() OR NEW.valid_to IS NOT NULL THEN
      RAISE EXCEPTION 'an HBC period starts now, open' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'HBC period % is closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.hbc_id IS DISTINCT FROM OLD.hbc_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
    RAISE EXCEPTION 'HBC period % can only be closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'an HBC period closes now' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER member_hbc_assignment_guard
  BEFORE INSERT OR UPDATE ON public.member_hbc_assignment
  FOR EACH ROW EXECUTE FUNCTION public.member_hbc_assignment_guard();

CREATE FUNCTION public.department_membership_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS DISTINCT FROM now() OR NEW.valid_to IS NOT NULL
       OR NEW.state <> 'DECLARED' THEN
      RAISE EXCEPTION 'a department period starts now, open and declared'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'department period % is closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
    RAISE EXCEPTION 'department period % can only be confirmed or closed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS NOT NULL AND NEW.valid_to IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a department period closes now' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.state, NEW.confirmed_by_user_id, NEW.confirmed_at, NEW.confirmed_in_election_id)
       IS DISTINCT FROM
     (OLD.state, OLD.confirmed_by_user_id, OLD.confirmed_at, OLD.confirmed_in_election_id) THEN
    IF NOT (OLD.state = 'DECLARED' AND NEW.state = 'CONFIRMED'
            AND NEW.confirmed_at IS NOT DISTINCT FROM now()) THEN
      RAISE EXCEPTION 'a department period is confirmed once, now' USING ERRCODE = 'check_violation';
    END IF;
    -- #171, D62 (migration 0036): on its department's signed list, recorded in this transaction
    -- while nominations are open, declared before they opened, by a member who can be listed.
    IF NOT EXISTS (
      SELECT 1 FROM public.election_list_check c
        JOIN public.election e ON e.id = c.election_id
        JOIN public.member m ON m.id = NEW.member_id
       WHERE c.election_id = NEW.confirmed_in_election_id
         AND c.recorded_at = now()
         AND e.status = 'NOMINATIONS_OPEN' AND e.scope_type = 'DEPARTMENT'
         AND e.department_id = NEW.department_id
         AND OLD.valid_from <= e.nominations_opened_at
         AND m.created_at < e.nominations_opened_at
         AND m.status IN ('ACTIVE', 'INACTIVE')) THEN
      RAISE EXCEPTION 'a department period is confirmed on its department''s signed list'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER department_membership_guard
  BEFORE INSERT OR UPDATE ON public.department_membership
  FOR EACH ROW EXECUTE FUNCTION public.department_membership_guard();
```

## 5. Seed data (migration, idempotent)

```sql
INSERT INTO hbc (name, sort_order) VALUES
  ('Jordan',1), ('Judea',2), ('Galilaya',3), ('Samaria',4), ('Zion Leisure',5),
  ('Zion Bombolulu',6), ('Zion Freretown',7), ('Damascus',8), ('Jerusalem',9),
  ('Bethlehem B',10), ('Bethlehem A',11)
ON CONFLICT ((lower(name))) DO NOTHING;

INSERT INTO department (name, sort_order) VALUES
  ('Mother''s Union',1), ('KAMA / AMF',2), ('Kiswahili Choir',3), ('English Choir',4),
  ('KAYO',5), ('Children Ministry',6), ('Evangelism',7), ('G.F.S.',8)
ON CONFLICT ((lower(name))) DO NOTHING;
```

Seeds for staff users are never committed. The first Super Administrator is created with a one-off command run with the owner's connection string, `pnpm staff:bootstrap` (`docs/operations/environments.md` §8); it refuses once an active Super Administrator exists.

## 6. Housekeeping jobs (Cloudflare Cron Triggers and Queues, ADR 0002)

Neon suspends compute after 5 idle minutes and bills by the hour awake. A job that touches the database every minute would keep it awake all month (about 180 CU-hours, more than the Free plan's 100). So jobs touch the database only when there is work, or once a day.

| Job | Schedule | Action |
|---|---|---|
| `sms.dispatch` | Immediately after each write (in the same request, after commit); retries through a Cloudflare Queue with delays | Send the PENDING row; on failure enqueue a delayed retry with backoff; after the queue's 5 attempts the row stays PENDING for `sms.sweep` |
| `sms.sweep` | Daily | Re-enqueue PENDING rows older than 15 minutes, in batches of 100 (a lost retry, the daily retry after an outage, messages paused by yesterday's cap); mark rows PENDING for 7 days FAILED (`expired`) |
| `sms.balance` | Daily | Read the Mobile Sasa balance (SMS units); write an `alert` log line (D69) when it is below `sms_setting.low_balance_units` |
| `otp.purge` | Daily | Delete `phone_challenge` rows older than 24 hours |
| `ratelimit.purge` | Daily | Delete expired buckets |
| `sms.purge` | Daily | Delete outbox rows older than 90 days |
| `session.purge` | Daily | Delete Better Auth `session` and `verification` rows past their expiry, and `staff_rate_limit` counters untouched for a day (#26) |
| `retention.redact` | Daily | Call `redact_expired_registration` for each eligible registration |
| `retention.redact_members` | Daily | Call `redact_closed_member` for each member marked deceased or transferred out more than a year ago (D45, #26) |
| `elections.remove_records` | Daily | Call `remove_election_records` for each election whose final result is more than a week old, and `remove_election_nominations` for each whose result is more than two weeks old, unless a complaint holds it (D51–D53, §7.10, #121) |

The Worker entry is `src/jobs/worker.ts` (#10). The daily Cron Trigger (`0 1 * * *`, 04:00 in Mombasa) runs the jobs in `src/jobs/daily.ts` in turn, each with its own database handle. A failing job is logged and raised as an `alert` line (D69), and the rest still run. All are implemented (#10, #13, #14, #26, #121). What each kind of personal data is kept for, everywhere it lives, is in `docs/compliance/retention-schedule.md`. Jobs get the Worker's env and the queue binding, for the SMS secrets and the sweep. Queue messages carry `{ type, id }` only; the consumer acknowledges malformed or unknown messages and retries failed ones after 30 s, 1, 2 and 4 minutes: five attempts in all (`max_retries: 4`). A handler is told when it is on its last attempt, so it can record the failure (e.g. mark an SMS FAILED, as §6 requires).

**SMS sending (#14, D43).** `enqueueSms` writes the outbox row in the caller's transaction; after the commit, `sendNow` sends it from Next.js `after()` with a database handle of its own (the request's handle is closed by another `after()` task running at the same time), and on anything but a send queues `sms.dispatch` in 30 seconds; the queue then backs off (30 s, 1, 2, 4 minutes). A message is never lost to an outage (FR-8): a failure the provider may recover from (timeout, network, 5xx, balance, token) leaves the row PENDING, and after the queue's attempts the daily `sms.sweep` retries it each day. A row is FAILED only when the provider rejects the request (`0422`), a delivery report says undeliverable, or it has been PENDING for 7 days (`expired`). The row is locked (`FOR UPDATE SKIP LOCKED`) during a send, so a message is never sent twice at once. The outbox id goes to Mobile Sasa as the v2 `trackingId`; Mobile Sasa refuses the same text to the same number once it has been delivered that day (`0409`), which the outbox treats as sent. That stops most double sends on retry, though a retry while the first is still queued with the carrier can still go out. `last_error` holds only codes (`0422`, `http_502`, `timeout`, `expired`, a delivery status), never provider text. Account problems (balance, token, sender) write an `alert` log line (D69). The daily jobs run at 04:00 Nairobi time, so messages held by yesterday's cap reach members then.

**Delivery reports.** Mobile Sasa POSTs each delivery status to `/api/webhooks/sms-delivery`, signed with the webhook secret (`X-MobileSasa-Signature: t=…,v1=HMAC-SHA256("<t>.<raw body>")`). Reports with a bad signature or a timestamp more than 5 minutes off are refused (401) before anything is read. Delivered marks the row DELIVERED; Failed, Rejected, Expired and Unreachable mark a SENT row FAILED; a DELIVERED row never changes again. The body carries the member's phone number and is never logged. Delivery status changes are not audited: the outbox row is the record (FR-8), and it is purged after 90 days.

## 7. Elections (Release 2)

Built from `domain-model.md` §4 and ADR 0004. #32 adds the tables in §7.1 (migrations `0017` and `0018`); #33 adds the electorate, §7.6 (migrations `0019` and `0020`); #35 adds participation, the pilot's paper check-in and paper totals, §7.7 (migrations `0021` and `0022`); #34 adds online voting, §7.8 (migrations `0023` and `0024`); #36 adds the pilot's results, §7.9 (migrations `0025` and `0026`); #121 adds the removal after the result and complaints, §7.10 (migrations `0028` and `0029`); #139 adds the election safeguards, §7.11 (migrations `0030` and `0031`); #206 keeps Super Administrator and Election Committee Member apart, §7.12 (migration `0032`); #228 adds re-runs and writes office holders, §7.13 (migrations `0033` and `0034`); #228 shows official results to members on `/vote`, §7.14 (no migration). §7.5 sketches what later issues add; each settles its tables here before its migration.

### 7.1 Schema (#32)

```sql
-- ---------------------------------------------------------------- elections
CREATE TABLE election_round (           -- D56: the HBC, department and PCC elections of one cycle
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title               text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 120),
  created_by_user_id  text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE election (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id                  uuid REFERENCES election_round(id),
  is_pilot                  boolean NOT NULL DEFAULT false,
  title                     text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 120),
  scope_type                text NOT NULL CHECK (scope_type IN ('HBC','DEPARTMENT','PARISH')),
  hbc_id                    uuid REFERENCES hbc(id),
  department_id             uuid REFERENCES department(id),
  status                    text NOT NULL DEFAULT 'DRAFT'
                            CHECK (status IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED',
                                              'VOTING_OPEN','VOTING_CLOSED','TALLIED',
                                              'RESULTS_DECLARED')),
  -- false: electronic check-in only, no online ballots (D37's fallback).
  online_voting             boolean NOT NULL DEFAULT true,
  voting_opens_at           timestamptz,
  voting_closes_at          timestamptz,
  -- Set by election_guard from the database clock at each transition; never by the application.
  nominations_opened_at     timestamptz,   -- the moment D22 and D54 count from
  nominations_closed_at     timestamptz,   -- the freeze (invariant 5)
  voting_closed_at          timestamptz,
  -- ADR 0004 §1: the election's HPKE public key, a raw uncompressed P-256 point.
  public_key                bytea CHECK (public_key IS NULL OR
                                         (length(public_key) = 65 AND get_byte(public_key, 0) = 4)),
  public_key_fingerprint    bytea GENERATED ALWAYS AS (substring(sha256(public_key) FROM 1 FOR 16)) STORED,
  key_confirmed_by_user_id  text,
  key_confirmed_at          timestamptz,
  ballots_shuffled_at       timestamptz,   -- set only by shuffle_ballots()
  created_by_user_id        text NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  version                   integer NOT NULL DEFAULT 0,
  CHECK (is_pilot = (round_id IS NULL)),                       -- D56: a pilot belongs to no round
  CHECK ((scope_type = 'HBC') = (hbc_id IS NOT NULL)),
  CHECK ((scope_type = 'DEPARTMENT') = (department_id IS NOT NULL)),
  CHECK (voting_opens_at IS NULL OR voting_closes_at IS NULL OR voting_closes_at > voting_opens_at),
  CHECK ((key_confirmed_at IS NULL) = (key_confirmed_by_user_id IS NULL)),
  CHECK (key_confirmed_at IS NULL OR public_key IS NOT NULL),
  -- Voting needs its window, and online voting a confirmed key (ADR 0004 §1).
  CHECK (status IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED') OR
         (voting_opens_at IS NOT NULL AND voting_closes_at IS NOT NULL AND
          (NOT online_voting OR key_confirmed_at IS NOT NULL)))
);

CREATE TABLE position (                 -- D55: seeded from the scope's template with the election
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id  uuid NOT NULL REFERENCES election(id),
  title        text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 80),
  sort_order   integer NOT NULL,
  seats        integer NOT NULL DEFAULT 1 CHECK (seats = 1),   -- D16
  UNIQUE (election_id, title),
  UNIQUE (election_id, sort_order),
  UNIQUE (id, election_id)                                     -- for candidate's composite key
);

CREATE TABLE candidate (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id             uuid NOT NULL,
  election_id             uuid NOT NULL REFERENCES election(id),
  round_id                uuid REFERENCES election_round(id),  -- copied from the election by candidate_guard
  member_id               uuid NOT NULL REFERENCES member(id),
  source                  text NOT NULL CHECK (source IN ('PRE','FLOOR')),   -- D17
  nominated_by_member_id  uuid NOT NULL REFERENCES member(id),  -- who may nominate and second is open (Q33)
  seconded_by_member_id   uuid NOT NULL REFERENCES member(id),
  status                  text NOT NULL DEFAULT 'NOMINATED'
                          CHECK (status IN ('NOMINATED','ACCEPTED','WITHDRAWN','TIED',
                                            'ELECTED','NOT_ELECTED')),
  entered_by_user_id      text NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  version                 integer NOT NULL DEFAULT 0,
  FOREIGN KEY (position_id, election_id) REFERENCES position(id, election_id)
);
-- One standing nomination per member per position; a withdrawn one may be followed by another.
CREATE UNIQUE INDEX candidate_position_member_uq
  ON candidate (position_id, member_id) WHERE status <> 'WITHDRAWN';
-- D56, invariant 8: at most one live candidacy per member per round, and none after being
-- elected in it (with candidate_guard's check of office_holder, which outlives D52's removal).
CREATE UNIQUE INDEX candidate_one_per_round_uq
  ON candidate (round_id, member_id)
  WHERE round_id IS NOT NULL AND status IN ('NOMINATED','ACCEPTED','TIED','ELECTED');
CREATE INDEX candidate_election_idx ON candidate (election_id);

CREATE TABLE office_holder (            -- D52: kept permanently; written with the results (#36)
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id  uuid NOT NULL REFERENCES election(id),
  position_id  uuid NOT NULL UNIQUE REFERENCES position(id),   -- one seat (D16)
  round_id     uuid NOT NULL REFERENCES election_round(id),    -- never a pilot (D52)
  member_id    uuid NOT NULL REFERENCES member(id),
  declared_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX office_holder_one_per_round_uq ON office_holder (round_id, member_id);

-- ADR 0004 §2. No member reference and no timestamp (rule 7). Exact shape is the same in both.
CREATE TABLE ballot_cast (              -- the cast box
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id  uuid NOT NULL REFERENCES election(id),
  ciphertext   bytea NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192)
);
CREATE TABLE ballot (                   -- shuffled ballots
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id  uuid NOT NULL REFERENCES election(id),
  ciphertext   bytea NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192)
);
CREATE INDEX ballot_election_idx ON ballot (election_id);

-- D62: the Election Committee Member role names the person's member record, or records that
-- they have none, so the database can refuse a committee member's candidacy.
ALTER TABLE role_assignment
  ADD COLUMN member_id        uuid REFERENCES member(id),
  ADD COLUMN no_member_record boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT role_assignment_role_check,
  ADD CONSTRAINT role_assignment_role_check CHECK (role IN
    ('SUPER_ADMIN','MEMBERSHIP_ADMIN','REGISTRATION_OFFICER','ELECTION_COMMITTEE_MEMBER')),
  ADD CONSTRAINT role_assignment_member_link_check CHECK (
    CASE WHEN role = 'ELECTION_COMMITTEE_MEMBER'
         THEN (member_id IS NOT NULL) <> no_member_record AND scope_type = 'GLOBAL'
         ELSE member_id IS NULL AND NOT no_member_record END);
```

### 7.2 Rules enforced by triggers and functions (migration `0018`)

Every trigger and function is `SET search_path = pg_catalog, pg_temp` with tables schema-qualified. Refusals raise these SQLSTATEs, which the elections module turns into refusal reasons:

| SQLSTATE | Meaning |
|---|---|
| `EL001` | Not allowed in the election's current status (wrong transition, a locked field, a nomination outside NOMINATIONS_OPEN) |
| `EL002` | An election committee member can't be a candidate, and a live candidate can't be made one (D62) |
| `EL003` | Already elected in this round (D56, invariant 8, against `office_holder`) |
| `EL004` | Nominations can't close while a nomination is neither accepted nor withdrawn |
| `EL005` | The election isn't open for online votes (`cast_ballot`) |
| `EL006` | Ballots aren't shuffled yet, or already are (`shuffle_ballots`, `count_ballots`, `export_ballots`) |
| `EL007` | Nominations can't close while an accepted candidate isn't in the electorate (invariant 6, `freeze_electorate`, §7.6) |
| `EL008` | The member can no longer vote: their record is not `ACTIVE` or `INACTIVE` (D71; `voter_participation_guard`, `pilot_paper_checkin_guard`, §7.7) |
| `EL009` | The member votes in person: they had no personal phone when the electorate was frozen (E1; `voter_participation_guard`, §7.8) |
| `EL010` | The election can't be tallied until every contested position's totals are confirmed (`election_guard`, §7.9) |

| Rule | Where |
|---|---|
| A new election is DRAFT, with no key, transition times or shuffle time | `election_guard` (insert) |
| Status moves one step forward only: DRAFT → NOMINATIONS_OPEN → NOMINATIONS_CLOSED → VOTING_OPEN → VOTING_CLOSED → TALLIED → RESULTS_DECLARED | `election_guard` |
| `nominations_opened_at`, `nominations_closed_at` and `voting_closed_at` are set from the database clock at their transition, and never otherwise change | `election_guard` |
| Round, pilot flag, scope and creator never change | `election_guard` |
| Title, online voting and the voting window change only up to NOMINATIONS_CLOSED | `election_guard` |
| The public key is entered, or replaced, only in NOMINATIONS_CLOSED; replacing it clears the fingerprint confirmation; it is fixed from VOTING_OPEN on (ADR 0004 §1) | `election_guard` |
| The fingerprint confirmation is recorded only in NOMINATIONS_CLOSED | `election_guard` |
| Nominations close only when every nomination is accepted or withdrawn | `election_guard`, `EL004` |
| `ballots_shuffled_at` is set once, by `shuffle_ballots` | `election_guard`; `app_runtime` has no `UPDATE` on the column |
| Positions are added only while the election is DRAFT, and never change | `position_guard`; `app_runtime` has no `UPDATE` on `position` |
| A nomination is entered only in NOMINATIONS_OPEN, as NOMINATED or ACCEPTED; `election_id` and `round_id` come from the position | `candidate_guard` |
| Who, which position, source, nominator, seconder and enterer never change | `candidate_guard` |
| Status: NOMINATED → ACCEPTED or WITHDRAWN, and ACCEPTED → WITHDRAWN, only in NOMINATIONS_OPEN. ACCEPTED → TIED, ELECTED or NOT_ELECTED, and TIED → ELECTED or NOT_ELECTED, only in TALLIED or RESULTS_DECLARED (#36). Nothing else (invariant 5) | `candidate_guard` |
| No live candidacy (NOMINATED, ACCEPTED, TIED, ELECTED) for a member who holds an office in that round from another election (D56) | `candidate_guard`, `EL003` |
| No live candidacy for a member linked to an active Election Committee Member grant; no such grant for a member with a NOMINATED, ACCEPTED or TIED candidacy (D62) | `candidate_guard` and `role_assignment_guard`, `EL002`. Both lock the member row (`FOR NO KEY UPDATE`) first, so a grant and a nomination for the same person queue rather than race |
| A role grant's role, user and member link never change; only `revoked_at` does, once (a revoked grant is never revived) | `role_assignment_guard` |
| A nomination, a change of candidacy or a new position waits for a change of the election's status, and the reverse, so closing nominations sees every nomination (EL004, invariant 5) | `candidate_guard` and `position_guard` read the election `FOR SHARE` |
| Online ballots go only into the cast box, under the election row's lock, while VOTING_OPEN, online voting is on and `clock_timestamp()` is inside the window | `cast_ballot` (ADR 0004 §2), `EL005` |
| Ballots move to `ballot` once, in random order with new ids, after voting closes; the cast box is truncated when empty | `shuffle_ballots`, `EL006` |
| Ballots are counted and exported only after shuffling; each export is audited | `count_ballots`, `export_ballots`, `EL006` |
| Every state change writes an audit entry: `election_round.create`; `election.create`, `.update`, `.open_nominations`, `.close_nominations` (with the frozen electorate's size: eligible, online and manual counts, §7.6), `.open_voting`, `.close_voting`, `.set_public_key`, `.confirm_key_fingerprint`; `candidate.nominate`, `.accept`, `.withdraw`. The functions write `election.shuffle_ballots` (with the count) and `election.export_ballots` themselves, with the request id. Named here for later issues (ADR 0004): `election.vote`, the online vote's entry, recording election, member and channel only, never the ballot (#34); `election.destroy_key`, the committee's record that the keyholders destroyed the key. The results' entries are in §7.9 (#36) | Elections module, in the same transaction |

```sql
CREATE FUNCTION public.cast_ballot(p_election_id uuid, p_ciphertext bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE e record;
BEGIN
  -- FOR SHARE needs UPDATE privilege on the table: the owner has it (ADR 0004 §2).
  SELECT status, online_voting, voting_opens_at, voting_closes_at INTO e
    FROM public.election WHERE id = p_election_id FOR SHARE;
  -- clock_timestamp(), not now(): a vote that waited for the lock must not pass after close.
  IF NOT FOUND OR e.status <> 'VOTING_OPEN' OR NOT e.online_voting
     OR clock_timestamp() < e.voting_opens_at OR clock_timestamp() >= e.voting_closes_at THEN
    RAISE EXCEPTION 'election is not open for online votes' USING ERRCODE = 'EL005';
  END IF;
  INSERT INTO public.ballot_cast (election_id, ciphertext) VALUES (p_election_id, p_ciphertext);
END $$;

-- shuffle_ballots(p_election_id uuid, p_actor_user_id text, p_request_id text DEFAULT NULL) RETURNS integer: locks the election
-- FOR UPDATE, refuses (EL006) unless VOTING_CLOSED and not yet shuffled, locks ballot_cast
-- ACCESS EXCLUSIVE, copies the election's ballots into ballot ORDER BY gen_random_uuid() with
-- new ids, deletes them from ballot_cast, truncates ballot_cast if it is empty, sets
-- ballots_shuffled_at and writes election.shuffle_ballots with the count.
-- count_ballots(p_election_id uuid) RETURNS integer: refuses (EL006) unless shuffled.
-- export_ballots(p_election_id uuid, p_actor_user_id text, p_request_id text DEFAULT NULL)
--   RETURNS TABLE (public_key bytea, ciphertext bytea): refuses (EL006) unless shuffled;
--   writes election.export_ballots with the count; returns the ballots in stored order (ctid).
-- The full bodies are in migration 0018.
```

### 7.3 Privileges (#32)

The table-wide grants of migration `0002` covered only the tables that existed then, so each election table gets its own:

```sql
GRANT SELECT, INSERT ON election_round, election, position, candidate TO app_runtime;
-- Read only: written by record_office_holder() (#228, §7.13), which also adds its composite
-- foreign key to position.
GRANT SELECT ON office_holder TO app_runtime;
GRANT UPDATE (title, status, online_voting, voting_opens_at, voting_closes_at, public_key,
              key_confirmed_by_user_id, key_confirmed_at, updated_at, version)
  ON election TO app_runtime;
GRANT UPDATE (status, updated_at, version) ON candidate TO app_runtime;
GRANT SELECT ON election_round, election, position, candidate, office_holder TO readonly_ops;

-- ballot_cast and ballot: no grant to app_runtime or readonly_ops (ADR 0004 §2). This is the
-- deliberate exception to "readonly_ops reads every table without credentials": never add one.

REVOKE ALL ON FUNCTION public.cast_ballot(uuid, bytea), public.shuffle_ballots(uuid, text, text),
                       public.count_ballots(uuid), public.export_ballots(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cast_ballot(uuid, bytea), public.shuffle_ballots(uuid, text, text),
                          public.count_ballots(uuid), public.export_ballots(uuid, text, text)
  TO app_runtime;
```

`app_runtime` has no `DELETE` on any election table. `office_holder` is never changed. `ack_backup` still reads the ballot tables through `pg_read_all_data`; ADR 0004 §2 disables its login during voting and keeps the cast box out of backups (#36).

### 7.4 Who may do what (elections module)

Authorisation is checked in the module functions (rule 1), with `isAllowed`:

| Work | Role |
|---|---|
| Create rounds and elections; edit an election up to NOMINATIONS_CLOSED; open and close nominations; enter nominations, including floor nominations as presiding officer; record acceptance and withdrawal; open and close voting; find a member to pick as candidate, nominator, seconder or a committee member's own record, by FWO number or name, never by phone and with no phone returned (#204; each search is recorded with its count, D31) | Election Committee Member or Super Administrator |
| Tally an election and declare its results (#36), seeing the result it declares | Election Committee Member or Super Administrator |
| Create a re-run for an official election's tied position (#228, D77) | Election Committee Member or Super Administrator |
| Enter the public key; record the fingerprint confirmation; count and export ballots; enter and confirm online totals; see a pilot's comparison with paper; record the key's destruction (#36) | Election Committee Member only (ADR 0004 §5: the technical lead, a Super Administrator, holds no key role) |
| Check a member in; enter and confirm paper totals (#35, D72) | Election Committee Member only |
| Print an HBC's or department's list, record its list check, and see the integrity report (#139, D58, D62) | Election Committee Member only |
| Grant and revoke Election Committee Member, naming the member record or recording that there is none; never to a Super Administrator, and Super Administrator never to a committee member (D76, §7.12) | Super Administrator |

A Super Administrator does not satisfy Election Committee Member, unlike Membership Administrator.

### 7.5 Tables the next issues add (sketch, settled by each issue here first)

- **`online_tally` and `election_turnout` (#36):** settled in §7.9.
- **The online vote (#34):** settled in §7.8.
- **`election_complaint` and a pilot's kept comparison (#121):** settled in §7.10 (`election_complaint`, `position_totals`).
- **Re-runs and office holders (#228):** settled in §7.13 (`election.kind`, `parent_election_id`, `rerun_position_id`; `electorate_members` returns the parent's electorate for a re-run, so the freeze copies it; `office_holder` written by the database).

### 7.6 The electorate (#33)

Who may vote in an election is frozen when its nominations close (invariant 5), from membership as it stood when they opened (D22, D54, Q25) and member status at the freeze (D71). The app only reads it.

```sql
CREATE TABLE electorate_entry (
  election_id     uuid NOT NULL REFERENCES election(id),
  member_id       uuid NOT NULL REFERENCES member(id),
  remote_allowed  boolean NOT NULL,           -- E1: a personal phone at the freeze, so may vote online
  CONSTRAINT electorate_entry_pkey PRIMARY KEY (election_id, member_id)
);
CREATE INDEX electorate_entry_member_idx ON electorate_entry (member_id);

CREATE FUNCTION public.electorate_members(p_election_id uuid)
RETURNS TABLE (member_id uuid, remote_allowed boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, m.phone_e164 IS NOT NULL
    FROM public.election e
    JOIN public.member m
      ON m.created_at < e.nominations_opened_at
     AND m.status IN ('ACTIVE', 'INACTIVE')
   WHERE e.id = p_election_id
     AND e.nominations_opened_at IS NOT NULL
     AND CASE e.scope_type
           WHEN 'PARISH' THEN true
           WHEN 'HBC' THEN EXISTS (
             SELECT 1 FROM public.member_hbc_assignment a
              WHERE a.member_id = m.id AND a.hbc_id = e.hbc_id
                AND a.valid_from <= e.nominations_opened_at
                AND (a.valid_to IS NULL OR a.valid_to > e.nominations_opened_at))
           WHEN 'DEPARTMENT' THEN EXISTS (
             SELECT 1 FROM public.department_membership d
              WHERE d.member_id = m.id AND d.department_id = e.department_id
                AND d.state = 'CONFIRMED'
                AND d.valid_from <= e.nominations_opened_at
                AND (d.valid_to IS NULL OR d.valid_to > e.nominations_opened_at))
           ELSE false
         END
$$;

-- ---------------------------------------------------------------- the freeze
-- When an election moves from NOMINATIONS_OPEN to NOMINATIONS_CLOSED, in the same statement:
-- writes electorate_entry from electorate_members(), then refuses (EL007), undoing the close,
-- if an ACCEPTED candidate is not in it. election_guard has already refused a close while a
-- nomination is undecided (EL004). The status moves one step forward only, so this runs once
-- per election; app_runtime may only read electorate_entry, so the snapshot never changes after.
CREATE FUNCTION public.freeze_electorate()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.electorate_entry (election_id, member_id, remote_allowed)
  SELECT NEW.id, x.member_id, x.remote_allowed FROM public.electorate_members(NEW.id) x;

  IF EXISTS (SELECT 1 FROM public.candidate c
              WHERE c.election_id = NEW.id AND c.status = 'ACCEPTED'
                AND NOT EXISTS (SELECT 1 FROM public.electorate_entry ee
                                 WHERE ee.election_id = NEW.id AND ee.member_id = c.member_id)) THEN
    RAISE EXCEPTION 'every accepted candidate must be in the electorate' USING ERRCODE = 'EL007';
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER election_freeze_electorate
  AFTER UPDATE OF status ON public.election
  FOR EACH ROW
  WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED')
  EXECUTE FUNCTION public.freeze_electorate();

-- ---------------------------------------------------------------- privileges (§7.3)
-- Read only: written by freeze_electorate(), removed by #121's job as the owner (D51).
GRANT SELECT ON electorate_entry TO app_runtime, readonly_ops;
REVOKE ALL ON FUNCTION public.electorate_members(uuid), public.freeze_electorate() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.electorate_members(uuid) TO app_runtime, readonly_ops;
```

| Rule | Where |
|---|---|
| Eligible: a member created (approved from a registration, or imported, D47) before `nominations_opened_at` (D22), whose status is `ACTIVE` or `INACTIVE` (D71); for an HBC election, with an HBC period of that HBC covering `nominations_opened_at`; for a department election, with a `CONFIRMED` membership of that department covering it (E4, D62: a declared membership never votes, and one that began later can't count); for the parish, every such member (D54). Not a member the list check removed from this election (D58, §7.11). `remote_allowed` is `phone_e164 IS NOT NULL` (E1). Nothing before nominations open. A confirmation (#171, on the department's signed list, §7.11) updates the member's open DECLARED period in place (`state`, `confirmed_by_user_id`, `confirmed_at`, `confirmed_in_election_id`) and never starts a new period: a period begun after nominations opened can't count, so a confirmation entered during nominations, as D62's list check is, would otherwise drop the member. The application can't backdate any of these inputs: `created_at` and every period's start and end are the database clock's, and a closed period never changes (#219, §4 "The electorate's inputs") | `electorate_members(p_election_id)`: `LANGUAGE sql STABLE`, the caller's rights; the module reads it to show the committee how many are eligible, and which candidates, while nominations are open |
| When the status moves from NOMINATIONS_OPEN to NOMINATIONS_CLOSED, in the same statement, the electorate is written from `electorate_members`; then, if an ACCEPTED candidate is not in it, the close is refused and undone (invariant 6, `EL007`). A candidate marked `DECEASED` or `TRANSFERRED_OUT` while nominations are open must be withdrawn first (D71) | `election_freeze_electorate`, an `AFTER UPDATE OF status` trigger, `WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED')`, running `freeze_electorate()` (`SECURITY DEFINER`) |
| Written once: the status moves one step forward only, so the trigger fires once per election. Never changed after: `app_runtime` and `readonly_ops` may only read it. A member marked `DECEASED` or `TRANSFERRED_OUT` after the freeze stays in it (D71); #34 and #35 refuse their vote | Grants below |
| The close's audit entry records the electorate's size: eligible, online (`remote_allowed`) and manual counts, never who | Elections module, `advanceElection` |
| Removed one week after the final result, as the owner (D51) | `remove_election_records`, §7.10 |

```sql
GRANT SELECT ON electorate_entry TO app_runtime, readonly_ops;   -- nothing else, to either
REVOKE ALL ON FUNCTION public.electorate_members(uuid), public.freeze_electorate() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.electorate_members(uuid) TO app_runtime, readonly_ops;
```

The committee's election page (`getElection`) carries the electorate's size, a preview while nominations are open and the frozen counts after. While nominations are open it also marks each candidate in it or not, so a candidate who would refuse the close shows before anyone tries; after the freeze every accepted candidate is in it (invariant 6). Who is in it is not listed there: the printed list for the list check is its own page (§7.11, D58, D62). `testing:seed-elections` dates its demo members' approval a day back, so they are in the demo electorates, and `--remove` deletes the electorates with the elections.

### 7.7 Election day: participation, check-in and paper totals (#35)

Who voted, the pilot's record of a paper ballot after an online vote (D38), and the paper totals (D72). Election Committee Members only (§7.4).

```sql
CREATE TABLE voter_participation (       -- who voted; invariant 2: one row per member per election
  election_id          uuid NOT NULL,
  member_id            uuid NOT NULL,
  channel              text NOT NULL CHECK (channel IN ('ONLINE','MANUAL')),
  recorded_by_user_id  text,             -- the committee member who checked the member in
  voted_at             timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  CONSTRAINT voter_participation_pkey PRIMARY KEY (election_id, member_id),
  CONSTRAINT voter_participation_electorate_fk FOREIGN KEY (election_id, member_id)
    REFERENCES electorate_entry (election_id, member_id),
  CHECK ((channel = 'MANUAL') = (recorded_by_user_id IS NOT NULL))
);

CREATE TABLE pilot_paper_checkin (       -- D38: a pilot's online voter took a paper ballot too
  election_id          uuid NOT NULL,
  member_id            uuid NOT NULL,
  recorded_by_user_id  text NOT NULL,
  checked_in_at        timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  CONSTRAINT pilot_paper_checkin_pkey PRIMARY KEY (election_id, member_id),
  CONSTRAINT pilot_paper_checkin_participation_fk FOREIGN KEY (election_id, member_id)
    REFERENCES voter_participation (election_id, member_id)
);

ALTER TABLE candidate ADD CONSTRAINT candidate_id_position_uq UNIQUE (id, position_id);

CREATE TABLE paper_tally (               -- D72: one line per accepted candidate, ABSTAIN and SPOILT
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id           uuid NOT NULL REFERENCES election(id),
  position_id           uuid NOT NULL,
  line                  text NOT NULL CHECK (line IN ('CANDIDATE','ABSTAIN','SPOILT')),
  candidate_id          uuid,
  votes                 integer NOT NULL CHECK (votes BETWEEN 0 AND 100000),
  entered_by_user_id    text NOT NULL,
  entered_at            timestamptz NOT NULL DEFAULT now(),  -- set by the guard
  confirmed_by_user_id  text,
  confirmed_at          timestamptz,                         -- set by the guard
  FOREIGN KEY (position_id, election_id) REFERENCES position (id, election_id),
  FOREIGN KEY (candidate_id, position_id) REFERENCES candidate (id, position_id),
  CHECK ((line = 'CANDIDATE') = (candidate_id IS NOT NULL)),
  CHECK ((confirmed_at IS NULL) = (confirmed_by_user_id IS NULL)),
  CHECK (confirmed_by_user_id IS NULL OR confirmed_by_user_id <> entered_by_user_id)  -- two officers
);
CREATE UNIQUE INDEX paper_tally_candidate_uq ON paper_tally (position_id, candidate_id) WHERE line = 'CANDIDATE';
CREATE UNIQUE INDEX paper_tally_other_uq ON paper_tally (position_id, line) WHERE line <> 'CANDIDATE';
```

| Rule | Where |
|---|---|
| A participation is recorded only while the election is VOTING_OPEN; the election row is read `FOR SHARE`, so closing voting waits for it, and the reverse | `voter_participation_guard` (`BEFORE INSERT`), `EL001` |
| An `ONLINE` participation only in an election with online voting (D37's fallback has none) | `voter_participation_guard`, `EL005` |
| Not for a member whose record is no longer `ACTIVE` or `INACTIVE`: they stay in the electorate but can't vote or be checked in (D71) | `voter_participation_guard`, `pilot_paper_checkin_guard`, `EL008` |
| One participation per member per election, across both channels: a check-in refuses a member who voted online, and an online vote is refused after a check-in (invariant 2). Only a member in the electorate (D72) | The primary key; the foreign key to `electorate_entry` |
| A check-in isn't held to the online voting window (`voting_opens_at`, `voting_closes_at`): the committee closes voting when the paper queue is done. `cast_ballot` holds online votes to it | Design |
| The pilot's paper check-in: only at a pilot, while VOTING_OPEN, for a member whose participation is `ONLINE`; once per member (D38) | `pilot_paper_checkin_guard`, `EL001`; the primary key |
| `voted_at`, `checked_in_at`, `entered_at` and `confirmed_at` come from the database clock | The three guards |
| Participation and the pilot's paper check-in never change | `app_runtime` may only read and insert them |
| Paper totals are entered, entered again and confirmed only while the election is VOTING_CLOSED | `paper_tally_guard` (`BEFORE INSERT OR UPDATE`), `EL001` |
| Only for a contested position (two or more ACCEPTED candidates, E3); a candidate line only for an ACCEPTED candidate of that position | `paper_tally_guard`, `EL001`; the composite foreign key |
| A new line is unconfirmed. An unconfirmed line's votes may be entered again; confirming changes nothing else; a confirmed line never changes. Whoever entered a line can't confirm it (D72) | `paper_tally_guard`, `EL001`; `paper_tally_two_officers_check` |
| A position's lines are entered together (every accepted candidate, ABSTAIN and SPOILT) and confirmed together | Elections module (`enterPaperTally`, `confirmPaperTally`), under the election row's lock |
| The totals aren't compared with the check-ins: the page shows both. At a pilot they differ by the people outside the electorate who vote on paper (D72) | Elections module, `getPaperTally` |
| Audit entries, on the election: `election.check_in` (member and channel), `election.pilot_paper_check_in` (member), `election.enter_paper_tally` (position, votes per candidate, abstentions, spoilt; the earlier figures as `before` when entered again), `election.confirm_paper_tally` (position). A voter search is `member.search` with its number of results (D31) | Elections module, in the same transaction |
| Removed one week after the final result, as the owner: participation, the pilot's paper check-ins and the audit entries about them (D51); candidate lines of `paper_tally` and the per-candidate counts in its audit entries (D52). ABSTAIN and SPOILT lines are kept (D72) | `remove_election_records`, §7.10 |

```sql
GRANT SELECT, INSERT ON voter_participation, pilot_paper_checkin, paper_tally TO app_runtime;
GRANT UPDATE (votes, entered_by_user_id, confirmed_by_user_id) ON paper_tally TO app_runtime;
GRANT SELECT ON voter_participation, pilot_paper_checkin, paper_tally TO readonly_ops;
```

The check-in (`checkIn`) inserts the `MANUAL` participation with `ON CONFLICT DO NOTHING`. That waits for an online vote being recorded for the same member, then inserts nothing, and the module reads what is there: at an official election the check-in is refused (`already_voted_online`); at a pilot it records the paper ballot in `pilot_paper_checkin` and tells the officer. A second check-in is `already_checked_in`. The voter search (`findVoters`) reads only the election's electorate, by FWO number or name, and returns names and FWO numbers with each member's state, never a phone number. The full trigger bodies are in migration `0022`.

### 7.8 Online voting (#34)

`/vote` (D27, D57, ADR 0004). No new table: an online vote is a `voter_participation` row (`ONLINE`, §7.7), a ballot in the cast box through `cast_ballot` (§7.2) and an audit entry, in one transaction (invariant 1).

```sql
-- One phone code per sitting (D57): the code's purpose.
ALTER TABLE phone_challenge DROP CONSTRAINT phone_challenge_purpose_check,
  ADD CONSTRAINT phone_challenge_purpose_check
    CHECK (purpose IN ('REGISTRATION','STATUS_CHECK','VOTE'));

-- voter_participation_guard (§7.7) gains, for an ONLINE row, after its other checks:
--   IF NEW.channel = 'ONLINE' AND EXISTS (SELECT 1 FROM public.electorate_entry ee
--        WHERE ee.election_id = NEW.election_id AND ee.member_id = NEW.member_id
--          AND NOT ee.remote_allowed) THEN RAISE ... USING ERRCODE = 'EL009';
-- (A member not in the electorate is still refused by the foreign key, §7.7.) Migration 0024.
```

| Rule | Where |
|---|---|
| A sitting starts with one code sent to the phone typed with the FWO number (Turnstile and the rate limits of FR-2, rule 8). The code's token isn't spent by a vote: it is the sitting, good for 15 minutes from the code being verified (`TOKEN_VALID_SECONDS`, #15), for that phone only. After that the member asks for a new code (D57: "stop and return later with a new code") | Verification module, `checkVoteSitting`; `phone_challenge.purpose = 'VOTE'` |
| The voter is the member whose FWO number and phone are both those typed (D27; a phone is one member's, D20), whose record is `ACTIVE` or `INACTIVE` (D71). Any non-match, and a member with nothing open to vote in, get the same answer (rule 3) | Elections module, `findVoterElections`, `castOnlineVote` |
| Listed: every election in `VOTING_OPEN` with online voting on, inside its window, whose electorate holds the member with `remote_allowed` (E1), with at least one contested position (E3); each marked voted or not, whichever channel. No counts (D57) | `findVoterElections` |
| Only a member who had a personal phone at the freeze votes online; the rest vote in person (E1) | `voter_participation_guard`, `EL009`; the module checks first, so the member sees it plainly |
| A ballot answers every contested position (E3) in the election, with an accepted candidate of that position or an abstention, and nothing else | `castOnlineVote` |
| Encrypted in the server action, to the election's public key, which must equal the key pinned for that election in the Worker's `ELECTION_PUBLIC_KEYS` var (ADR 0004 §1). If it differs, nothing is written and an operator alert goes out (`reportError`) | `castOnlineVote`; `pinnedKeyFor` (elections module), read by `pinnedElectionKey` in `src/app/_lib/env.ts` |
| In one transaction: the participation first, so the primary key refuses a second vote or a vote after a check-in (invariant 2); then `cast_ballot`, which refuses after close (`EL005`); then the audit entry. A refusal undoes all three | `castOnlineVote` |
| The ballot's format: `online-ballot.ts` (election id, then each contested position's id and the candidate chosen or an abstention, padded to 512 bytes; 593 bytes encrypted) | Elections module; the offline tool reads the same (#36) |
| Audit: `election.vote`, the PUBLIC actor, on the election, with the member and the channel only, never the ballot, its ciphertext or a choice (ADR 0004 §2) | `castOnlineVote` |
| Nothing about a choice, the ciphertext or the cast row in logs, alerts or responses: logs carry the outcome only | `/vote` server action |


### 7.9 Results: online totals, the tally and the declaration (#36)

After voting closes (ADR 0004 §2–§3, §7): the committee checks online ballots against online participation and downloads the ballot export for the offline tally; one committee member enters the tally's totals per position and another confirms them, as with paper (§7.7); the election is tallied, then its results are declared. At a pilot, paper alone gives the result, and the online totals are entered only after it is declared, then compared with paper (D38, invariant 7, Q27).

```sql
ALTER TABLE election
  -- Set by election_guard from the database clock when the results are declared: the final
  -- result's date that D51–D53 and #121 count from (at a pilot, the paper result's).
  ADD COLUMN results_declared_at       timestamptz,
  -- ADR 0004 §7: the committee's record that the keyholders destroyed the key.
  ADD COLUMN key_destroyed_by_user_id  text,
  ADD COLUMN key_destroyed_at          timestamptz,   -- set by election_guard
  ADD CONSTRAINT election_key_destroyed_check
    CHECK ((key_destroyed_at IS NULL) = (key_destroyed_by_user_id IS NULL)),
  ADD CONSTRAINT election_key_destroyed_needs_key_check
    CHECK (key_destroyed_at IS NULL OR public_key IS NOT NULL);

CREATE TABLE online_tally (              -- the offline tally's totals: paper_tally without SPOILT
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id           uuid NOT NULL REFERENCES election(id),
  position_id           uuid NOT NULL,
  line                  text NOT NULL CHECK (line IN ('CANDIDATE','ABSTAIN')),
  candidate_id          uuid,
  votes                 integer NOT NULL CHECK (votes BETWEEN 0 AND 100000),
  entered_by_user_id    text NOT NULL,
  entered_at            timestamptz NOT NULL DEFAULT now(),  -- set by the guard
  confirmed_by_user_id  text,
  confirmed_at          timestamptz,                         -- set by the guard
  FOREIGN KEY (position_id, election_id) REFERENCES position (id, election_id),
  FOREIGN KEY (candidate_id, position_id) REFERENCES candidate (id, position_id),
  CHECK ((line = 'CANDIDATE') = (candidate_id IS NOT NULL)),
  CHECK ((confirmed_at IS NULL) = (confirmed_by_user_id IS NULL)),
  CHECK (confirmed_by_user_id IS NULL OR confirmed_by_user_id <> entered_by_user_id)  -- two officers
);
CREATE UNIQUE INDEX online_tally_candidate_uq ON online_tally (position_id, candidate_id) WHERE line = 'CANDIDATE';
CREATE UNIQUE INDEX online_tally_abstain_uq ON online_tally (position_id) WHERE line = 'ABSTAIN';

CREATE TABLE election_turnout (          -- D53: counts only, kept permanently
  election_id   uuid PRIMARY KEY REFERENCES election(id),
  eligible      integer NOT NULL CHECK (eligible >= 0),
  voted_online  integer NOT NULL CHECK (voted_online >= 0),
  voted_manual  integer NOT NULL CHECK (voted_manual >= 0),
  voted_both    integer CHECK (voted_both >= 0),            -- a pilot's only (D38); NULL otherwise
  recorded_at   timestamptz NOT NULL DEFAULT now()
);
```

A position's **standing candidates** are its candidates that weren't withdrawn: ACCEPTED until the declaration, then ELECTED, NOT_ELECTED or TIED (no nomination is still NOMINATED once nominations close). A position is **contested** with two or more (E3).

| Rule | Where |
|---|---|
| Online totals are entered, entered again and confirmed only for an election with online voting whose ballots are shuffled: at an official election while VOTING_CLOSED; at a pilot only once its results (paper alone) are declared, RESULTS_DECLARED (D38, invariant 7) | `online_tally_guard` (`BEFORE INSERT OR UPDATE`), `EL001` |
| Only for a contested position; a candidate line only for a standing candidate of that position. A new line is unconfirmed; an unconfirmed line may be entered again; confirming changes nothing else; a confirmed line never changes; whoever entered a line can't confirm it | `online_tally_guard`, `EL001`; `online_tally_two_officers_check` |
| A position's lines are entered together (every standing candidate and ABSTAIN) and confirmed together, as paper totals are; the confirmation carries the figures the confirming member saw, and fails as stale if they changed | Elections module (`enterOnlineTally`, `confirmOnlineTally`), under the election row's lock |
| Neither tally is refused when it differs from participation or from the other: the page shows online ballots (`count_ballots`) beside online participation, and each position's online total beside both. A difference is a red flag for the committee to record (ADR 0004 §3) | Elections module, `getOnlineTally` |
| At a pilot, the ballots are exported only once its results are declared, so the offline tally can't run before (D38) | `export_ballots`, `EL001`; the module checks first |
| VOTING_CLOSED → TALLIED only when every contested position has confirmed paper totals and, at an official election with online voting, confirmed online totals (and its ballots are shuffled, §7.2) | `election_guard`, new `EL010` |
| TALLIED → RESULTS_DECLARED sets `results_declared_at` from the database clock; nothing else sets it, and it never changes | `election_guard` |
| At the declaration, in the same transaction, each position's outcome sets its standing candidates' status: with one standing candidate (unopposed, E3) ELECTED; with two or more, the most votes ELECTED and the rest NOT_ELECTED, or, when two or more share the most, those TIED and the rest NOT_ELECTED (a re-run decides, #228). Votes are paper plus online at an official election, and paper alone at a pilot: the paper result names who was elected, the online result never does (D52) | Elections module, `advanceElection`; `candidate_guard` allows these changes only in TALLIED or RESULTS_DECLARED (§7.2) |
| At the declaration, in the same statement, the turnout is written from the frozen electorate, participation and, at a pilot, the paper check-ins after an online vote (`voted_both`) | `election_record_turnout`, an `AFTER UPDATE OF status` trigger running `record_turnout()` (`SECURITY DEFINER`); the application only reads `election_turnout` |
| A pilot's comparison with paper (Q27): per contested position, each standing candidate's online and paper votes and abstentions, and whether they agree, meaning the same candidate wins, or the same candidates tie; with the turnout, members who voted both ways among them. Election Committee Members only (D57), once a position's online totals are confirmed | Elections module, `getOnlineTally` |
| The key's destruction is recorded once, only once the results are declared and only for an election with a key; `key_destroyed_at` comes from the database clock (ADR 0004 §7) | `election_guard`, `EL001` |
| Audit entries, on the election: `election.tally` and `election.declare_results` (each position's outcome as candidate ids, and the turnout counts, never a vote count); `election.enter_online_tally` (position and the ballots the totals account for, never the votes per candidate or the abstentions: those are the committee's alone (D57), and the audit log is the Super Administrator's; the earlier count as `before` when entered again), `election.confirm_online_tally` (position); `election.destroy_key`. `election.export_ballots` is written by the function (§7.2) | Elections module, in the same transaction |
| Removed one week after the final result (`results_declared_at`), as the owner: `ballot` rows and online totals' candidate lines (D52, ADR 0004 §7). At a pilot the comparison's outcome and the totals per position are kept in `position_totals`, and the online result is removed in full (D52). `election_turnout` is kept | `remove_election_records`, §7.10 |

```sql
GRANT SELECT, INSERT ON online_tally TO app_runtime;
GRANT UPDATE (votes, entered_by_user_id, confirmed_by_user_id) ON online_tally TO app_runtime;
GRANT SELECT ON election_turnout TO app_runtime;   -- written only by record_turnout()
GRANT SELECT ON online_tally, election_turnout TO readonly_ops;
GRANT UPDATE (key_destroyed_by_user_id, key_destroyed_at) ON election TO app_runtime;
REVOKE ALL ON FUNCTION public.record_turnout() FROM PUBLIC;
```

`app_runtime` has no `UPDATE` on `results_declared_at`: only the guard sets it, as with the other transition times. The full trigger bodies, and `election_guard` and `export_ballots` as replaced, are in migration `0026`.

**The ballot export** (`ballot-export.ts`, the format the offline tool reads, #227) is a POST to `/election-day/<id>/online/export` on the staff host, never a GET, since `export_ballots` audits each one; the response is never cached. It holds the election's public key, the ballot's positions in order (the contested ones) with their standing candidates' ids and names, online participation, and the shuffled ciphertexts in stored order. It names candidates and holds ballots, so the committee saves it straight to the keyholders' USB stick (ADR 0004 §3).

### 7.10 Removal after the result, and complaints (#121)

D51 and D52 remove an election's records about people one and two weeks after its final result (`results_declared_at`, §7.9; at a pilot, the paper result's), unless a complaint is open (D53). The turnout (D53) is already written at the declaration (`record_turnout`, §7.9), so it exists before anything is removed, and the removal refuses an election without it. Who records a complaint as open, and settles it, is D74 (Q29).

```sql
ALTER TABLE election
  ADD COLUMN records_removed_at      timestamptz,   -- set only by remove_election_records()
  ADD COLUMN nominations_removed_at  timestamptz;   -- set only by remove_election_nominations()

-- Elected candidates are kept, without who nominated and seconded them (D52).
ALTER TABLE candidate
  ALTER COLUMN nominated_by_member_id DROP NOT NULL,
  ALTER COLUMN seconded_by_member_id DROP NOT NULL,
  ADD CONSTRAINT candidate_nomination_check CHECK (
    (nominated_by_member_id IS NOT NULL AND seconded_by_member_id IS NOT NULL)
    OR (nominated_by_member_id IS NULL AND seconded_by_member_id IS NULL AND status IN ('ELECTED', 'TIED')));

CREATE TABLE position_totals (           -- D52, D72, Q27: a contested position's totals, kept
  position_id         uuid PRIMARY KEY,
  election_id         uuid NOT NULL REFERENCES election(id),
  paper_ballots       integer NOT NULL CHECK (paper_ballots >= 0),       -- every paper line
  paper_abstentions   integer NOT NULL CHECK (paper_abstentions >= 0),
  paper_spoilt        integer NOT NULL CHECK (paper_spoilt >= 0),
  online_ballots      integer CHECK (online_ballots >= 0),               -- NULL: no confirmed online totals
  online_abstentions  integer CHECK (online_abstentions >= 0),
  online_agrees       boolean,   -- a pilot's comparison with paper (Q27); NULL when not compared
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (position_id, election_id) REFERENCES position (id, election_id),
  CHECK ((online_ballots IS NULL) = (online_abstentions IS NULL)),
  CHECK (online_agrees IS NULL OR online_ballots IS NOT NULL)
);

CREATE TABLE election_complaint (        -- D53, D74: while one is open, nothing is removed
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id         uuid NOT NULL REFERENCES election(id),
  opened_by_user_id   text NOT NULL,
  opened_at           timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  settled_by_user_id  text,
  settled_at          timestamptz,                          -- set by the guard
  CHECK ((settled_at IS NULL) = (settled_by_user_id IS NULL))
);
CREATE UNIQUE INDEX election_complaint_open_uq ON election_complaint (election_id)
  WHERE settled_at IS NULL;
```

The complaint holds no text: what it is about, and who raised it, stays on the committee's paper record, so the table never names anyone. One record holds the whole election, ballots included (D53 "the records it concerns": the result is the election's as a whole).

| Rule | Where |
|---|---|
| **One week (D51, D52).** Due when the election is RESULTS_DECLARED, `results_declared_at` is more than 7 days ago, its turnout is recorded, no complaint about it is open, at an official election no candidate of it is TIED (a re-run decides, and reuses the electorate, D51; #228 makes the re-run's result the final one), and it hasn't been done. A pilot's tie doesn't wait (D75): the paper result is the official one and its rules settled the tie on paper, so the declared result is final in the system. In one transaction, under the election row's lock: (1) `position_totals` is written for each contested position from its confirmed paper totals and, where confirmed, its online totals, with at a pilot whether online and paper put the same candidates first (as `sameWinner` does, §7.9); (2) the pilot's paper check-ins, participation and the electorate are deleted, and `memberId` is removed from the `election.check_in`, `election.pilot_paper_check_in` and `election.vote` entries; (3) the candidate lines of `paper_tally` are deleted, and so are the online totals' candidate lines, or at a pilot all its online lines (the online result in full, D52), and `votes` is removed from the `election.enter_paper_tally` entries; (4) the election's rows in `ballot` and `ballot_cast` are deleted (ADR 0004 §7); (5) `records_removed_at` is set and `election.remove_records` written with the counts removed. ABSTAIN and SPOILT lines of `paper_tally`, and an official election's online ABSTAIN lines, are kept (D72) | `remove_election_records(p_election_id)`, `SECURITY DEFINER`, owned by `app_owner`; refuses with `EL011` when not due |
| **Two weeks (D52).** Due when the one-week removal is done, `results_declared_at` is more than 14 days ago, no complaint is open, and it hasn't been done. In one transaction: every candidate of the election that wasn't elected (NOT_ELECTED, WITHDRAWN) is deleted, with its audit entries' values (`before` and `after` set NULL, as BR-14 does); an elected candidate, and a pilot's tied candidate (so its result still reads as a tie, D75), is kept, without who nominated and seconded them, and those two keys are removed from its `candidate.nominate` entry; `nominations_removed_at` is set and `election.remove_nominations` written with the counts (`removed`, `kept`) | `remove_election_nominations(p_election_id)`, the same way; `EL011` when not due. `candidate_guard` lets only an ELECTED or TIED candidate's nominator and seconder be cleared, both at once, once its election's `nominations_removed_at` is set |
| What is due is decided by the database from dates the application cannot set: `results_declared_at` (only `election_guard` sets it, §7.9), the complaint's times (its guard), the candidates' status (`candidate_guard`). `app_runtime` may not update `records_removed_at` or `nominations_removed_at` and may not delete from any election table, so it can't remove early, skip a removal or bring one back | Grants below; the functions' checks |
| Who signed a list check (D62) goes with the electorate: #139 adds `election_list_check` and `election_list_removal` to `remove_election_records` (§7.11); #171 clears `confirmed_in_election_id` on the department periods confirmed on it first, so who signed a roster goes too, and the confirmation itself stays | §7.11, migration `0036` |
| After the one-week removal nothing about the result can be entered again: online totals (`online_tally_guard`) and the ballot export (`export_ballots`) refuse (`EL001`) | Migration `0029` |
| A complaint is recorded as open only while the election is RESULTS_DECLARED and its nominations aren't removed yet, at most one open at a time; it is settled once, never reopened; `opened_at` and `settled_at` are the database clock's. The election row is read `FOR SHARE`, so a complaint and a removal of the same election queue rather than race | `election_complaint_guard` (`BEFORE INSERT OR UPDATE`), `EL001`; `election_complaint_open_uq` |
| Election Committee Members and Super Administrators record a complaint as open and settle it (D74), on the election's page | Elections module, `openComplaint`, `settleComplaint` |
| Audit: `election.open_complaint` and `election.settle_complaint` (the complaint's id), the hold and its release (D53); `election.remove_records` and `election.remove_nominations`, written by the functions as SYSTEM, with counts only | Elections module; the functions |
| The daily job `elections.remove_records` (`removeDueElectionRecords`) finds the elections due for either removal with the same conditions and calls the function for each, each in its own transaction; it reports how many were removed, held by a complaint, or wait for a re-run. An official election waiting for a re-run past the week keeps records the privacy notice says go after a week, so the job raises an alert for it every day until then (`attention`, D69). Idempotent: a done removal is never selected again | `src/jobs/daily.ts`, §6 |
| After the removal, the staff pages read the kept counts: the turnout from `election_turnout`, a position's totals from `position_totals` and, from one week on, only who was elected (at a pilot, or who tied) | Elections module (`readTallies`, `getElectionDay`, `getResults`, `getOnlineTally`) |

```sql
GRANT SELECT ON position_totals TO app_runtime, readonly_ops;     -- written only by the function
GRANT SELECT, INSERT ON election_complaint TO app_runtime;
GRANT UPDATE (settled_by_user_id, settled_at) ON election_complaint TO app_runtime;
GRANT SELECT ON election_complaint TO readonly_ops;
REVOKE ALL ON FUNCTION public.remove_election_records(uuid),
                       public.remove_election_nominations(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remove_election_records(uuid),
                          public.remove_election_nominations(uuid) TO app_runtime;
-- app_runtime's UPDATE on election stays the columns of §7.3 and §7.9: not the two removal times.
```

The full function and trigger bodies are in migration `0029`.

### 7.11 Election safeguards (#139, D58, D62)

Four safeguards around an election (D58): a second staff user approves a phone change while an election that counts the member is under way; any phone change texts the old number; the HBC's or department's list of names is checked on paper before the freeze; and the committee sees an integrity report before voting opens. Migrations `0030` (tables) and `0031` (rules).

```sql
-- ---------------------------------------------------------------- phone changes (D58)
CREATE TABLE phone_change_request (      -- held for a second staff user's approval
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id             uuid NOT NULL REFERENCES member(id),
  -- The number asked for while PENDING; NULL with remove_phone for "no personal phone".
  -- Cleared when decided: an approved number is then on the member, a refused one isn't kept.
  phone_e164            text CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+254[17][0-9]{8}$'),
  remove_phone          boolean NOT NULL DEFAULT false,
  reason                text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  status                text NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  requested_by_user_id  text NOT NULL,
  requested_at          timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  decided_by_user_id    text,
  decided_at            timestamptz,                          -- set by the guard
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK ((decided_at IS NULL) = (decided_by_user_id IS NULL)),
  CHECK (CASE WHEN status = 'PENDING' THEN (phone_e164 IS NULL) = remove_phone
              ELSE phone_e164 IS NULL END)
);
CREATE UNIQUE INDEX phone_change_request_pending_uq ON phone_change_request (member_id)
  WHERE status = 'PENDING';

-- Whether changing this member's phone needs a second staff user now: an election is between
-- nominations open and voting closed, and the member counts in it (D54, as at the moment its
-- nominations opened: electorate_members while they are open, the frozen electorate after).
CREATE FUNCTION public.phone_change_needs_approval(p_member_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.election e
     WHERE (e.status = 'NOMINATIONS_OPEN'
            AND EXISTS (SELECT 1 FROM public.electorate_members(e.id) x
                         WHERE x.member_id = p_member_id))
        OR (e.status IN ('NOMINATIONS_CLOSED', 'VOTING_OPEN')
            AND EXISTS (SELECT 1 FROM public.electorate_entry ee
                         WHERE ee.election_id = e.id AND ee.member_id = p_member_id)))
$$;

-- ---------------------------------------------------------------- the list check (D58, D62)
CREATE TABLE election_list_check (       -- the signed paper list, recorded once per election
  election_id          uuid PRIMARY KEY REFERENCES election(id),
  signer_name          text NOT NULL CHECK (length(btrim(signer_name)) BETWEEN 2 AND 120),
  signer_role          text NOT NULL CHECK (signer_role IN
                         ('HBC_CHAIR','ALL_HBC_CHAIR','DEPARTMENT_LEADER','PATRON_OR_MATRON',
                          'COMMITTEE_MEMBER')),
  signed_on            date NOT NULL,
  recorded_by_user_id  text NOT NULL,
  recorded_at          timestamptz NOT NULL DEFAULT now()   -- set by the guard
);

CREATE TABLE election_list_removal (     -- who the signer marked as not belonging
  election_id  uuid NOT NULL REFERENCES election_list_check(election_id),
  member_id    uuid NOT NULL REFERENCES member(id),
  CONSTRAINT election_list_removal_pkey PRIMARY KEY (election_id, member_id)
);

-- electorate_members (§7.6) leaves out a member removed by the list check:
--   ... AND NOT EXISTS (SELECT 1 FROM public.election_list_removal r
--                        WHERE r.election_id = e.id AND r.member_id = m.id)

-- ---------------------------------------------------------------- the roster (#171, D62)
-- A department period confirmed on a department election's signed list names that list check,
-- which holds who signed and on what date (§2, §4). The column, its check and the index are in
-- migration 0035; the key, which the Drizzle schema can't express here, in 0036.
ALTER TABLE department_membership
  ADD CONSTRAINT department_membership_confirmed_in_fk
  FOREIGN KEY (confirmed_in_election_id) REFERENCES election_list_check(election_id);
CREATE INDEX department_membership_confirmed_in_idx
  ON department_membership (confirmed_in_election_id) WHERE confirmed_in_election_id IS NOT NULL;
```

New refusals:

| SQLSTATE | Meaning |
|---|---|
| `EL012` | Nominations can't close in an HBC or department election until its list check is recorded (D58) |
| `EL013` | The member counts in an election under way: their phone changes only with a second staff user's approval (D58; `member_phone_guard`) |
| `EL014` | Whoever asked for a phone change can't approve it (D58; `phone_change_request_guard`) |

| Rule | Where |
|---|---|
| **The hold (D58).** A Membership Administrator's edit of a member's phone (or of "no personal phone") goes through at once when `phone_change_needs_approval` is false. When it is true, the rest of the edit is saved and the phone change waits as a PENDING request, with the edit's reason; the member keeps the old number until it is decided. One PENDING request per member; while one waits, an edit that changes the phone again is refused | Membership module, `editMemberDetails`; `phone_change_request_pending_uq` |
| A request is decided once: APPROVED by another staff user who is a Membership Administrator or a Super Administrator (D36, amended by D73); REJECTED by any of them, its requester included; WITHDRAWN by its requester, or when the member is marked deceased or transferred out. The decision clears the number asked for. Approving applies it to the member in the same transaction (a number now held by another member is refused, D20). Everything but the decision and the decider never changes; `requested_at` and `decided_at` are the database clock's | `phone_change_request_guard` (`BEFORE INSERT OR UPDATE`), `EL001`, `EL014`; membership module `approvePhoneChange`, `rejectPhoneChange`, `withdrawPhoneChange` |
| A member's phone changes, while `phone_change_needs_approval` is true, only in the transaction that approved a request for them (`decided_at = now()`). A record that is, or becomes, deceased or transferred out is exempt: that member can't vote (D71), and D45's removal clears their phone | `member_phone_guard`, `BEFORE UPDATE OF phone_e164 ON member`, `WHEN (OLD.phone_e164 IS DISTINCT FROM NEW.phone_e164)`, `SECURITY DEFINER`; `EL013` |
| A change committed at the same instant as nominations open may slip past the hold (the guard doesn't lock elections); the integrity report covers the 30 days before nominations open, so it still shows | Accepted; `getIntegrityReport` |
| **The old number (D58).** Whenever a member's phone changes, directly or by an approval, and they had one, the old number gets the `member.phone_changed` SMS through the outbox in the same transaction: it names no one, and says to call the parish office if the change wasn't asked for. It counts against the staff user's hourly SMS limit and the old number's (rule 8) | Membership module; notifications template `member.phone_changed` (no parameters) |
| **The printed list (D58, D62).** While nominations are open, an Election Committee Member opens an HBC or department election's list, names only (no phone or FWO number), sorted by name, each with a row number the entry form repeats so two members with the same name are told apart, and a list code (the first four bytes of the SHA-256 of the member ids in row order, `XXXX-XXXX`) printed on the sheet. An HBC election's: everyone `electorate_members` counts now. A department election's (#171): every member who declared the department before nominations opened (D54, D62), that is everyone with a period of it covering `nominations_opened_at` that is CONFIRMED, or DECLARED and still open (one closed since can't be confirmed), whose member was created before then and is `ACTIVE` or `INACTIVE`, less anyone the list check removed. Every opening is audited as a print, with the count | Elections module, `getElectionList`; audit `election.print_list` |
| **The check.** Recorded once, while nominations are open, by an Election Committee Member: who signed, as what (an HBC election: the HBC's chairperson, the chairperson for all HBCs, or an election committee member; a department election: its leader, its Patron or Matron, or an election committee member, D62), the date signed (from the day nominations opened to today, Nairobi time) and, in an HBC election, anyone marked as not belonging, each of whom must be on the list. The record is final: there is no edit. **A department's roster (#171, D62)** is confirmed on the same sheet: the leader (or the Patron or Matron, or a committee member) marks who belongs, and the committee member ticks the same rows. In the same transaction, each ticked member whose period is DECLARED is confirmed in place (`confirmed_in_election_id` this election, §4), and each member left unticked whose period is already CONFIRMED is removed as the HBC list check removes (`election_list_removal`); a DECLARED member left unticked stays declared, so isn't in the electorate. The committee member types the list code from the signed sheet, for an HBC or a department: if it isn't the list's code now, the list changed after it was printed (rows renumbered), and nothing is recorded until it is printed and signed again (#171). The department form also sends the rows it showed: if the list has changed since the page was opened, nothing is recorded and the committee member opens it again, so no one is removed by a row they never saw. No one who didn't declare can be added: only listed rows are accepted, and the guard refuses any other period | `election_list_check_guard` and `election_list_removal_guard` (`BEFORE INSERT`, reading the election `FOR SHARE`), `EL001`; a removal only in the transaction that recorded the check (`recorded_at = now()`); a confirmation the same way, by `department_membership_guard` (§4); `recordListCheck`, which confirms through the membership module's `confirmDepartmentPeriods` (a module changes only its own tables) |
| A member removed by the list check isn't in the electorate: `electorate_members` leaves them out, so the preview, the freeze and the hold all do. Removing an accepted candidate is allowed; nominations then can't close until they are withdrawn (invariant 6, `EL007`) | `electorate_members` |
| Nominations close in an HBC or department election only once its list check is recorded. A parish election has no list check (D58) | `election_list_check_required` (`BEFORE UPDATE OF status`, `WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED' AND NEW.scope_type IN ('HBC','DEPARTMENT'))`), `EL012` |
| Removed with the electorate, one week after the final result (D51, D62): the check and its removals, and `memberId` from the `election.list_removal` entries; first, `confirmed_in_election_id` is cleared on the department periods confirmed on it (#171), which stay CONFIRMED with who entered it and when. The removal's audit entry counts them (`rosterConfirmations`). The signer's role and the date signed are taken out of the `election.record_list_check` entry too (#171; #139 had left them), which keeps its counts | `remove_election_records` (§7.10), replaced in migrations `0031`, `0034` and `0036` |
| **The integrity report (D58).** For one election, from 30 days before its nominations opened until its electorate was frozen (or now, while nominations are open), counts only: approvals and imported members (D47); HBC transfers in and out (an HBC election) or all of them (the parish); department declarations, ends and confirmations, with confirmations per committee member (a department election, or all departments for the parish); phone changes applied, and phone change requests by outcome; and approvals per staff user. "For that HBC, department or the parish" means members with a period of that HBC, or a membership of that department, at any time in the window; for the parish, every member. No member is named. For a re-run, from its parent's freeze instead (D77). Election Committee Members only, from nominations open until D51's removal | Elections module, `getIntegrityReport`, from `member`, `member_hbc_assignment`, `department_membership`, `registration_decision`, `phone_change_request` and the `member.edit` and `member.approve_phone_change` audit entries |
| Who may do it: printing the list, recording the check and seeing the report are Election Committee Member only (D62: "only election committee members have system access for this"); a Super Administrator does neither. Deciding a phone change is Membership Administrator (a Super Administrator qualifies) | `ELECTION_WORK.safeguards`; membership actions' `requireStaff("MEMBERSHIP_ADMIN")` |
| Audit: `member.request_phone_change` (the number asked for, the reason), `member.approve_phone_change` (before and after), `member.reject_phone_change`, `member.withdraw_phone_change`; `election.print_list` (the count), `election.record_list_check` (role, date and how many were removed and, for a department, confirmed: never the signer's name; the role and date go with the electorate), `election.list_removal` (one per member removed, `memberId`), `member.confirm_department` (one per member confirmed, on the member's own trail: the department and the election, never the signer) | Same transaction (rule 4) |

```sql
GRANT SELECT, INSERT ON phone_change_request TO app_runtime;
GRANT UPDATE (status, phone_e164, decided_by_user_id, decided_at) ON phone_change_request TO app_runtime;
GRANT SELECT ON phone_change_request TO readonly_ops;
GRANT SELECT, INSERT ON election_list_check, election_list_removal TO app_runtime;
GRANT SELECT ON election_list_check, election_list_removal TO readonly_ops;
GRANT UPDATE (confirmed_in_election_id) ON department_membership TO app_runtime;   -- #171
REVOKE ALL ON FUNCTION public.phone_change_needs_approval(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.phone_change_needs_approval(uuid) TO app_runtime, readonly_ops;
```

The full function and trigger bodies are in migration `0031`; #171's (`department_membership_guard`, `remove_election_records`) in `0036`.

### 7.12 Super Administrator and Election Committee Member apart (#206, D76)

ADR 0004 §5 keeps people with access to production data away from the election key, the ballots and the totals. D59 stopped a Super Administrator granting Election Committee Member to themselves; D76 stops anyone holding both roles at once, whoever grants them. Migration `0032` first refuses to run while anyone holds both roles, then replaces `role_assignment_guard` (§7.2, migration `0018`) with the same function plus this check.

| Rule | Where |
|---|---|
| A new active grant of Election Committee Member is refused if the staff user has an active Super Administrator grant, and a new active grant of Super Administrator is refused if they have an active Election Committee Member grant. Revoking one, then granting the other, is allowed; both are audited (BR-12) | `role_assignment_guard`, `EL015` |
| Two grants for the same staff user, in two transactions, queue: the guard takes a transaction-scoped advisory lock on the user's id first (`pg_advisory_xact_lock(hashtextextended('role_assignment:' \|\| user_id, 0))`), so neither can miss the other's insert (under READ COMMITTED, as every module transaction runs). An advisory lock needs no privilege on the user table | `role_assignment_guard` |
| The access module answers `EL015` as the refusal `role_conflict`; the staff page says which role to revoke first | `grantRole`, `grantElectionCommitteeMember` |

```sql
-- Added to role_assignment_guard, for an INSERT, before the candidate check:
IF NEW.revoked_at IS NULL AND NEW.role IN ('SUPER_ADMIN', 'ELECTION_COMMITTEE_MEMBER') THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('role_assignment:' || NEW.user_id, 0));
  IF EXISTS (SELECT 1 FROM public.role_assignment r
              WHERE r.user_id = NEW.user_id AND r.revoked_at IS NULL
                AND r.role = CASE NEW.role WHEN 'SUPER_ADMIN' THEN 'ELECTION_COMMITTEE_MEMBER'
                                           ELSE 'SUPER_ADMIN' END) THEN
    RAISE EXCEPTION 'a Super Administrator is never an election committee member' USING ERRCODE = 'EL015';
  END IF;
END IF;
```

New refusal:

| SQLSTATE | Meaning |
|---|---|
| `EL015` | One person can't be both a Super Administrator and an Election Committee Member (D76) |

Grants already made are not changed by the migration: if any staff user already holds both roles, it stops with `EL015` before replacing the function, so the deploy stops before the upload with the old code still live. A Super Administrator revokes one of the two roles on the staff page, and the deploy is run again.

### 7.13 Re-runs and office holders (#228, D77)

A tie for first place at an official election is decided by a re-run (E3, D77): an election of its own, for that one position, between only the candidates who tied, using the original's frozen electorate. Its result settles the original's tied candidates, and the final result D51–D53 count from is the last re-run's. Who was elected goes to `office_holder`, which the database writes itself. Migrations `0033` (columns) and `0034` (rules).

```sql
ALTER TABLE election
  ADD COLUMN kind               text NOT NULL DEFAULT 'REGULAR' CHECK (kind IN ('REGULAR','RERUN')),
  ADD COLUMN parent_election_id uuid REFERENCES election(id),   -- the election whose tie it decides
  ADD COLUMN rerun_position_id  uuid,                           -- that election's tied position
  ADD CONSTRAINT election_rerun_check CHECK (
    (kind = 'RERUN') = (parent_election_id IS NOT NULL)
    AND (parent_election_id IS NULL) = (rerun_position_id IS NULL)
    AND (kind = 'REGULAR' OR NOT is_pilot)),                    -- a pilot has none (D75)
  ADD CONSTRAINT election_rerun_position_fk FOREIGN KEY (rerun_position_id, parent_election_id)
    REFERENCES position (id, election_id);
-- One re-run per tie; a re-run that ties again gets its own, of its own position.
CREATE UNIQUE INDEX election_rerun_position_uq ON election (rerun_position_id)
  WHERE rerun_position_id IS NOT NULL;

-- A re-run's candidate continues the tied candidacy, which already holds the member's one
-- candidacy in the round (D56): it isn't counted again.
ALTER TABLE candidate ADD COLUMN in_rerun boolean NOT NULL DEFAULT false;  -- set by candidate_guard
DROP INDEX candidate_one_per_round_uq;
CREATE UNIQUE INDEX candidate_one_per_round_uq ON candidate (round_id, member_id)
  WHERE round_id IS NOT NULL AND NOT in_rerun
    AND status IN ('NOMINATED','ACCEPTED','TIED','ELECTED');

-- D52: who was elected, kept permanently, also after D45 removes the member's name.
ALTER TABLE office_holder
  ADD COLUMN member_name text NOT NULL,
  ADD CONSTRAINT office_holder_position_election_fk FOREIGN KEY (position_id, election_id)
    REFERENCES position (id, election_id);
```

New refusal:

| SQLSTATE | Meaning |
|---|---|
| `EL016` | A re-run's voting can't open on the day it was created (ADR 0004 §1: its own key pair and pinned release, never on its election's day) |

| Rule | Where |
|---|---|
| A re-run is created only as `RERUN` of an official election in RESULTS_DECLARED, for a position of it with two or more TIED candidates, in that election's round and scope; one per tie. Its kind, parent and position never change | `election_guard` (insert, update), `EL001`; `election_rerun_position_uq` |
| It has one position, sort order 1, with the tied position's title | `position_guard`, `EL001` |
| Its candidates are the members TIED for that position, entered ACCEPTED while its nominations are open, with the tied candidacy's source, nominator and seconder; nobody else. `in_rerun` comes from the election's kind and never changes | `candidate_guard`, `EL001`; `createRerun` copies the tied candidates |
| A re-run's candidate is left out of `candidate_one_per_round_uq` and of the office-holder check (`EL003`): the tied candidacy it continues already counts for D56 | `candidate_one_per_round_uq`; `candidate_guard` |
| A tied candidate becomes ELECTED only when the same member's candidate in the declared re-run of that position is ELECTED; NOT_ELECTED when that one is NOT_ELECTED in the declared re-run, or WITHDRAWN (at once, D56). Nothing else changes a TIED candidate, and only in RESULTS_DECLARED | `candidate_guard`, `EL001`; the module makes the change and its audit entry, up the chain of re-runs |
| Its electorate is the parent's frozen electorate, member for member with `remote_allowed`: `electorate_members` returns it for a re-run, so the committee's preview, the phone-change hold (D58) and the freeze all use it. The parent's electorate is still there: a TIED candidate holds the parent's removal (below) | `electorate_members` (§7.6, §7.11) |
| No list check for a re-run (D58, D77): nominations close without one, and none can be recorded; the parent's applies | `election_list_check_required` (`WHEN` also `NEW.kind = 'REGULAR'`), `election_list_check_guard`, `EL001`; `getElectionList`, `recordListCheck` refuse |
| A re-run's integrity report runs from its parent's freeze to its own, where the parent's ends: a phone change after the parent's voting and before the re-run exists isn't held (D58), but it shows here | `getIntegrityReport` |
| A re-run's voting window can't open on the Nairobi day the re-run was created, whenever it is set. The database sets a re-run's `created_at` from its own clock | `election_guard`, `EL016` |
| The election's other rules are a regular election's: two committee members for the paper totals, its own key and fingerprint confirmation, the shuffle, online totals, the tally (EL010), the declaration and its turnout | §7.2–§7.9 |
| `office_holder` is written by the database when a candidate of a regular official election becomes ELECTED, at its declaration (unopposed included, E3) or by its re-run: the election, the position, the round, the member, and the member's name at that moment. Never for a pilot (no round) or for a re-run's own candidate (the original's position is the office). Never changed or removed: D45's removal leaves it, and the two-week removal keeps elected candidates | `candidate_record_office_holder`, an `AFTER UPDATE OF status` trigger running `record_office_holder()` (`SECURITY DEFINER`); `app_runtime` only reads `office_holder` |
| **The family's final result (D51, D77).** An election, its re-runs and theirs are one family. It is settled when every election in it is RESULTS_DECLARED and, unless it is a pilot, none of its candidates is TIED; its final result is then the latest `results_declared_at` in it. A complaint about any election in it is open for all of them | `election_family(p_election_id)` (the root, then each re-run down) and `election_final_result(p_election_id)` → `(final_at, settled, complaint_open)`, both `LANGUAGE sql STABLE` |
| The one-week and two-week removals (§7.10) are due from the family's final result, when it is settled and no complaint in it is open; each election is still removed by its own call. Each locks every election of the family (in id order), so a complaint about any of them and a removal queue | `remove_election_records`, `remove_election_nominations`, replaced in `0034`; `EL011` |
| The daily job finds the elections due with the same function, and reports an official election waiting for a re-run (not settled) past its own week as `awaitingRerun`, with the daily alert (D75) | `removeDueElectionRecords` |
| Audit: `election.create` (with `kind`, `parentElectionId` and `rerunPositionId`), `election.open_nominations` and one `candidate.nominate` per tied candidate (with `rerunOfCandidateId`), all in the transaction that creates the re-run; `candidate.settle_by_rerun` on each original candidate the re-run settles (`before` TIED, `after` the status and `rerunElectionId`) | Elections module, same transaction (rule 4) |

```sql
GRANT SELECT ON office_holder TO app_runtime, readonly_ops;   -- written only by record_office_holder()
REVOKE ALL ON FUNCTION public.record_office_holder() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.election_family(uuid), public.election_final_result(uuid)
  TO app_runtime, readonly_ops;
```

**Creating a re-run** (`createRerun`, Election Committee Member or Super Administrator, as other election administration is, §7.4): in one transaction, the re-run is inserted as DRAFT with the parent's round, scope and online voting, its position added, its nominations opened, and each tied candidate entered as ACCEPTED. The committee then sets its voting window (from the next day on) and, for online voting, its key and fingerprint, and a release pins the key, as for any election. While its nominations are open a tied candidate may withdraw; closing them freezes the parent's electorate as the re-run's. At its declaration each candidate's outcome is set as usual (§7.9), and the module settles the original's tied candidates from it, up the chain when the re-run's own parent is itself a re-run.

The full function and trigger bodies are in migration `0034`.

### 7.14 Official results for members (#228, D57, D80)

After an official election's result is declared, the members who could vote in it see it on `/vote` after one phone code (D57), as D80 settles. No new table or migration: it reads what §7.6–§7.13 already keep, as `app_runtime`, which already reads every table involved and may execute `election_final_result`.

| Rule | Where |
|---|---|
| A member reaches results with their FWO number and one phone code, the same sitting as voting (§7.8: `phone_challenge.purpose = 'VOTE'`, 15 minutes, for that phone only, with Turnstile and the rate limits, rule 8): beside their ballots while voting is open, or on `/vote/results`, which asks for no self-declaration (D80). The member is found as for voting: FWO number and phone both theirs, record `ACTIVE` or `INACTIVE` (D71) | `findVoterResults` (elections module), with `findVoter` and `sittingValid` from `online-vote.ts` |
| Listed: every election in RESULTS_DECLARED that isn't a pilot (D38, D52), the latest declaration first, at most 20. While its electorate is kept (`records_removed_at` NULL), only if the member is in it (`electorate_entry`; a re-run's is its parent's, copied at its freeze, §7.13). Once D51 has removed it: an HBC election if the member has an open period in that HBC (`member_hbc_assignment.valid_to` NULL), a department election if they have an open CONFIRMED membership of it (D54, BR-05), a parish election always | `findVoterResults`, one query |
| Every non-match, a member who can no longer vote (D71) and a member with no result to see get the same empty answer, with no name (rule 3) | `findVoterResults` |
| Each position's outcome comes from its candidates' statuses, not recounted: ELECTED (unopposed when the position wasn't contested, E3; "at the re-run" when a re-run of that position exists, D77), TIED (a re-run decides; names the tied), or none elected (vacant, or vacant after the re-run). Names come from the member record and, once D45 removed it, from `office_holder.member_name`, found by the election's round and the member: one office per member per round, recorded on the original even when a re-run elected them (D52, D77) | `findVoterResults` (`positionsOf`), over `readTallies` and `resultsOf` (§7.9, §7.10) |
| Each standing candidate's votes (paper plus online, as declared, §7.9), most first, are shown only while the family's final result (`election_final_result`, §7.13) is less than 5 days old by the database's clock (D53), or while it isn't settled (a re-run awaited: the window hasn't started), and never once the per-candidate counts are removed (D52). A contested position's totals (left blank, spoilt paper ballots and all ballots, D72) are always shown; they name no one | `memberSeesCounts` (rules), `findVoterResults` |
| Nothing names an unsuccessful candidate once the counts aren't shown: the outcome names only who was elected, and a tie can't outlast the window | `positionsOf` |
| Reading results changes nothing, so it writes no audit entry (rule 4). Logs carry the count of results only (rule 2). Beside the ballots, a failure to read results leaves them out (`vote.results_failed`), so it never hides a vote just recorded | `/vote` server action, `vote.results_listed` |
| The closed `/vote` page links to `/vote/results` once any official election is declared: a yes or no, with no title, name or count | `anyOfficialResults` |

