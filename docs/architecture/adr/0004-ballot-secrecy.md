# ADR 0004: Ballot secrecy, keys and tally

| | |
|---|---|
| Status | Proposed (30 November 2026). Needed accepted by the 4 December go/no-go for the 13 December pilot (D37) |
| Date | 30 November 2026 |
| Proposed by | Claude (for Danny, technical lead) |
| Decided by | — (Danny, technical lead, with the election committee for the roles in §5) |
| Related | `domain-model.md` §4 ("Known gaps in ballot secrecy", "Ballot secrecy"), requirements D19, D27, D37, D38, D40, D51–D54, D57, D62, ADR 0002 (Neon, backups), CLAUDE.md rule 7, issues #31–#36 |

## Context

Online voting (D27, D57) records two things for each online vote, in one transaction (domain-model invariant 1):

- **Participation:** that a member voted in an election. It names the member.
- **Ballot:** what they chose. It names no one and carries no timestamp (rule 7).

Leaving the member reference and the timestamp off the ballot is not enough on its own. The domain model lists five gaps, found in review on 24 November:

1. **Same-transaction linkage.** Rows written in one transaction share a transaction id (`xmin`), and a table's rows sit on disk in the order they were written. Anyone who can read both tables can join a ballot to its participation.
2. **Database history.** Neon keeps 7 days of restore history on production (D26). A branch made at any moment of the voting window replays the order of writes, after the tables themselves have been cleaned up.
3. **Key handling.** If the private key that opens ballots is entered into server code, whoever deploys that code can read every ballot.
4. **Who holds which role.** The technical lead owns Neon and Cloudflare and deploys the code. If they also held a key, one person could link and read.
5. **Remote-vote credential.** Settled by D27 as an accepted risk (FWO + phone code, detected through BR-03 rather than prevented).

Two facts about this deployment also matter:

- **The nightly backup** (`backup.yml`) runs `pg_dump` at 04:00 Nairobi time and keeps the encrypted dump in R2. `pg_dump` writes rows in the order they sit on disk.
- **Cloudflare Workers refuse to compile WebAssembly at runtime.** libsodium's JavaScript build (`libsodium-wrappers`, the "sealed box" the domain model names) does exactly that, so it can't be relied on in the Worker.

What the design must achieve, from #31: **no single operator can link a ballot to a voter.** Also D52: one week after the final result, the ballots, or the means to count them per candidate, are gone. And D38: a pilot's online result stays sealed until the paper result is declared.

## Decision

The protection rests on separating two capabilities and making sure no one person holds both:

- **Linking** a ballot to a voter needs the database as it was during voting.
- **Reading** a ballot needs the election's private key.

Each half is then made as short-lived as possible.

### 1. Ballots are encrypted to the election's public key, on the server, at submission

