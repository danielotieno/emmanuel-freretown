import { sql } from "drizzle-orm";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
import { GLOBAL, grantElectionCommitteeMember, type StaffRole } from "../../src/modules/access";
import {
  acceptCandidacy,
  advanceElection,
  confirmKeyFingerprint,
  countBallots,
  createElection,
  createRound,
  exportBallots,
  findMembers,
  getElection,
  listElections,
  listRounds,
  nominate,
  setPublicKey,
  updateElection,
  withdrawCandidacy,
  type ElectionActor,
} from "../../src/modules/elections";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { testDatabaseUrl } from "./env";
import { asOwner, staffUser } from "./staff";

// Elections core (#32, database-design.md §7, ADR 0004) against real Postgres, as app_runtime.
// Every person is synthetic. FWO numbers start 32 and phones +25470032, so they can't meet
// another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId = "test-elections-32"): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const COMMITTEE = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-committee-32");
const SUPER = actorWith(["SUPER_ADMIN"], "test-super-32");

async function asApp(tx: Transaction) {
  await tx.execute(sql`SET LOCAL ROLE app_runtime`);
}

async function hbcId(tx: Transaction, name: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM hbc WHERE name = ${name}`);
  return rows[0]!.id;
}

let counter = 0;

/**
 * An ACTIVE member of an HBC (Jerusalem unless named), approved and in the HBC since yesterday,
 * so in the electorate of an election whose nominations open in this transaction (D22, D54).
 * `approved: "now"` makes one approved at the moment nominations open, so not before it.
 */
async function aMember(
  tx: Transaction,
  name = "Test Member",
  options: { hbc?: string; phone?: boolean; approved?: "yesterday" | "now" } = {},
) {
  counter++;
  const phone = options.phone === false ? null : `+25470032${String(counter).padStart(4, "0")}`;
  const createdAt = options.approved === "now" ? sql`now()` : sql`now() - interval '1 day'`;
  const hbc = await hbcId(tx, options.hbc ?? "Jerusalem");
  // As the owner: app_runtime can't date an approval or a period back (#219).
  return asOwner(tx, async () => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
      VALUES (${`32${String(counter).padStart(4, "0")}`}, ${name}, ${phone}, 'en', ${createdAt})
      RETURNING id`);
    const id = rows[0]!.id;
    await tx.execute(sql`
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      VALUES (${id}, ${hbc}, now() - interval '1 day')`);
    return id;
  });
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

async function versionOf(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ version: number }>(
    sql`SELECT version FROM election WHERE id = ${electionId}`,
  );
  return rows[0]!.version;
}

async function electionRow(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<Record<string, unknown>>(
    sql`SELECT * FROM election WHERE id = ${electionId}`,
  );
  return rows[0]!;
}

async function advance(tx: Transaction, electionId: string, to: string, actor = COMMITTEE) {
  // D58: an HBC or department election closes nominations only after its list check.
  if (to === "NOMINATIONS_CLOSED") await recordTestListCheck(tx, electionId);
  return advanceElection(tx, actor, {
    electionId,
    version: await versionOf(tx, electionId),
    to: to as never,
  });
}

/** A pilot HBC election for Jerusalem, as DRAFT. */
async function aPilot(tx: Transaction) {
  return ok(
    await createElection(tx, COMMITTEE, {
      roundId: null,
      title: "Jerusalem HBC pilot",
      scope: { type: "HBC", hbcId: await hbcId(tx, "Jerusalem") },
    }),
  ).electionId;
}

async function positionsOf(tx: Transaction, electionId: string) {
  const detail = ok(await getElection(tx, COMMITTEE, electionId)).election;
  return detail.positions;
}

/** A P-256 key pair, the public half raw (65 bytes). */
async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  return new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
}

/** An election with its voting window around now and a confirmed key, ready to open voting. */
async function readyToVote(tx: Transaction) {
  const electionId = await aPilot(tx);
  ok(
    await updateElection(tx, COMMITTEE, {
      electionId,
      version: 0,
      details: {
        votingOpensAt: new Date(Date.now() - 3_600_000),
        votingClosesAt: new Date(Date.now() + 3_600_000),
      },
    }),
  );
  ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  const { fingerprint } = ok(
    await setPublicKey(tx, COMMITTEE, {
      electionId,
      version: await versionOf(tx, electionId),
      publicKey: await keyPair(),
    }),
  );
  ok(await confirmKeyFingerprint(tx, COMMITTEE, { electionId, fingerprint }));
  return electionId;
}

async function sqlState(tx: Transaction, run: () => Promise<unknown>): Promise<string | null> {
  try {
    await tx.transaction(async (inner) => {
      void inner;
      await run();
    });
    return null;
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return (error as { code?: string }).code ?? cause?.code ?? "unknown";
  }
}

async function auditActions(tx: Transaction, entityId: string) {
  const { rows } = await tx.execute<{ action: string; after: Record<string, unknown> | null }>(
    sql`SELECT action, after FROM audit_entry WHERE entity_id = ${entityId} ORDER BY id`,
  );
  return rows;
}

