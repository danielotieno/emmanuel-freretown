# ADR 0004: Ballot secrecy, keys and tally

| | |
|---|---|
| Status | Accepted (3 December 2026); §5 amended by D76 (5 December 2026, #206). Needed for the 13 December pilot's go/no-go, which #201 moves from 4 to 10 December (decided 3 December; D37 is amended there, and that PR merges before this one) |
| Date | Proposed 30 November 2026; accepted 3 December 2026 |
| Proposed by | Claude (for Danny, technical lead) |
| Decided by | Danny, technical lead. The election committee names the keyholders and the observer (§5) in its minutes, before keys are generated |
| Related | `domain-model.md` §4 ("Known gaps in ballot secrecy", "Ballot secrecy"), requirements D19, D26, D27, D37, D38, D40, D51–D54, D57, D62, ADR 0002 (Neon, backups), `backups-and-rollback.md` row 1 (production deploys), CLAUDE.md rule 7, issues #31–#36, #119, #121, #201 |

## Context

Online voting (D27, D57) records two things for each online vote, in one transaction (domain-model invariant 1):

- **Participation:** that a member voted in an election. It names the member.
- **Ballot:** what they chose. It names no one and carries no timestamp (rule 7).

Leaving the member reference and the timestamp off the ballot is not enough on its own. The domain model lists five gaps, found in review on 24 November:

1. **Same-transaction linkage.** Rows written in one transaction share a transaction id (`xmin`), and a table's rows sit on disk in the order they were written. Anyone who can read both tables can join a ballot to its participation.
2. **Database history.** Neon keeps 7 days of restore history on production (D26). A branch made at any moment of the voting window replays the order of writes, after the tables themselves have been cleaned up.
3. **Key handling.** If the private key that opens ballots is entered into server code, whoever deploys that code can read every ballot.
4. **Who holds which role.** If one person can both reach the database and hold a key, they can link and read alone.
5. **Remote-vote credential.** Settled by D27 as an accepted risk (FWO + phone code, detected through BR-03 rather than prevented).

Facts about this deployment that matter:

- **Who can reach production data:**
  - The technical lead owns Neon and Cloudflare, deploys, and is a GitHub administrator.
  - A church email account held by the Vicar is a collaborator on the production Neon project (`environments.md` §1). It is also a Cloudflare member and a GitHub owner (D40).
  - **Anyone with write access to the repository.** The `production` GitHub environment holds `DATABASE_URL` (the owner login, for migrations), `NEON_API_KEY` (which can branch from any point in the restore history) and `CLOUDFLARE_API_TOKEN`, as well as the backup login. It has no required reviewers, and `main` needs no approving review. So anyone who can push or run a workflow can reach all of them.
  - The nightly backup connects as `ack_backup`, which can read every table (`pg_read_all_data`).
- **The nightly backup** (`backup.yml`) runs `pg_dump` at 04:00 Nairobi time and keeps the encrypted dump in R2 for 35 days. `pg_dump` writes rows in the order they sit on disk.
- **Cloudflare Workers refuse to compile WebAssembly at runtime.** libsodium's usual JavaScript build (`libsodium-wrappers`, the "sealed box" the domain model names) does that. It has slower fallbacks, and pure-JS sealed boxes exist, but HPKE on WebCrypto (§1) needs neither WebAssembly nor a fallback.

What #31 asks: **no single operator can link a ballot to a voter.** Also D52: one week after the final result, the ballots, or the means to count them per candidate, are gone. And D38: a pilot's online result stays sealed until the paper result is declared.

### What this design can and cannot promise

Linking a ballot to a voter needs the database as it was during voting. Reading a ballot needs the election's private key. The design keeps those two apart, so no one person has both, and makes each as short-lived as possible.

That fully protects ballots from:
- anyone looking afterwards: backups, Neon history once cut short (§4), a future administrator;
- an operator who is curious but changes nothing.

It does **not** prevent an operator who has database-owner access and acts during voting. For example, they could:
- swap the election's public key for their own and re-encrypt each ballot to the real key before close;
- add a trigger that copies each ballot with its participation;
- alter ballots.

Against that, the design gives only partial detection, and no prevention:

- **Caught:** a code change to the app Worker, because it needs a new Worker version that the observer sees (§6). That includes a swapped public key, since the voting release pins the key (§1). Also anything Cloudflare's account audit log records, such as another Worker put in front of `/vote` or a DNS change, which the observer reviews.
- **Caught if left in place:** a database change of a kind the drift check covers, still present when the observer's checks run. Since #36 extended it, that's functions, triggers, rules, publications, event triggers and new schemas.
- **Not caught:** a careful operator who adds a trigger, reads and removes it before close; or one who replaces ciphertexts with fresh encryptions of chosen votes. Every count still matches.

So during voting, the people with production access (§5) are trusted, as election officers are trusted with the paper ballot box. With paper official at the pilot, the committee should judge the online result knowing this. Preventing it needs verifiable voting, which is out of reach for now (see Alternatives).

## Decision

### 1. Ballots are encrypted to the election's public key, on the server, at submission

- **One key pair per election** (each re-run too). Each re-run therefore needs its own pinned release, reviewed and deployed at least a day before, its own freeze, shuffle and history step, so a re-run is never on the same day as its election. The election committee generates it offline (§3) and enters only the **public key** in the staff portal, while the election is in `NOMINATIONS_CLOSED`.
  - The portal shows its fingerprint: the first 16 bytes of the SHA-256 of the key's raw uncompressed P-256 point (65 bytes), in hex groups. The tool hashes the same bytes.
  - The keyholders compare it with the fingerprint their tool showed; the comparison is recorded before voting can open (`election.confirm_key_fingerprint`), and again at close.
  - From `VOTING_OPEN` on, the public key can't change: a trigger refuses it, since a `CHECK` can't compare old and new values.
  - **The voting release pins the key.** The technical lead commits each open election's public key to `wrangler.jsonc`, in the `vars` of the environment that runs the vote (`ELECTION_PUBLIC_KEYS`, by election id; staging for the rehearsal, production for the pilot), so it is part of the tagged commit and of the Worker version deployed from it. It is never set in the Cloudflare dashboard or as a secret, where no diff shows it. `/vote` refuses to encrypt if the database's key differs. A swapped key then needs a new Worker version, which §6's deployment-list check sees.
- **Scheme:** HPKE (RFC 9180), base mode, with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM.
  - It's the standard construction for encrypting to a public key, and it runs on WebCrypto, which Workers, Node and every browser provide.
  - **Written directly on WebCrypto,** for this one suite only, in `src/modules/elections`: no runtime dependency. The same code, unminified, is inlined in the offline tool (§3), so the tool stays short enough to read.
  - Tested against RFC 9180's published test vectors for this exact suite (Appendix A.3, base mode), and cross-checked in tests against `@hpke/core` (pinned) as a **dev dependency only**, never shipped. Rule 11's reason is written in #34's PR.
  - #34 also checks that it runs in workerd (`pnpm preview`).
- **The plaintext** is a fixed-size record: version, election id and, for every position, the chosen candidate's id or *abstain*.
  - It's padded to a fixed length so the ciphertext's size reveals nothing.
  - The election id is also the HPKE `info`, so a ballot can't be moved to another election.
  - Every encryption uses a fresh random key share (HPKE's `enc`), so two ballots with the same choices still differ, and identical ciphertexts mean a copy.
- **Encryption happens in the `/vote` server action**, immediately.
  - The plaintext choice exists only in that request's memory.
  - Never stored, logged (alerts included), or returned to the page: not the plaintext, the ciphertext, or the `ballot_cast` row's id. Any of those seen beside a voter's id would link them.
  - Encrypting in the voter's browser was considered (see Alternatives) and not chosen.

### 2. Ballots go into a cast box, then are shuffled into the ballot table at close

Two tables. The exact columns, constraints and grants go into `database-design.md` with #32:

- **`ballot_cast`** (the cast box): `id` (`gen_random_uuid()`, never a sequence or a time-ordered uuid), `election_id`, `ciphertext`. No member, no timestamp, no defaults that record time.
  - **Written only by `cast_ballot(election_id, ciphertext)`,** a `SECURITY DEFINER` function owned by the database owner. It returns nothing. The `/vote` transaction (invariant 1) inserts the participation row first, so the one-participation-per-member constraint refuses a second vote, then calls `cast_ballot`, which:
    1. locks the election row (`SELECT … FOR SHARE`). Postgres allows that lock only with `UPDATE` privilege on at least one of the table's columns (checked on Postgres 18, 3 December); the owner function has it, whatever `app_runtime`'s grants on `election` turn out to be in #32. The lock is held until the transaction ends;
    2. refuses unless the election is `VOTING_OPEN` and `clock_timestamp() < voting_closes_at`, read after the lock is taken: `now()` is when the transaction started, which can be before close for a vote still waiting on the lock. So a vote can't land in the cast box after close or after its election is shuffled;
    3. inserts the ciphertext, with no `RETURNING`.
  - `app_runtime` has **no privilege on `ballot_cast`**, only `EXECUTE` on `cast_ballot`. Postgres grants `EXECUTE` on a new function to `PUBLIC`, so the migration revokes it (`REVOKE ALL ON FUNCTION cast_ballot(…) FROM PUBLIC`) before granting `EXECUTE` to `app_runtime` alone, and sets `search_path = pg_catalog, pg_temp`, as migrations `0002` and `0012` do. Otherwise any role, `readonly_ops` and `ack_backup` included, could drop ballots into the cast box with no participation, and the count check would void the online result. Tests call it as `app_runtime`, and check that `readonly_ops` can't.
  - **The vote's audit entry** (rule 4) is written in the same transaction and records the participation only: election, member, channel. It never names the `ballot_cast` row, the ciphertext or a choice. Its action name is set with #32.
  - `readonly_ops` gets no access, a deliberate exception to CLAUDE.md's "readonly_ops on every table without credentials". #32 notes it in `database-design.md` so no one adds the grant later.
  - `ack_backup` reads everything, so its login is disabled (`NOLOGIN`) from voting open until shuffling is done. The nightly dump also skips the cast box's rows (below).
- **`ballot`:** the same columns. Written only by `shuffle_ballots(election_id)`, a `SECURITY DEFINER` function owned by the database owner, which, in one transaction:
  1. locks the election row (`FOR UPDATE`), waiting for any vote still being written, and refuses unless the election is `VOTING_CLOSED` and not yet shuffled;
  2. locks `ballot_cast` (`ACCESS EXCLUSIVE`);
  3. copies that election's cast ballots into `ballot` in random order (`ORDER BY gen_random_uuid()`, the strong random source) with **new** random ids, so `xmin` is the same for every row and the disk order is random;
  4. deletes that election's rows from `ballot_cast`, and `TRUNCATE`s it, replacing its file on disk, only if no rows are left. Another election's cast ballots, open or not yet shuffled, are never touched. Until the truncate, deleted rows can stay in the table's pages, so §4 waits for it;
  5. writes `election.shuffle_ballots` with the count only.
- **Shuffling runs as soon as voting closes,** as part of closing the election.
  - `/vote` refuses ballots after `voting_closes_at` whatever the status says.
  - The committee closes the election, which shuffles it, the same evening.
- **Backups never hold the cast box's rows, whatever the time or status:** `backup.yml`'s `pg_dump` gets `--exclude-table-data=ballot_cast`.
  - Voting lasts a few hours (E2), so no nightly dump needs it, and Neon's restore history covers recovery during voting.
  - This is part of #36.
- **Reading `ballot` also goes through owner functions:**
  - `count_ballots(election_id)`, for the committee's check that online ballots equal online participation (D57);
  - `export_ballots(election_id)`, which returns the election's public key and its ciphertexts in stored order, only after shuffling, and writes `election.export_ballots`.

  The elections module checks the Election Committee Member role (rule 1) before calling either.

### 3. The private key never reaches the server; the tally is done offline

- **The tool:** `tools/ballot-keys/index.html`, one self-contained HTML file, with the same HPKE code as the Worker (§1) inlined unminified.
  - It has a CSP of its own: `default-src 'none'`, with its script and style allowed by hash (`script-src 'sha256-…'`). So it can't load or send anything.
  - It uses WebCrypto and the same HPKE code. It runs from a committee member's laptop with the network off, **never the technical lead's**.
  - **Generates** the key pair, shows the public key and its fingerprint, and saves the private key, straight to the first keyholder's USB stick, encrypted with a passphrase (PBKDF2-SHA256, 600,000 iterations, then AES-256-GCM). **The tool generates the passphrase:** six words from the EFF long wordlist, built into the file (about 77 bits), shown once for the second keyholder to write down. It never accepts one a person chose: a chosen passphrase could be guessed offline by whoever holds the key file.
  - **Tallies:**
    - takes the encrypted key file, the passphrase and the exported file;
    - checks that the export's public key matches the private key;
    - flags any two identical ciphertexts;
    - decrypts each ballot, checks its election id, and counts per position: each candidate, abstentions, total, and how many ballots failed to open;
    - shows the result on screen and as a printable sheet. Nothing leaves the laptop.
- **The ceremony,** each time the tool is used:
  - a fresh browser profile with no extensions and no sync;
  - every file (key file, export, saved tally sheet) goes straight to the USB stick;
  - afterwards every copy on the laptop is deleted, the trash emptied and the download history cleared;
  - only the second keyholder looks at the screen while the passphrase is shown;
  - the laptop is not one whose files are synced or backed up to a cloud service while it's used.
- **Whoever supplies the tool would control the keys,** so the file the keyholders run must be the one recorded:
  - the tool gets its own tag (e.g. `ballot-keys-v1`) before keys are generated: the voting tag can't exist yet, since it carries the public key (§1). The technical lead reviews the tool and gives its SHA-256 at that tag to the committee, which writes it in its minutes. It is never recorded only in the repository: a tag can be moved, and the repository's owner could change both the file and the record;
  - each time, before generating keys and before tallying, the keyholders download the file themselves from GitHub at the tool's tag and check the hash on the laptop against the minutes (`shasum -a 256`, with written steps);
  - the voting tag's review (§6) confirms `tools/ballot-keys/index.html` is unchanged since the tool's tag, with the same hash.
  - This proves the file is the one recorded, not that it is honest: no one but its author reviews it (residual risk 6).
- **Two keyholders, split:** one election committee member keeps the encrypted key file (on a USB stick, plus a printed copy in an envelope); another keeps the passphrase. Neither can open ballots alone.
- **Red flags:** a ballot that fails to open, a duplicate, a fingerprint mismatch, or ballots not equal to online participation. The committee records it and declares no online result until the technical lead and the committee have looked at it together. At a pilot, paper stands regardless.
- **Entering the online result:**
  - The committee enters the online totals per position in the staff portal, and a second committee member confirms them, as with the paper tally (`PaperTally`: two different officers).
  - Final results are online plus paper.
  - **At a pilot,** the tally is run only after the paper result is declared (D38).

### 4. The voting window's database history is cut short

- After shuffling, the database itself no longer links a ballot to a voter, but Neon's 7-day restore history still does.
- It starts only once `ballot_cast` has been truncated, which means every election of that sitting is shuffled. If one can't be, the owner runs `VACUUM FULL ballot_cast` first, so no deleted cast row is left in its pages.
- Once that's done and the count checked, the technical lead (the Neon owner), with an election committee member watching:
  1. takes an encrypted `pg_dump` (`backup.yml`, run by hand) as a fresh recovery point;
  2. sets `ack-production`'s restore window to the shortest Neon allows;
  3. waits at least 24 hours, so Neon's own clean-up has removed the older history. The rehearsal may show a different figure;
  4. sets it back to 7 days.
- The observer records the times. Until the window is back to 7 days, recovery relies on that dump.
- **The staging rehearsal (D37) checks this after step 4:** a branch can't be made at a time inside the voting window. If it can, or Neon can't shorten the window at all, the residual risk changes: anyone with Neon access could link ballots for up to 7 days, and together with both keyholders read them. This is recorded in the DPIA (#119).

### 5. Who holds which role

- **People with access to production data:**
  - the technical lead;
  - whoever uses the Vicar-held church account (a Neon collaborator, Cloudflare member and GitHub owner);
  - anyone with write access to the repository (§Context).

  None of them holds a key, a key file or a passphrase, or runs the tally tool with them. Nor are they election officers.
- **The technical lead** holds no Election Committee Member role, which allows exporting ballots and entering totals. *Amended 5 December 2026 (D76, #206):* no Super Administrator holds it, and no Election Committee Member is a Super Administrator; the database refuses either grant (`role_assignment_guard`, `EL015`).
- **Keyholders:** two election committee members, from outside that group. Neither is a Super Administrator (D40) or a candidate (D62 already rules out candidates).
- **An observer:** an election committee member who makes the checks in §6 and records them in the committee's minutes.
- **No release reviewer** (decided 3 December 2026). The repository stays in the technical lead's personal account, and production deploys run only when the technical lead starts them by hand: that is the approval (`backups-and-rollback.md` row 1). No one else is a required reviewer on the `production` GitHub environment. So the technical lead alone reviews the voting release and the offline tool, and records the tool's hash (§3). What checks the technical lead is the observer's checks (§6), and what they can't catch is accepted in residual risks 1 and 6.

### 6. Operator controls around the voting window

These catch a code change, and a database change left in place. They don't catch a careful operator who restores everything before close, or altered votes (see "What this design can and cannot promise").

- **Code freeze:**
  - Voting runs on a tagged release (e.g. `vote-2026-12-13`), deployed at least a day before, after the rehearsal.
  - It is deployed only by `deploy.yml` from the tagged commit, which is `main`'s head at that moment, started by hand by the technical lead; never with `wrangler` from a laptop. The observer checks in the run's public log that the commit is the tag's, and records the Worker version id the log printed.
  - The technical lead reviews its diff from the previous tag, including the pinned keys in `wrangler.jsonc` (§1), and that the offline tool is unchanged since its own tag (§3).
  - No deploy, migration or Neon branch is made from voting open until shuffling and the history step are done.
- **The observer** (a committee member), before voting opens and after shuffling:
  - checks Cloudflare's deployment and version list (the version id must be the voting release's), the Workers and routes on the zone, and Neon's branch and snapshot lists, and records what they saw. No Neon snapshot is taken from voting open until the history step;
  - after shuffling, reviews Cloudflare's account audit log for the window: Worker uploads, routes, DNS and rules changes, by any member;
  - watches the technical lead run the schema-drift check (`drift.yml`, which compares production's `public` schema with the migrations), and checks in its public log the commit it ran from. It covers tables, constraints, functions, triggers and grants, and since #36 rewrite rules, publications, event triggers and the list of schemas, database-wide. A covered change shows up there, if it is still there.
- **Fingerprint and counts:**
  - The keyholders confirm the public key's fingerprint before voting opens and at close, and that it matches the release's pinned key (§1).
  - The tally tool checks the export's key and flags duplicates (§3).
  - Before tallying, the committee checks online ballots (`count_ballots`) equal online participation, and records it (D57).
- **Branch protection on `main`:** in place since 27 November (CI must pass, no force-push).

### 7. Retention (D52, D53)

One week after the final result (the last re-run's; at a pilot, after the paper result), unless a complaint is open (D53), everything that could count ballots per candidate goes:

- **In the system:** the removal job (#121) deletes that election's rows from `ballot`.
- **The key:** the keyholders destroy the key file, its printed copy, and any written or third copy of the passphrase (residual risk 5). The committee records it in the system (`election.destroy_key`).
- **The tally's outputs:** the exported ciphertext file and the printed or saved tally sheet with per-candidate counts are destroyed, keeping only the totals per position (D52). So is any copy left on a laptop or in its backups.
- **Older backups** in R2 still hold the shuffled, unlinkable ballots until they age out (35 days). With the private key destroyed, they can't be opened, which meets D52's "or the means to count them per candidate".
- **A pilot's online result** is compared with paper (Q27) and removed the same way.

`docs/compliance/retention-schedule.md` gets these entries with #121.

### 8. What Q16 and Q17 change here

- **Q16** is settled by D27, so this design adds no remote-voting evidence.
- **Q17** (members who declined storage outside Kenya, BR-15) is not about ballots. Such a member has no record in the system, so they are in no electronic electorate and vote on paper, which is official at the pilot. How they are counted in official elections stays with the committee (#181) and does not change this design.

## Who could link or read, after this

"Production access" means the people in §5: the technical lead, the Vicar-held church account, and anyone with write access to the repository (through the owner login, the Neon API key and the Cloudflare token in the `production` environment).

| Who | Link a ballot to a voter? | Read ballots? |
|---|---|---|
| The application (`app_runtime`) | No: it can't read `ballot_cast` or `ballot` | No |
| A Super Administrator (`readonly_ops`) | No: no access to ballots | No |
| Someone with a nightly backup | No: backups never hold the cast box's rows | No, without the key; never after it's destroyed |
| Production access, passive | During voting, and until §4's history step: yes | No: holds no key |
| Production access, active during voting | Yes | **Yes, alone,** and can change votes: a copying trigger removed before close isn't caught, nor are replaced ballots. A swapped key needs a deploy, which §6 sees |
| The technical lead, through an altered offline tool | During voting, and until §4's history step: yes | **Yes, alone, after voting,** without acting during it, if the tool they reviewed and recorded made a key they could rebuild. Not detected (residual risk 6) |
| One keyholder | No | No: needs the other's half |
| Both keyholders | No: after shuffling, the database holds no link | Yes, after voting closes. Linking needs production access before the history step |

## Accepted residual risks

1. **An active operator during voting.** Someone with production access who acts during voting, through code, the database or Cloudflare, can break secrecy and change votes.
   - Code changes to the app Worker, the swapped key among them, show in the deployment list. Other Cloudflare changes show in the account audit log. No one but the technical lead approves production workflows (§5).
   - Database changes are caught only if the drift check covers them and they are still in place at the observer's checks.
   - Altered votes aren't caught.

   These people are trusted during voting. At the pilot, paper is official.
2. **Processors.** Cloudflare terminates TLS, so it could see submissions in transit. Neon keeps storage-layer copies under its own retention.
3. **Small numbers.** If very few people vote online in an election, the online counts narrow down how they voted. At a pilot the online result is seen only by the committee (D57). In official elections online and paper totals are added together. With D53's turnout risk, this goes in the DPIA (#119).
4. **Coercion and vote-buying** are possible with any remote voting. Votes are final (D54), so a voter can't vote again in private. Accepted with D27.
5. **A lost key file or forgotten passphrase** loses the online result of that election. Paper is official at the pilot. For official elections, a sealed copy of the passphrase kept by a third committee member would cover it; the committee decides before January, and §7 destroys it with the rest.
6. **The offline tool is reviewed only by its author** (accepted 3 December 2026). The technical lead writes the tool, reviews it and records its hash (§3, §5). A tool altered to make a key the technical lead could rebuild would let them read every online ballot after voting, without acting during it, and nothing in this design would show it. The keyholders' hash check proves only that they run the recorded file. At the pilot, paper is official. Reconsider before January: one technical person other than the technical lead reads the single file and records its hash in the committee's minutes. That person needs no GitHub or system access.

## Alternatives considered

- **Encrypt in the voter's browser.** It keeps the plaintext off the server. Not chosen for now:
  - It puts crypto code on `/vote`, which must stay under 200 KB and work on old phones (rule 10).
  - The same people who deploy the server also deploy that script, so against an active operator it adds little.

  It can be revisited after the pilot.
- **Keep the private key on the server, or in a key service, and decrypt there.** Rejected: whoever deploys can read every ballot (gap 3).
- **Hold ballots in a separate holding table and move them in shuffled batches during voting.** More moving parts for the pilot. Shuffling once at close, plus the history step, gives the same result after voting. Neither stops an active operator during it.
- **A separate database for ballots.** Rejected: participation and ballot must be written atomically (invariant 1), which one Postgres transaction gives and two databases don't.
- **Verifiable voting (mix-nets, homomorphic tallying, voter receipts).** It's the only way to prevent, not just detect, an active operator. Far beyond the time and the team, and not needed while paper is official. Reconsider if online results ever stand without paper.
- **A threshold scheme (Shamir, 2 of 3).** Stronger than one file and one passphrase, but more code and more to rehearse. Reconsider before January.

## Consequences

- **#32 (data model):**
  - tables `ballot_cast` and `ballot`, with their grants (none for `app_runtime` or `readonly_ops`, the latter noted as the exception);
  - the election's `public_key` and fingerprint, fixed from `VOTING_OPEN` by a trigger;
  - functions `cast_ballot` (`EXECUTE` for `app_runtime` only), `shuffle_ballots`, `count_ballots` and `export_ballots`, each `SECURITY DEFINER` with `search_path = pg_catalog, pg_temp` and `EXECUTE` revoked from `PUBLIC`;
  - the vote's audit action, recording the participation only (§2);
  - audit actions `election.shuffle_ballots`, `election.export_ballots`, `election.confirm_key_fingerprint` and `election.destroy_key`;
  - the Election Committee Member role with authorisation tests.
- **#34 (online voting):**
  - HPKE written on WebCrypto, tested against RFC 9180's Appendix A.3 vectors and cross-checked against `@hpke/core` as a dev dependency; checked in workerd;
  - `ELECTION_PUBLIC_KEYS` committed in `wrangler.jsonc` for staging and production, checked against the database before encrypting;
  - encryption in the server action;
  - participation, `cast_ballot` and the audit entry in one transaction;
  - nothing about the choice, the ciphertext or the cast row in logs, alerts or responses.
- **#36 (results):**
  - shuffling on close, taking the election row `FOR UPDATE` first;
  - the drift check extended to rewrite rules, publications, event triggers and the list of schemas;
  - the export;
  - the offline tool (`tools/ballot-keys/`; split into #227 on 4 December 2026, so it can be tagged before keys are generated), generating the passphrase, with its own tag and its hash recorded in the committee's minutes. Its inlined HPKE code is built from `src/modules/elections`, or a unit test checks it is the same code and that the CSP's script hash matches;
  - entering online totals with a second committee member;
  - key destruction recorded;
  - `backup.yml`'s `--exclude-table-data=ballot_cast`;
  - the steps that disable and re-enable `ack_backup`.
- **#121 (removal):** deletes `ballot` rows with the other records one week after the final result, held by an open complaint; the retention-schedule entries from §7.
- **#119 (DPIA):** the residual risks above, and the history step's outcome.
- **The D37 rehearsal on staging covers:**
  1. generating keys from a hash-checked tool and comparing fingerprints;
  2. voting;
  3. a backup during voting that holds no cast rows;
  4. shuffling;
  5. the history step, checked after it is complete;
  6. the drift check;
  7. export and the offline tally;
  8. entering and confirming the result;
  9. the observer's review of Cloudflare's audit log and the zone's Workers and routes.
- **Other docs:** `domain-model.md`'s "Ballot secrecy" is updated to this design, and its five known gaps point here. `CONTEXT.md` defines cast box, shuffled ballots and keyholder. "Sealed" keeps its D38 meaning: results not yet shown.

## Decided on accepting (Danny, technical lead, 3 December 2026)

1. **The people:** two keyholders and an observer, by role (§5). The election committee names them in its minutes, never in the repository, before keys are generated. There is no release reviewer: the technical lead approves production deploys, as `backups-and-rollback.md` row 1 already records, and the repository stays in the technical lead's personal account.
2. **The promise:** during voting, the people with production access are trusted (residual risk 1). The design catches code changes, and database changes left in place, but not a careful operator or altered votes. Paper is official at the pilot.
3. **The offline tool:** reviewed only by its author (residual risk 6), accepted for the pilot and reconsidered before January.
4. **The history step (§4):** at least a day on a reduced Neon restore window, covered by the dump taken just before it.
5. **HPKE on WebCrypto,** with no runtime dependency; `@hpke/core` only as a dev dependency to cross-check (§1).
6. **Timing:** the pilot's go/no-go moves from 4 to 10 December (#201, amending D37; its PR merges before this one). Accepting this ADR is necessary, not sufficient: D37 also needs #32–#36 built and a passed rehearsal. If they aren't ready, the pilot falls back to electronic check-in only, and this ADR still holds for January.