- Each election (each re-run too) has its own key pair. The election committee generates it offline (§3) and enters only the **public key** in the staff portal, while the election is in `NOMINATIONS_CLOSED`. The portal shows its fingerprint (the first 16 bytes of its SHA-256, in hex groups). The keyholders compare it with the fingerprint their tool showed, and the comparison is recorded before voting can open. From `VOTING_OPEN` on, the public key can't change: a database constraint, not just the form.
- **Scheme:** HPKE (RFC 9180), base mode, with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM.
  - It's the standard construction for encrypting to a public key, and it runs on WebCrypto, which Workers, Node and every browser provide.
  - Library: `@hpke/core` (1.10.x, pinned; 188 KB unpacked, server and tool only, never on `/vote`'s page). Rule 11's reason is written in #34's PR.
  - #34's first step is a check that it runs in workerd (`pnpm preview`). If it doesn't, the same suite is written directly on WebCrypto in `src/modules/elections`.
- **The plaintext** is a fixed-size record: version, election id and, for every position, the chosen candidate's id or *abstain*. It's padded to a fixed length so the ciphertext's size reveals nothing. The election id is also the HPKE `info`, so a ballot can't be moved to another election.
- **Encryption happens in the `/vote` server action**, immediately. The plaintext choice exists only in that request's memory; it is never stored, logged or sent to Sentry. Encrypting in the voter's browser was considered (see Alternatives) and not chosen.

### 2. Ballots are written to a cast box, then sealed into a shuffled box at close

Two tables. The exact columns, constraints and grants go into `database-design.md` with #32:

- **`ballot_cast`:** `id` (`gen_random_uuid()`, never a sequence or a time-ordered uuid), `election_id`, `ciphertext`. No member, no timestamp, no defaults that record time.
  - The `/vote` transaction inserts here with the participation row (invariant 1).
  - `app_runtime` may only `INSERT`: no `SELECT`, `UPDATE` or `DELETE`.
  - `readonly_ops` gets no access. So during voting, neither the application nor a Super Administrator's read-only investigations can read ballots, or their order.
- **`ballot`:** the same columns. Written only by `seal_ballots(election_id)`, a `SECURITY DEFINER` function owned by the database owner, which, in one transaction:
  1. refuses unless the election is `VOTING_CLOSED` and not yet sealed;
  2. copies that election's cast ballots into `ballot` in random order (`ORDER BY random()`) with **new** random ids, all in one transaction, so `xmin` is the same for every row and the disk order is random;
  3. deletes them from `ballot_cast`, and truncates `ballot_cast` when no other election is open, which replaces its file on disk;
  4. writes `election.seal_ballots` with the count only.
- **Sealing runs as soon as voting closes,** part of closing the election, and always before that night's 04:00 backup. The backups therefore never hold an unsealed ballot.
  - `/vote` refuses ballots after `voting_closes_at` whatever the status says. The committee closes the election, which seals it, the same evening.
  - As a guard, the nightly backup (`backup.yml`) checks first whether any election is closed but not sealed. If one is, it fails loudly instead of dumping, and the technical lead seals and then runs it by hand.
- **Reading `ballot` also goes through owner functions:**
  - `count_ballots(election_id)`, for the committee's check that online ballots equal online participation (D57);
  - `export_ballots(election_id)`, which returns the ciphertexts in stored order, only after sealing, and writes `election.export_ballots`.

  The elections module checks the Election Committee Member role (rule 1) before calling either.

### 3. The private key never reaches the server; the tally is done offline

- **The tool:** one static page in the repository, `tools/ballot-keys/index.html`. It has no network access (a `default-src 'none'` CSP of its own) and is reviewed like any code. The committee opens it from a laptop's disk with the network off. It uses WebCrypto and the same HPKE code. It:
  - **Generates** the key pair, shows the public key and its fingerprint, and saves the private key encrypted with a passphrase (PBKDF2-SHA256, 600,000 iterations, then AES-256-GCM).
  - **Tallies:** takes the encrypted key file, the passphrase and the exported ballot file, decrypts each ballot, checks its election id, and counts per position: each candidate, abstentions, total, and how many ballots failed to open. It shows the result on screen and as a printable sheet. Nothing leaves the laptop.
- **Two keyholders, split:** one election committee member keeps the encrypted key file (on a USB stick, plus a printed copy of the file in an envelope); another keeps the passphrase. Neither can open ballots alone.
- **Any ballot that fails to open is a red flag** (a swapped public key, or a tampered row). The committee records it and does not declare a result until the technical lead and the committee have looked at it together.
- **Entering the online result:** the committee enters the online totals per position in the staff portal, and a second committee member confirms them, as with the paper tally (`PaperTally`: two different officers). Final results are online plus paper. **At a pilot,** the tally is run only after the paper result is declared (D38).

### 4. The voting window's database history is cut short

- After sealing, the database itself no longer links a ballot to a voter, but Neon's 7-day restore history still does.
- Once sealing is done and the count checked, the technical lead (the Neon owner), with an election committee member watching:
  1. takes an encrypted `pg_dump` (`backup.yml`, run by hand) as a fresh recovery point;
  2. sets `ack-production`'s restore window to the shortest Neon allows;
  3. waits for that window to pass;
  4. sets it back to 7 days.
- The observer records the times. Until the window is back to 7 days, recovery relies on that dump.
- **The staging rehearsal (D37) must show** that shortening the window discards the older history (a branch can't be made at a time inside the voting window afterwards). If Neon can't do that, the residual risk becomes "the Neon owner and both keyholders together, within 7 days of the vote", recorded in the DPIA (#119).

### 5. Who holds which role

- **Keyholders:** two election committee members. Neither is a Super Administrator (D40), the Neon or Cloudflare owner, or a candidate (D62 already rules out candidates).
- **The technical lead** deploys and owns Neon and Cloudflare. They never hold a key, a key file or a passphrase, and never run the tally tool with them.
- **A release reviewer:** someone other than the technical lead reviews the tagged release used for voting (§6). They need read access to the public repository and the diff since the last reviewed release; they need no account with us.

### 6. Operator controls around the voting window

- **Code freeze:**
  - Voting runs on a tagged release (e.g. `vote-2026-12-13`), deployed at least a day before, after the rehearsal.
  - Its diff from the previous reviewed tag is reviewed by the release reviewer (§5).
  - No deploy, migration or Neon branch is made from voting open until sealing and the history step are done.
  - An observer from the committee checks Cloudflare's deployment list and Neon's branch list before voting opens and after sealing, and records what they saw.
- **Branch protection on `main`:** in place since 27 November (CI must pass, no force-push).
- **Counts:** before tallying, the committee checks online ballots (`count_ballots`) equal online participation, and records it (D57).

### 7. Retention (D52, D53)

- **One week after the final result** (the last re-run's; at a pilot, after the paper result), unless a complaint is open (D53), the ballots are removed:
  - the removal job (#121) deletes that election's rows from `ballot`;
  - the keyholders destroy the key file and its printed copy, and say so to the committee, which records it in the system (`election.destroy_key`).
- **Older backups** in R2 still hold the sealed, unlinkable ballots until they age out. With the private key destroyed, they can't be opened, which meets D52's "or the means to count them per candidate".
- **A pilot's online result** is compared with paper (Q27) and removed the same way.

### 8. What Q16 and Q17 change here

- **Q16** is settled by D27, so this design adds no remote-voting evidence.
- **Q17** (members who declined storage outside Kenya, BR-15) is not about ballots. Such a member has no record in the system, so they are in no electronic electorate and vote on paper, which is official at the pilot. How they are counted in official elections stays with the committee and does not change this design.

## Who could link a ballot to a voter, after this

| Who | Can link? | Can read ballots? | Together |
|---|---|---|---|
| The application, `app_runtime` | No: it can't read `ballot_cast` or `ballot` | No | — |
| A Super Administrator (`readonly_ops`) | No: no access to ballots | No | — |
| The technical lead (Neon owner, deployer) | During voting and until §4's history step: yes, from Neon | No: holds no key | Needs both keyholders |
| One keyholder | No | No: needs the other's half | Needs the other keyholder and the Neon owner |
| Both keyholders | No (after sealing, the database holds no link) | Yes, after voting closes | Need the Neon owner, before §4's history step |
| Someone with a nightly backup | No: backups only ever hold sealed ballots | No | Needs both keyholders, and still can't link |

So linking a ballot to a voter takes the Neon owner and both keyholders together, in the hours between voting and the history step. Without the history step (if the rehearsal shows Neon can't do it), that period is up to 7 days.

## Accepted residual risks

1. **The server sees each choice for an instant.** The Worker encrypts the choice, so changed code could log it with the voter. Mitigated by the code freeze, the reviewed tag and the observer (§6), not prevented.
2. **Cloudflare terminates TLS,** so as our processor it could see submissions in transit.
3. **Small numbers.** If very few people vote online in an election, the online counts narrow down how they voted. At a pilot the online result is seen only by the committee (D57). In official elections online and paper totals are added together. With D53's turnout risk, this goes in the DPIA (#119).
4. **Coercion and vote-buying** are possible with any remote voting. Votes are final (D54), so a voter can't vote again in private. Accepted with D27.
5. **A lost key file or forgotten passphrase** loses the online result of that election. Paper is official at the pilot. For official elections, the printed copy of the key file and a sealed copy of the passphrase kept by a third committee member cover it; the committee decides on that third copy before January.

## Alternatives considered

- **Encrypt in the voter's browser.** It keeps the plaintext off the server. Not chosen for now:
  - It puts crypto code on `/vote`, which must stay under 200 KB and work on old phones (rule 10).
  - The same people who deploy the server also deploy that script, so against a dishonest deployer it adds little over §6's controls.

  It can be revisited after the pilot.
- **Keep the private key on the server, or in a key service, and decrypt there.** Rejected: whoever deploys can read every ballot (gap 3).
- **Hold ballots in a separate holding table and move them in shuffled batches during voting.** More moving parts for the pilot. Sealing once at close, plus the history step, gives the same result.
- **A separate database for ballots.** Rejected: participation and ballot must be written atomically (invariant 1), which one Postgres transaction gives and two databases don't.
- **Verifiable voting (mix-nets, homomorphic tallying, voter receipts).** Far beyond the time and the team. Not needed while paper is official.
- **A threshold scheme (Shamir, 2 of 3).** Stronger than one file and one passphrase, but more code and more to rehearse. Reconsider before January.

## Consequences

- **#32 (data model):** `ballot_cast` and `ballot` with their grants; the election's `public_key` and fingerprint, fixed from `VOTING_OPEN`; `seal_ballots`, `count_ballots` and `export_ballots`; the audit actions `election.seal_ballots`, `election.export_ballots`, `election.confirm_key_fingerprint` and `election.destroy_key`; the Election Committee Member role with authorisation tests.
- **#34 (online voting):** the workerd check of `@hpke/core`; encryption in the server action; participation and `ballot_cast` in one transaction; nothing about the choice in logs or Sentry.
- **#36 (results):** sealing on close; the export; the offline tool (`tools/ballot-keys/`); entering online totals with a second committee member; key destruction recorded.
- **#121 (removal):** deletes `ballot` rows with the other records one week after the final result, held by an open complaint.
- **#119 (DPIA):** the residual risks above, and the history step's outcome.
- **The D37 rehearsal on staging covers:**
  1. generating keys and comparing fingerprints;
  2. voting;
  3. sealing before a backup;
  4. the history step;
  5. export and the offline tally;
  6. entering and confirming the result.
- **`domain-model.md`'s "Ballot secrecy"** is updated to this design. Its five known gaps point here.

## To decide before accepting

1. **The two keyholders and the release reviewer,** by role. Names go in the committee's minutes, not the repository.
2. **The history step (§4):** accept the short period with a reduced restore window, recovered from the dump taken just before.
3. **`@hpke/core` as a new dependency** (server and offline tool only), or write HPKE directly on WebCrypto from the start.
4. **Timing.** Accepting this by 4 December is necessary, not sufficient: D37 also needs #32–#36 built and a passed rehearsal. If they aren't ready, the pilot falls back to electronic check-in only (D37), and this ADR still holds for January.