describe("createElection (D55, D56)", () => {
  it("creates a pilot as DRAFT with no round and the HBC's three positions, audited", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      expect(await electionRow(tx, electionId)).toMatchObject({
        status: "DRAFT",
        is_pilot: true,
        round_id: null,
        scope_type: "HBC",
        online_voting: true,
      });
      expect((await positionsOf(tx, electionId)).map((p) => p.title)).toEqual([
        "Chairperson",
        "Secretary",
        "Treasurer",
      ]);
      expect((await auditActions(tx, electionId)).map((a) => a.action)).toEqual([
        "election.create",
      ]);
    });
  });

  it("puts official elections in a round, with the department and PCC templates", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const { roundId } = ok(await createRound(tx, COMMITTEE, { title: "January 2027" }));
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM department WHERE name = 'KAYO'`,
      );
      const dept = ok(
        await createElection(tx, COMMITTEE, {
          roundId,
          title: "KAYO 2027",
          scope: { type: "DEPARTMENT", departmentId: rows[0]!.id },
        }),
      );
      const parish = ok(
        await createElection(tx, SUPER, {
          roundId,
          title: "PCC 2027",
          scope: { type: "PARISH" },
        }),
      );
      expect((await positionsOf(tx, dept.electionId)).map((p) => p.title)).toEqual([
        "Chairperson",
        "Secretary",
        "Treasurer",
      ]);
      expect((await positionsOf(tx, parish.electionId)).map((p) => p.title)).toEqual([
        "Parish Secretary",
        "Parish Treasurer",
        "People's Warden",
      ]);
      expect(await electionRow(tx, parish.electionId)).toMatchObject({
        is_pilot: false,
        round_id: roundId,
      });
    });
  });

  it("refuses a bad title or an unknown round or unit", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const scope = { type: "PARISH" } as const;
      expect(await createElection(tx, COMMITTEE, { roundId: null, title: "x", scope })).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(
        await createElection(tx, COMMITTEE, {
          roundId: "00000000-0000-4000-8000-000000000032",
          title: "Nowhere",
          scope,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
    });
  });
});

describe("the lifecycle (election_guard)", () => {
  it("opens and closes nominations with database-clock times, one step at a time", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      expect(await advance(tx, electionId, "NOMINATIONS_CLOSED")).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      const row = await electionRow(tx, electionId);
      expect(row.nominations_opened_at).not.toBeNull();
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      expect((await electionRow(tx, electionId)).nominations_closed_at).not.toBeNull();
      // One step at a time: the tally comes after voting closes (#36).
      expect(await advance(tx, electionId, "TALLIED")).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      expect((await auditActions(tx, electionId)).map((a) => a.action)).toEqual([
        "election.create",
        "election.open_nominations",
        "election.close_nominations",
      ]);
    });
  });

  it("refuses a skipped step or a changed scope even from SQL, and stale versions", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election SET status = 'VOTING_OPEN' WHERE id = ${electionId}`),
        ),
      ).toBe("EL001");
      expect(
        await sqlState(tx, () =>
          tx.execute(
            sql`UPDATE election SET nominations_opened_at = now() WHERE id = ${electionId}`,
          ),
        ),
      ).toBe("42501"); // the application can't write the transition times
      expect(
        await advanceElection(tx, COMMITTEE, { electionId, version: 7, to: "NOMINATIONS_OPEN" }),
      ).toEqual({ ok: false, reason: "stale" });
    });
  });

  it("adds positions only to a DRAFT election", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`INSERT INTO position (election_id, title, sort_order)
                         VALUES (${electionId}, 'Patron', 9)`),
        ),
      ).toBe("EL001");
    });
  });

  it("won't mark an online election tallied before its ballots are shuffled, even from SQL", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await readyToVote(tx);
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      // Closed by hand, so the module's shuffle never ran.
      await tx.execute(sql`UPDATE election SET status = 'VOTING_CLOSED' WHERE id = ${electionId}`);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election SET status = 'TALLIED' WHERE id = ${electionId}`),
        ),
      ).toBe("EL006");
    });
  });

  it("won't open voting without a window, or online voting without a confirmed key", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      expect(await advance(tx, electionId, "VOTING_OPEN")).toEqual({
        ok: false,
        reason: "not_ready",
      });
      // D37's fallback: check-in only needs the window, not a key.
      expect(
        await updateElection(tx, COMMITTEE, {
          electionId,
          version: await versionOf(tx, electionId),
          details: {
            onlineVoting: false,
            votingOpensAt: new Date(Date.now() - 60_000),
            votingClosesAt: new Date(Date.now() + 60_000),
          },
        }),
      ).toEqual({ ok: true });
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      expect(
        await updateElection(tx, COMMITTEE, {
          electionId,
          version: await versionOf(tx, electionId),
          details: { title: "Too late" },
        }),
      ).toEqual({ ok: false, reason: "wrong_status" });
      expect(await advance(tx, electionId, "VOTING_CLOSED")).toEqual({ ok: true });
    });
  });
});

describe("the public key (ADR 0004 §1)", () => {
  it("is entered only in NOMINATIONS_CLOSED; replacing it clears the confirmation", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      const key = await keyPair();
      expect(await setPublicKey(tx, COMMITTEE, { electionId, version: 0, publicKey: key })).toEqual(
        { ok: false, reason: "wrong_status" },
      );
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      expect(
        await setPublicKey(tx, COMMITTEE, {
          electionId,
          version: await versionOf(tx, electionId),
          publicKey: key.slice(1),
        }),
      ).toEqual({ ok: false, reason: "invalid" });
      const first = ok(
        await setPublicKey(tx, COMMITTEE, {
          electionId,
          version: await versionOf(tx, electionId),
          publicKey: key,
        }),
      );
      expect(
        await confirmKeyFingerprint(tx, COMMITTEE, {
          electionId,
          fingerprint: "0000 0000 0000 0000 0000 0000 0000 0000",
        }),
      ).toEqual({ ok: false, reason: "fingerprint_mismatch" });
      ok(
        await confirmKeyFingerprint(tx, COMMITTEE, { electionId, fingerprint: first.fingerprint }),
      );
      expect((await electionRow(tx, electionId)).key_confirmed_at).not.toBeNull();

      ok(
        await setPublicKey(tx, COMMITTEE, {
          electionId,
          version: await versionOf(tx, electionId),
          publicKey: await keyPair(),
        }),
      );
      expect((await electionRow(tx, electionId)).key_confirmed_at).toBeNull();
      const actions = await auditActions(tx, electionId);
      expect(actions.map((a) => a.action)).toContain("election.confirm_key_fingerprint");
      // The audit holds fingerprints, never the key itself.
      expect(JSON.stringify(actions)).not.toMatch(/publicKey/);
    });
  });

  it("is fixed once voting opens, even from SQL", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await readyToVote(tx);
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      const other = Buffer.from(await keyPair());
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election SET public_key = ${other} WHERE id = ${electionId}`),
        ),
      ).toBe("EL001");
    });
  });
});

describe("nominations (D17, D56, D62, invariant 5)", () => {
  it("are entered only while nominations are open, then accepted or withdrawn", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      const [chair] = await positionsOf(tx, electionId);
      const [who, by, second] = [await aMember(tx), await aMember(tx), await aMember(tx)];
      const nomination = {
        positionId: chair!.id,
        memberId: who,
        source: "FLOOR" as const,
        nominatedByMemberId: by,
        secondedByMemberId: second,
      };
      expect(await nominate(tx, COMMITTEE, nomination)).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      const { candidateId } = ok(await nominate(tx, SUPER, nomination));
      expect(await nominate(tx, COMMITTEE, nomination)).toEqual({
        ok: false,
        reason: "already_nominated",
      });
      // Nominations can't close with a nomination neither accepted nor withdrawn.
      expect(await advance(tx, electionId, "NOMINATIONS_CLOSED")).toEqual({
        ok: false,
        reason: "nominations_pending",
      });
      ok(await acceptCandidacy(tx, COMMITTEE, candidateId));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      // Invariant 5: the candidate list is frozen.
      expect(await withdrawCandidacy(tx, COMMITTEE, candidateId)).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      expect((await auditActions(tx, candidateId)).map((a) => a.action)).toEqual([
        "candidate.nominate",
        "candidate.accept",
      ]);
    });
  });

  it("allow one live candidacy per member per round, naming where they stand (D56)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const { roundId } = ok(await createRound(tx, COMMITTEE, { title: "January 2027" }));
      const make = async (title: string) => {
        const { electionId } = ok(
          await createElection(tx, COMMITTEE, { roundId, title, scope: { type: "PARISH" } }),
        );
        ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
        return (await positionsOf(tx, electionId))[0]!.id;
      };
      const first = await make("PCC 2027");
      const second = await make("PCC 2027 extra");
      const [who, by, sec] = [await aMember(tx), await aMember(tx), await aMember(tx)];
      const base = {
        memberId: who,
        source: "PRE" as const,
        nominatedByMemberId: by,
        secondedByMemberId: sec,
      };
      const { candidateId } = ok(await nominate(tx, COMMITTEE, { ...base, positionId: first }));
      expect(await nominate(tx, COMMITTEE, { ...base, positionId: second })).toEqual({
        ok: false,
        reason: "already_standing",
        election: "PCC 2027",
        position: "Parish Secretary",
      });
      // Withdrawing frees them to stand elsewhere in the round.
      ok(await withdrawCandidacy(tx, COMMITTEE, candidateId));
      ok(await nominate(tx, COMMITTEE, { ...base, positionId: second }));
    });
  });

  it("refuse a member already elected in the round (D56, office_holder outlives D52)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const { roundId } = ok(await createRound(tx, COMMITTEE, { title: "January 2027" }));
      const { electionId: done } = ok(
        await createElection(tx, COMMITTEE, { roundId, title: "Done", scope: { type: "PARISH" } }),
      );
      const { electionId } = ok(
        await createElection(tx, COMMITTEE, { roundId, title: "Later", scope: { type: "PARISH" } }),
      );
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      const [who, by, sec] = [await aMember(tx), await aMember(tx), await aMember(tx)];
      const donePosition = (await positionsOf(tx, done))[0]!.id;
      // The database writes office_holder when a candidate is elected (#228); here, as the owner.
      await asOwner(tx, () =>
        tx.execute(sql`INSERT INTO office_holder (election_id, position_id, round_id, member_id, member_name)
                       VALUES (${done}, ${donePosition}, ${roundId}, ${who}, 'Test Holder')`),
      );
      expect(
        await nominate(tx, COMMITTEE, {
          positionId: (await positionsOf(tx, electionId))[0]!.id,
          memberId: who,
          source: "FLOOR",
          nominatedByMemberId: by,
          secondedByMemberId: sec,
        }),
      ).toEqual({ ok: false, reason: "already_elected" });
    });
  });

  it("refuse an election committee member, and a candidate can't join the committee (D62)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await aPilot(tx);
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      const [chair, vice] = await positionsOf(tx, electionId);
      const [committee, standing, by, sec] = [
        await aMember(tx),
        await aMember(tx),
        await aMember(tx),
        await aMember(tx),
      ];
      const admin = await staffUser(tx, ["SUPER_ADMIN"]);
      const member1 = await staffUser(tx, []);
      const member2 = await staffUser(tx, []);
      const actor = { type: "STAFF" as const, userId: admin.id };

      expect(
        await grantElectionCommitteeMember(tx, { userId: member1.id, memberId: committee, actor }),
      ).toEqual({ ok: true });
      const nomination = {
        source: "PRE" as const,
        nominatedByMemberId: by,
        secondedByMemberId: sec,
      };
      expect(
        await nominate(tx, COMMITTEE, {
          ...nomination,
          positionId: chair!.id,
          memberId: committee,
        }),
      ).toEqual({ ok: false, reason: "committee_member" });

      ok(
        await nominate(tx, COMMITTEE, { ...nomination, positionId: vice!.id, memberId: standing }),
      );
      expect(
        await grantElectionCommitteeMember(tx, { userId: member2.id, memberId: standing, actor }),
      ).toEqual({ ok: false, reason: "candidate" });
      // Someone with no member record can serve on the committee.
      expect(
        await grantElectionCommitteeMember(tx, { userId: member2.id, memberId: null, actor }),
      ).toEqual({ ok: true });
    });
  });

  it("keep the member link of a grant fixed, and the role off plain grants", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const someone = await aMember(tx);
      const user = await staffUser(tx, ["ELECTION_COMMITTEE_MEMBER"]);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE role_assignment SET member_id = ${someone}, no_member_record = false
                          WHERE user_id = ${user.id}`),
        ),
      ).toBe("23514");
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`INSERT INTO role_assignment (user_id, role, granted_by_user_id)
                         VALUES (${user.id}, 'ELECTION_COMMITTEE_MEMBER', ${user.id})`),
        ),
      ).toBe("23514"); // no member link: role_assignment_member_link_check
    });
  });
});

describe("grants and the committee (D59, D62)", () => {
  it("never revive a revoked grant, which would skip the candidate check", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const someone = await aMember(tx);
      const admin = await staffUser(tx, ["SUPER_ADMIN"]);
      const user = await staffUser(tx, []);
      const actor = { type: "STAFF" as const, userId: admin.id };
      ok(await grantElectionCommitteeMember(tx, { userId: user.id, memberId: someone, actor }));
      await tx.execute(sql`UPDATE role_assignment SET revoked_at = now()
                            WHERE user_id = ${user.id} AND revoked_at IS NULL`);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE role_assignment SET revoked_at = NULL WHERE user_id = ${user.id}`),
        ),
      ).toBe("23514");
    });
  });

  it("are never given to yourself: a Super Administrator can't reach the key (ADR 0004 §5)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const admin = await staffUser(tx, ["SUPER_ADMIN"]);
      expect(
        await grantElectionCommitteeMember(tx, {
          userId: admin.id,
          memberId: null,
          actor: { type: "STAFF", userId: admin.id },
        }),
      ).toEqual({ ok: false, reason: "self" });
    });
  });
});

describe("the electorate (#33, D22, D54, D71, invariants 5 and 6)", () => {
  async function electorate(tx: Transaction, electionId: string) {
    const { rows } = await tx.execute<{ member_id: string; remote_allowed: boolean }>(
      sql`SELECT member_id, remote_allowed FROM electorate_entry WHERE election_id = ${electionId}`,
    );
    return new Map(rows.map((r) => [r.member_id, r.remote_allowed]));
  }

  async function setStatus(tx: Transaction, memberId: string, status: string) {
    await tx.execute(
      sql`UPDATE member SET status = ${status}, status_reason = 'Test' WHERE id = ${memberId}`,
    );
  }

  /**
   * Ends the member's HBC period an hour after now and starts one in `to`, as the owner: a
   * transfer made after nominations open, which app_runtime can only date now (#219).
   */
  async function transfer(tx: Transaction, memberId: string, to: string) {
    const hbc = await hbcId(tx, to);
    await asOwner(tx, async () => {
      await tx.execute(sql`
        UPDATE member_hbc_assignment SET valid_to = now() + interval '1 hour'
         WHERE member_id = ${memberId} AND valid_to IS NULL`);
      await tx.execute(sql`
        INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
        VALUES (${memberId}, ${hbc}, now() + interval '1 hour')`);
    });
  }

  it("freezes an HBC's members as at nominations open when nominations close, audited", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const withPhone = await aMember(tx);
      const noPhone = await aMember(tx, "Test Member", { phone: false });
      const inactive = await aMember(tx);
      const deceased = await aMember(tx);
      const transferredOut = await aMember(tx);
      const otherHbc = await aMember(tx, "Test Member", { hbc: "Zion Freretown" });
      const approvedAtOpen = await aMember(tx, "Test Member", { approved: "now" });
      const movedOut = await aMember(tx);
      const movedIn = await aMember(tx, "Test Member", { hbc: "Zion Freretown" });
      await setStatus(tx, inactive, "INACTIVE");
      await setStatus(tx, deceased, "DECEASED");
      await setStatus(tx, transferredOut, "TRANSFERRED_OUT");
      // Transfers while nominations are open don't move a voter (D54).
      await transfer(tx, movedOut, "Zion Freretown");
      await transfer(tx, movedIn, "Jerusalem");

      const electionId = await aPilot(tx);
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      expect(await electorate(tx, electionId)).toEqual(new Map());
      const closed = ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));

      const frozen = await electorate(tx, electionId);
      expect(frozen).toEqual(
        new Map([
          [withPhone, true],
          [noPhone, false],
          [inactive, true],
          [movedOut, true],
        ]),
      );
      for (const id of [deceased, transferredOut, otherHbc, approvedAtOpen, movedIn]) {
        expect(frozen.has(id)).toBe(false);
      }
      // Other members of Jerusalem in the test database count too: compare with the table.
      const size = { eligible: frozen.size, online: [...frozen.values()].filter(Boolean).length };
      expect(closed.electorate).toEqual({ ...size, manual: size.eligible - size.online });
      const entry = (await auditActions(tx, electionId)).at(-1)!;
      expect(entry).toEqual({
        action: "election.close_nominations",
        after: { status: "NOMINATIONS_CLOSED", electorate: closed.electorate },
      });
    });
  });

  it("takes a department's confirmed roster as at nominations open (E4, D62)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM department WHERE name = 'KAYO'`,
      );
      const kayo = rows[0]!.id;
      const roster = async (
        memberId: string,
        state: "DECLARED" | "CONFIRMED",
        from = sql`now() - interval '1 day'`,
        to = sql`NULL`,
      ) =>
        asOwner(tx, () =>
          tx.execute(sql`
            INSERT INTO department_membership
              (member_id, department_id, state, valid_from, valid_to, confirmed_by_user_id, confirmed_at)
            VALUES (${memberId}, ${kayo}, ${state}, ${from}, ${to},
                    ${state === "CONFIRMED" ? "test-committee-32" : null},
                    ${state === "CONFIRMED" ? sql`now()` : sql`NULL`})`),
        );
      const confirmed = await aMember(tx);
      const declared = await aMember(tx);
      const declaredLate = await aMember(tx);
      const leftDuringNominations = await aMember(tx);
      const otherHbcConfirmed = await aMember(tx, "Test Member", { hbc: "Zion Freretown" });
      const confirmedDuringNominations = await aMember(tx);
      await roster(confirmed, "CONFIRMED");
      await roster(confirmedDuringNominations, "DECLARED");
      await roster(declared, "DECLARED");
      await roster(declaredLate, "CONFIRMED", sql`now() + interval '1 hour'`);
      await roster(leftDuringNominations, "CONFIRMED", undefined, sql`now() + interval '1 hour'`);
      await roster(otherHbcConfirmed, "CONFIRMED");

      const { roundId } = ok(await createRound(tx, COMMITTEE, { title: "January 2027" }));
      const { electionId } = ok(
        await createElection(tx, COMMITTEE, {
          roundId,
          title: "KAYO 2027",
          scope: { type: "DEPARTMENT", departmentId: kayo },
        }),
      );
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      // The leader's signed list comes back while nominations are open: the confirmation
      // updates the declared period in place, so it still stands from before they opened (§7.6).
      // It names the list check recorded with it (#171; recordListCheck is tested in
      // election-safeguards.test.ts).
      await recordTestListCheck(tx, electionId);
      await tx.execute(sql`
        UPDATE department_membership
           SET state = 'CONFIRMED', confirmed_by_user_id = 'test-committee-32', confirmed_at = now(),
               confirmed_in_election_id = ${electionId}
         WHERE member_id = ${confirmedDuringNominations} AND valid_to IS NULL`);
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));

      expect([...(await electorate(tx, electionId)).keys()].sort()).toEqual(
        [confirmed, leftDuringNominations, otherHbcConfirmed, confirmedDuringNominations].sort(),
      );
    });
  });

  it("takes every approved ACTIVE or INACTIVE member for the parish, whatever their HBC", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const jerusalem = await aMember(tx);
      const zion = await aMember(tx, "Test Member", { hbc: "Zion Freretown" });
      const inactive = await aMember(tx);
      const deceased = await aMember(tx);
      const late = await aMember(tx, "Test Member", { approved: "now" });
      await setStatus(tx, inactive, "INACTIVE");
      await setStatus(tx, deceased, "DECEASED");
      const { electionId } = ok(
        await createElection(tx, COMMITTEE, {
          roundId: null,
          title: "Parish pilot",
          scope: { type: "PARISH" },
        }),
      );
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      const frozen = await electorate(tx, electionId);
      for (const id of [jerusalem, zion, inactive]) expect(frozen.has(id)).toBe(true);
      for (const id of [deceased, late]) expect(frozen.has(id)).toBe(false);
    });
  });

  it("won't close nominations while an accepted candidate isn't in it, and shows who (EL007)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const [eligible, nominator, seconder] = [
        await aMember(tx),
        await aMember(tx),
        await aMember(tx),
      ];
      const outsider = await aMember(tx, "Test Member", { hbc: "Zion Freretown" });
      const electionId = await aPilot(tx);

      const draft = ok(await getElection(tx, COMMITTEE, electionId)).election;
      expect(draft.electorate).toBeNull();

      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      const [chair, vice] = await positionsOf(tx, electionId);
      const enter = async (positionId: string, memberId: string) => {
        const { candidateId } = ok(
          await nominate(tx, COMMITTEE, {
            positionId,
            memberId,
            source: "PRE",
            nominatedByMemberId: nominator,
            secondedByMemberId: seconder,
          }),
        );
        ok(await acceptCandidacy(tx, COMMITTEE, candidateId));
        return candidateId;
      };
      await enter(chair!.id, eligible);
      const outsiderCandidacy = await enter(vice!.id, outsider);

      // The committee sees it before trying to close.
      const open = ok(await getElection(tx, COMMITTEE, electionId)).election;
      expect(open.electorate).toMatchObject({ frozen: false });
      expect(open.electorate!.eligible).toBeGreaterThan(0);
      const marks = Object.fromEntries(
        open.positions.flatMap((p) => p.candidates.map((c) => [c.memberId, c.inElectorate])),
      );
      expect(marks).toEqual({ [eligible]: true, [outsider]: false });

      expect(await advance(tx, electionId, "NOMINATIONS_CLOSED")).toEqual({
        ok: false,
        reason: "candidate_not_eligible",
      });
      expect(await electionRow(tx, electionId)).toMatchObject({ status: "NOMINATIONS_OPEN" });
      expect(await electorate(tx, electionId)).toEqual(new Map());

      // A candidate marked deceased while nominations are open blocks the close too (D71).
      ok(await withdrawCandidacy(tx, COMMITTEE, outsiderCandidacy));
      await setStatus(tx, eligible, "DECEASED");
      expect(await advance(tx, electionId, "NOMINATIONS_CLOSED")).toMatchObject({
        reason: "candidate_not_eligible",
      });
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM candidate WHERE member_id = ${eligible} AND election_id = ${electionId}`,
      );
      ok(await withdrawCandidacy(tx, COMMITTEE, rows[0]!.id));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      const closed = ok(await getElection(tx, COMMITTEE, electionId)).election;
      expect(closed.electorate).toMatchObject({ frozen: true });
      // Every accepted candidate is in it now (invariant 6): candidates aren't marked.
      expect(closed.positions.flatMap((p) => p.candidates.map((c) => c.inElectorate))).toEqual([
        null,
        null,
      ]);
    });
  });

  it("never changes once frozen: the app can't write it, and later changes don't move it", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const voter = await aMember(tx);
      const latecomer = await aMember(tx, "Test Member", { approved: "now" });
      const electionId = await aPilot(tx);
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      const before = await electorate(tx, electionId);
      expect(before.has(voter)).toBe(true);

      // Marked deceased after the freeze: still counted (D71); #34 and #35 refuse the vote.
      await setStatus(tx, voter, "DECEASED");
      expect(await electorate(tx, electionId)).toEqual(before);

      for (const statement of [
        sql`INSERT INTO electorate_entry (election_id, member_id, remote_allowed)
            VALUES (${electionId}, ${latecomer}, true)`,
        sql`UPDATE electorate_entry SET remote_allowed = false WHERE election_id = ${electionId}`,
        sql`DELETE FROM electorate_entry WHERE election_id = ${electionId}`,
      ]) {
        expect(await sqlState(tx, () => tx.execute(statement))).toBe("42501");
        await asOwner(tx, async () => {
          await tx.execute(sql`SET LOCAL ROLE readonly_ops`);
          expect(await sqlState(tx, () => tx.execute(statement))).toBe("42501");
        });
      }
      expect(await electorate(tx, electionId)).toEqual(before);
    });
  });
});

describe("concurrency (invariant 5, EL004)", () => {
  // Two connections, so the setup is committed and removed afterwards, as the owner.
  const connect = async () => {
    const client = new Client({ connectionString: testDatabaseUrl() });
    await client.connect();
    return client;
  };

  it("closing nominations waits for a nomination being entered, then refuses to close", async () => {
    const [owner, a, b] = [await connect(), await connect(), await connect()];
    let electionId: string | undefined;
    const memberIds: string[] = [];
    try {
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO election (is_pilot, title, scope_type, created_by_user_id)
         VALUES (true, 'Concurrency test 32', 'PARISH', 'test-32') RETURNING id`,
      );
      electionId = rows[0]!.id;
      const position = await owner.query<{ id: string }>(
        `INSERT INTO position (election_id, title, sort_order) VALUES ($1, 'Parish Secretary', 1)
         RETURNING id`,
        [electionId],
      );
      await owner.query(`UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`, [
        electionId,
      ]);
      for (let n = 1; n <= 3; n++) {
        const member = await owner.query<{ id: string }>(
          `INSERT INTO member (fwo_number, full_name, phone_e164, language)
           VALUES ($1, 'Test Member', $2, 'en') RETURNING id`,
          [`32900${n}`, `+25470032900${n}`],
        );
        memberIds.push(member.rows[0]!.id);
      }

      // A enters a nomination and hasn't committed yet.
      await a.query("BEGIN");
      await a.query("SET LOCAL ROLE app_runtime");
      await a.query(
        `INSERT INTO candidate (position_id, election_id, member_id, source,
                                nominated_by_member_id, seconded_by_member_id, entered_by_user_id)
         VALUES ($1, $2, $3, 'FLOOR', $4, $5, 'test-32')`,
        [position.rows[0]!.id, electionId, ...memberIds],
      );

      // B closes nominations: it waits for A, then sees the pending nomination.
      await b.query("BEGIN");
      await b.query("SET LOCAL ROLE app_runtime");
      await b.query("SET LOCAL lock_timeout = '10s'");
      const closing = b
        .query(`UPDATE election SET status = 'NOMINATIONS_CLOSED' WHERE id = $1`, [electionId])
        .then(
          () => null,
          (error: { code?: string }) => error.code,
        );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await a.query("COMMIT");
      expect(await closing).toBe("EL004");
      await b.query("ROLLBACK");
    } finally {
      await a.query("ROLLBACK").catch(() => undefined);
      await b.query("ROLLBACK").catch(() => undefined);
      if (electionId) {
        await owner.query("DELETE FROM candidate WHERE election_id = $1", [electionId]);
        await owner.query("DELETE FROM position WHERE election_id = $1", [electionId]);
        await owner.query("DELETE FROM election WHERE id = $1", [electionId]);
      }
      await owner.query("DELETE FROM member WHERE id = ANY($1)", [memberIds]);
      await Promise.all([owner.end(), a.end(), b.end()]);
    }
  });
});

describe("ballots (ADR 0004 §2)", () => {
  const ciphertext = (n: number) => Buffer.from(`synthetic-ciphertext-${n}`);

  it("go into the cast box only through cast_ballot, and the app can't read either table", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await readyToVote(tx);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.cast_ballot(${electionId}::uuid, ${ciphertext(0)})`),
        ),
      ).toBe("EL005"); // not open yet
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      await tx.execute(sql`SELECT public.cast_ballot(${electionId}::uuid, ${ciphertext(1)})`);
      for (const statement of [
        sql`SELECT * FROM ballot_cast`,
        sql`SELECT * FROM ballot`,
        sql`INSERT INTO ballot_cast (election_id, ciphertext) VALUES (${electionId}, ${ciphertext(2)})`,
      ]) {
        expect(await sqlState(tx, () => tx.execute(statement))).toBe("42501");
      }
      await tx.execute(sql`SET LOCAL ROLE readonly_ops`);
      expect(await sqlState(tx, () => tx.execute(sql`SELECT * FROM ballot_cast`))).toBe("42501");
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.cast_ballot(${electionId}::uuid, ${ciphertext(3)})`),
        ),
      ).toBe("42501"); // EXECUTE is revoked from PUBLIC: only app_runtime may call it
    });
  });

  it("are refused after the window closes, whatever the status says", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await readyToVote(tx);
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      await asOwner(tx, () =>
        tx.execute(sql`ALTER TABLE election DISABLE TRIGGER election_guard`).then(() =>
          tx.execute(sql`UPDATE election SET voting_closes_at = clock_timestamp() - interval '1 second'
                          WHERE id = ${electionId}`),
        ),
      );
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.cast_ballot(${electionId}::uuid, ${ciphertext(1)})`),
        ),
      ).toBe("EL005");
    });
  });

  it("are shuffled into ballot when voting closes, then counted; a pilot's stay sealed", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const electionId = await readyToVote(tx);
      ok(await advance(tx, electionId, "VOTING_OPEN"));
      for (let n = 1; n <= 5; n++) {
        await tx.execute(sql`SELECT public.cast_ballot(${electionId}::uuid, ${ciphertext(n)})`);
      }
      const castIds = await asOwner(tx, async () => {
        const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM ballot_cast`);
        return rows.map((r) => r.id);
      });
      expect(await countBallots(tx, COMMITTEE, electionId)).toEqual({
        ok: false,
        reason: "wrong_status",
      });

      expect(await advance(tx, electionId, "VOTING_CLOSED")).toEqual({
        ok: true,
        ballotsShuffled: 5,
      });
      const after = await asOwner(tx, async () => {
        const cast = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM ballot_cast`,
        );
        const shuffled = await tx.execute<{ id: string; xmin: string }>(
          sql`SELECT id, xmin::text AS xmin FROM ballot WHERE election_id = ${electionId}`,
        );
        return { cast: cast.rows[0]!.n, shuffled: shuffled.rows };
      });
      expect(after.cast).toBe(0);
      expect(after.shuffled).toHaveLength(5);
      expect(new Set(after.shuffled.map((r) => r.xmin)).size).toBe(1); // one transaction id
      expect(after.shuffled.some((r) => castIds.includes(r.id))).toBe(false); // new ids

      expect(await countBallots(tx, COMMITTEE, electionId)).toEqual({ ok: true, count: 5 });
      // A pilot: sealed until its paper result is declared (D38), in the module and the
      // function. The export itself is tested at an official election (results.test.ts).
      expect(await exportBallots(tx, COMMITTEE, electionId)).toEqual({
        ok: false,
        reason: "sealed",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT * FROM public.export_ballots(${electionId}::uuid, 'test')`),
        ),
      ).toBe("EL001");
      expect((await auditActions(tx, electionId)).map((a) => [a.action, a.after])).toEqual(
        expect.arrayContaining([["election.shuffle_ballots", { ballots: 5 }]]),
      );
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.shuffle_ballots(${electionId}::uuid, 'again')`),
        ),
      ).toBe("EL006"); // once only
    });
  });
});

describe("the elections screens' lists and member search (#204)", () => {
  it("lists rounds, newest first", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const round = ok(await createRound(tx, COMMITTEE, { title: "Elections 2027 (test)" }));
      const { rounds } = ok(await listRounds(tx, SUPER));
      expect(rounds).toContainEqual({ id: round.roundId, title: "Elections 2027 (test)" });
    });
  });

  it("finds members by FWO number or name, with their HBC and never a phone", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const id = await aMember(tx, "Picker Zawadi Testname", { hbc: "Zion Freretown" });
      const { rows } = await tx.execute<{ fwo_number: string }>(
        sql`SELECT fwo_number FROM member WHERE id = ${id}`,
      );
      const fwoNumber = rows[0]!.fwo_number;

      const byName = ok(await findMembers(tx, COMMITTEE, { query: "  zawadi   testname " }));
      expect(byName).toMatchObject({ total: 1 });
      expect(byName.members).toEqual([
        { memberId: id, fullName: "Picker Zawadi Testname", fwoNumber, hbcName: "Zion Freretown" },
      ]);
      // Leading zeros don't count (D61).
      const byFwo = ok(await findMembers(tx, SUPER, { query: `00${fwoNumber}` }));
      expect(byFwo.members.map((m) => m.memberId)).toEqual([id]);
      // Never by phone.
      expect(ok(await findMembers(tx, COMMITTEE, { query: "+254700320001" })).total).toBe(0);
      // A wildcard is a character, not a pattern.
      expect(ok(await findMembers(tx, COMMITTEE, { query: "%%" })).total).toBe(0);

      // A closed record is never found (D71): its name is still held until D45 removes it.
      const closed = await aMember(tx, "Picker Closed Testname");
      await tx.execute(
        sql`UPDATE member SET status = 'DECEASED', status_reason = 'Test' WHERE id = ${closed}`,
      );
      expect(ok(await findMembers(tx, COMMITTEE, { query: "closed testname" })).total).toBe(0);

      expect(await findMembers(tx, COMMITTEE, { query: "z" })).toEqual({
        ok: false,
        reason: "invalid",
      });

      // Each search is recorded with its number of results, never the terms (D31, rule 2).
      const audit = await asOwner(tx, () =>
        tx.execute<{ results: number; text: string }>(sql`
          SELECT (a.after ->> 'results')::int AS results, to_jsonb(a)::text AS text
            FROM audit_entry a
           WHERE a.action = 'member.search' AND a.actor_id IN (${COMMITTEE.userId}, ${SUPER.userId})
           ORDER BY a.id`),
      );
      expect(audit.rows.map((r) => r.results)).toEqual([1, 1, 0, 0, 0]);
      for (const row of audit.rows) expect(row.text).not.toMatch(/zawadi/i);
    });
  });
});

describe("authorisation for every role/action pair (rule 1, database-design.md §7.4)", () => {
  // administer: Election Committee Member or Super Administrator. keysAndBallots: Election
  // Committee Member only. Each action is tried with each role; only "forbidden" is checked,
  // since an allowed actor may still be refused for the state of the election.
  const ROLES: (StaffRole | "none")[] = [
    "ELECTION_COMMITTEE_MEMBER",
    "SUPER_ADMIN",
    "MEMBERSHIP_ADMIN",
    "REGISTRATION_OFFICER",
    "none",
  ];
  const ADMINISTER = new Set(["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"]);
  const KEYS = new Set(["ELECTION_COMMITTEE_MEMBER"]);
  const unknown = "00000000-0000-4000-8000-000000000032";

  const ACTIONS: [string, Set<string>, (tx: Transaction, a: ElectionActor) => Promise<unknown>][] =
    [
      ["createRound", ADMINISTER, (tx, a) => createRound(tx, a, { title: "Round" })],
      [
        "createElection",
        ADMINISTER,
        (tx, a) =>
          createElection(tx, a, { roundId: null, title: "Pilot", scope: { type: "PARISH" } }),
      ],
      [
        "updateElection",
        ADMINISTER,
        (tx, a) => updateElection(tx, a, { electionId: unknown, version: 0, details: {} }),
      ],
      [
        "advanceElection",
        ADMINISTER,
        (tx, a) =>
          advanceElection(tx, a, { electionId: unknown, version: 0, to: "NOMINATIONS_OPEN" }),
      ],
      [
        "nominate",
        ADMINISTER,
        (tx, a) =>
          nominate(tx, a, {
            positionId: unknown,
            memberId: unknown,
            source: "FLOOR",
            nominatedByMemberId: unknown,
            secondedByMemberId: unknown,
          }),
      ],
      ["acceptCandidacy", ADMINISTER, (tx, a) => acceptCandidacy(tx, a, unknown)],
      ["withdrawCandidacy", ADMINISTER, (tx, a) => withdrawCandidacy(tx, a, unknown)],
      ["listElections", ADMINISTER, (tx, a) => listElections(tx, a)],
      ["listRounds", ADMINISTER, (tx, a) => listRounds(tx, a)],
      ["findMembers", ADMINISTER, (tx, a) => findMembers(tx, a, { query: "Nobody" })],
      ["getElection", ADMINISTER, (tx, a) => getElection(tx, a, unknown)],
      [
        "setPublicKey",
        KEYS,
        (tx, a) =>
          setPublicKey(tx, a, { electionId: unknown, version: 0, publicKey: new Uint8Array(65) }),
      ],
      [
        "confirmKeyFingerprint",
        KEYS,
        (tx, a) =>
          confirmKeyFingerprint(tx, a, { electionId: unknown, fingerprint: "0".repeat(32) }),
      ],
      ["countBallots", KEYS, (tx, a) => countBallots(tx, a, unknown)],
      ["exportBallots", KEYS, (tx, a) => exportBallots(tx, a, unknown)],
    ];

  for (const role of ROLES) {
    it(`${role}`, async () => {
      await rolledBack(db, async (tx) => {
        await asApp(tx);
        const actor = actorWith(role === "none" ? [] : [role]);
        for (const [name, allowed, run] of ACTIONS) {
          const result = (await run(tx, actor)) as { ok: boolean; reason?: string };
          const forbidden = !result.ok && result.reason === "forbidden";
          expect(forbidden, name).toBe(!allowed.has(role));
        }
      });
    });
  }
});
