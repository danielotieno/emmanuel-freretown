import { describe, expect, it } from "vitest";
import { GLOBAL, type RoleGrant, type StaffRole } from "../access";
import {
  addVotes,
  checkTitle,
  contestedPositions,
  detailsEditable,
  ELECTION_STATUSES,
  fingerprintOf,
  formatFingerprint,
  isP256PublicKey,
  mayDo,
  memberSeesCounts,
  nextStatus,
  outcomeOf,
  pinnedKeyFor,
  POSITION_TEMPLATES,
  readFingerprint,
  readPublicKey,
  removalDueAt,
  removalPlan,
  rerunTitle,
  sameWinner,
  type ElectionWork,
  type RemovalState,
} from "./rules";

describe("POSITION_TEMPLATES (D55, D16)", () => {
  it("lists five HBC positions, four department positions and three PCC seats, in order", () => {
    expect(POSITION_TEMPLATES.HBC).toEqual([
      "Chairperson",
      "Vice Chairperson",
      "Secretary",
      "Assistant Secretary",
      "Treasurer",
    ]);
    expect(POSITION_TEMPLATES.DEPARTMENT).toEqual([
      "Chairperson",
      "Vice Chairperson",
      "Secretary",
      "Treasurer",
    ]);
    // Appointed and ex officio PCC seats are not run by the system (E5).
    expect(POSITION_TEMPLATES.PARISH).toEqual([
      "Parish Secretary",
      "Parish Treasurer",
      "People's Warden",
    ]);
  });
});

describe("the election lifecycle (domain-model.md §4)", () => {
  it("moves one step at a time from DRAFT to RESULTS_DECLARED", () => {
    const walked = ["DRAFT"];
    let status = nextStatus("DRAFT");
    while (status) {
      walked.push(status);
      status = nextStatus(status);
    }
    expect(walked).toEqual([...ELECTION_STATUSES]);
  });

  it("lets the details change only up to NOMINATIONS_CLOSED", () => {
    expect(ELECTION_STATUSES.filter(detailsEditable)).toEqual([
      "DRAFT",
      "NOMINATIONS_OPEN",
      "NOMINATIONS_CLOSED",
    ]);
  });
});

describe("contestedPositions (E3)", () => {
  it("puts only positions with two or more accepted candidates on the ballot", () => {
    const positions = [
      { title: "Chairperson", acceptedCandidates: 2 },
      { title: "Secretary", acceptedCandidates: 1 }, // unopposed
      { title: "Treasurer", acceptedCandidates: 0 }, // vacant
      { title: "Vice Chairperson", acceptedCandidates: 3 },
    ];
    expect(contestedPositions(positions).map((p) => p.title)).toEqual([
      "Chairperson",
      "Vice Chairperson",
    ]);
  });
});

describe("mayDo: who may do what (database-design.md §7.4)", () => {
  const grant = (role: StaffRole): RoleGrant => ({ role, scope: GLOBAL });
  // Every pair is listed, so a change to the rules shows up here as a deliberate edit.
  const MATRIX: Record<StaffRole, Record<ElectionWork, boolean>> = {
    ELECTION_COMMITTEE_MEMBER: {
      administer: true,
      keysAndBallots: true,
      electionDay: true,
      safeguards: true,
    },
    // ADR 0004 §5: the technical lead administers but never handles keys or ballots, and is
    // no election officer (D72). D62: the list check and integrity report are the committee's.
    SUPER_ADMIN: { administer: true, keysAndBallots: false, electionDay: false, safeguards: false },
    MEMBERSHIP_ADMIN: {
      administer: false,
      keysAndBallots: false,
      electionDay: false,
      safeguards: false,
    },
    REGISTRATION_OFFICER: {
      administer: false,
      keysAndBallots: false,
      electionDay: false,
      safeguards: false,
    },
  };
  for (const [role, works] of Object.entries(MATRIX) as [StaffRole, typeof MATRIX.SUPER_ADMIN][]) {
    for (const [work, allowed] of Object.entries(works) as [ElectionWork, boolean][]) {
      it(`${role} ${allowed ? "may" : "may not"} ${work}`, () => {
        expect(mayDo([grant(role)], work)).toBe(allowed);
      });
    }
  }
  it("refuses a staff user with no role", () => {
    expect(mayDo([], "administer")).toBe(false);
    expect(mayDo([], "keysAndBallots")).toBe(false);
  });
});

describe("checkTitle", () => {
  it("tidies spaces and accepts 2–120 characters", () => {
    expect(checkTitle("  Zion Freretown   pilot ")).toBe("Zion Freretown pilot");
    expect(checkTitle("x")).toBeNull();
    expect(checkTitle("x".repeat(121))).toBeNull();
    expect(checkTitle("Pilot​")).toBeNull();
  });
});

describe("public keys and fingerprints (ADR 0004 §1)", () => {
  it("accepts only a raw uncompressed P-256 point", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    expect(isP256PublicKey(raw)).toBe(true);
    expect(isP256PublicKey(raw.slice(0, 33))).toBe(false);
    expect(isP256PublicKey(new Uint8Array(65))).toBe(false);
  });

  it("shows the first 16 bytes of the SHA-256 in groups of four, and reads it back", async () => {
    const key = new Uint8Array(65).fill(7);
    key[0] = 4;
    const fingerprint = formatFingerprint(await fingerprintOf(key));
    expect(fingerprint).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
    expect(readFingerprint(fingerprint.toUpperCase())).toBe(fingerprint.replace(/ /g, ""));
    expect(readFingerprint("abcd")).toBeNull();
    expect(readFingerprint("g".repeat(32))).toBeNull();
  });
});

describe("pinnedKeyFor (ADR 0004 §1, #34)", () => {
  // The synthetic key pinned for the e2e elections in wrangler.jsonc: nobody's real key.
  const hex =
    "04ebad87f744f00863951b8ad7a06ab418702ee4df4864a9091bd2486352feac154c3462fce10444071bc7a159aaea7c7a5e3f307e155d76cd16fccf40d2cece17";
  const id = "e2e00000-0000-4000-8000-000000000001";
  const other = "e2e00000-0000-4000-8000-000000000002";

  it("reads the key pinned for the election, as wrangler.jsonc's object or as JSON text", () => {
    expect(pinnedKeyFor({ [id]: hex }, id)).toEqual(readPublicKey(hex));
    expect(pinnedKeyFor(JSON.stringify({ [id]: hex }), id)).toEqual(readPublicKey(hex));
  });

  it("has none for an election that isn't pinned, or when nothing is", () => {
    expect(pinnedKeyFor({ [id]: hex }, other)).toBeNull();
    expect(pinnedKeyFor({}, id)).toBeNull();
    expect(pinnedKeyFor(undefined, id)).toBeNull();
    expect(pinnedKeyFor("", id)).toBeNull();
    expect(pinnedKeyFor("not json", id)).toBeNull();
    // An inherited property is not a pin.
    expect(pinnedKeyFor({}, "constructor")).toBeNull();
  });

  it("refuses a pin that isn't a P-256 public key", () => {
    expect(pinnedKeyFor({ [id]: hex.slice(0, 128) }, id)).toBeNull();
    expect(pinnedKeyFor({ [id]: 42 }, id)).toBeNull();
  });
});

describe("readPublicKey (ADR 0004 §1, #204)", () => {
  const key = Uint8Array.from([4, ...Array.from({ length: 64 }, (_, i) => i + 1)]);
  const hex = [...key].map((b) => b.toString(16).padStart(2, "0")).join("");
  const base64 = btoa(String.fromCharCode(...key));

  it("reads the 65 bytes from hex, whatever the case, spaces, colons or line breaks", () => {
    expect(readPublicKey(hex)).toEqual(key);
    expect(readPublicKey(hex.toUpperCase().replace(/(.{8})/g, "$1 \n"))).toEqual(key);
    expect(readPublicKey(hex.replace(/(..)(?!$)/g, "$1:"))).toEqual(key);
  });

  it("reads them from base64, in either alphabet, padded or not", () => {
    expect(readPublicKey(base64)).toEqual(key);
    expect(readPublicKey(base64.replace(/=$/, ""))).toEqual(key);
    expect(readPublicKey(base64.replace(/\+/g, "-").replace(/\//g, "_"))).toEqual(key);
  });

  it("refuses anything that isn't an uncompressed P-256 point", () => {
    expect(readPublicKey("")).toBeNull();
    expect(readPublicKey("not a key")).toBeNull();
    expect(readPublicKey(hex.slice(2))).toBeNull();
    expect(readPublicKey(`02${hex.slice(2)}`)).toBeNull();
    expect(readPublicKey(`${hex}00`)).toBeNull();
  });
});

describe("outcomeOf (E3, database-design.md §7.9)", () => {
  it("leaves a position with no standing candidate vacant", () => {
    expect(outcomeOf([], null)).toEqual({ kind: "vacant" });
  });

  it("elects a single standing candidate unopposed, with no votes", () => {
    expect(outcomeOf(["a"], null)).toEqual({ kind: "unopposed", elected: "a" });
  });

  it("elects the most votes", () => {
    expect(outcomeOf(["a", "b", "c"], { a: 3, b: 7, c: 2 })).toEqual({
      kind: "elected",
      elected: "b",
    });
  });

  it("ties the candidates who share the most votes, and only them", () => {
    expect(outcomeOf(["a", "b", "c"], { a: 5, b: 5, c: 2 })).toEqual({
      kind: "tied",
      tied: ["a", "b"],
    });
    expect(outcomeOf(["a", "b"], { a: 0, b: 0 })).toEqual({ kind: "tied", tied: ["a", "b"] });
  });

  it("counts a missing figure as 0", () => {
    expect(outcomeOf(["a", "b"], { a: 1 })).toEqual({ kind: "elected", elected: "a" });
  });

  it("needs votes for a contested position", () => {
    expect(() => outcomeOf(["a", "b"], null)).toThrow();
  });
});

describe("addVotes (online plus paper)", () => {
  it("adds each candidate's votes", () => {
    expect(addVotes({ a: 3, b: 1 }, { a: 2, b: 4 })).toEqual({ a: 5, b: 5 });
    expect(addVotes({ a: 3 }, {})).toEqual({ a: 3 });
  });
});

describe("sameWinner (Q27's comparison)", () => {
  const elected = (id: string) => ({ kind: "elected" as const, elected: id });
  it("agrees when the same candidate wins, however the counts differ", () => {
    expect(sameWinner(elected("a"), elected("a"))).toBe(true);
    expect(sameWinner(elected("a"), elected("b"))).toBe(false);
  });

  it("agrees on a tie only between the same candidates, in any order", () => {
    expect(sameWinner({ kind: "tied", tied: ["b", "a"] }, { kind: "tied", tied: ["a", "b"] })).toBe(
      true,
    );
    expect(sameWinner({ kind: "tied", tied: ["a", "b"] }, elected("a"))).toBe(false);
    expect(sameWinner({ kind: "tied", tied: ["a", "b"] }, { kind: "tied", tied: ["a", "c"] })).toBe(
      false,
    );
  });
});

describe("removalPlan (D51–D53, D77, database-design.md §7.10, §7.13)", () => {
  const declared = new Date("2026-12-13T15:00:00Z");
  const at = (days: number, hours = 0) =>
    new Date(declared.getTime() + days * 86_400_000 + hours * 3_600_000);
  const state = (overrides: Partial<RemovalState> = {}): RemovalState => ({
    finalResultAt: declared,
    recordsRemovedAt: null,
    nominationsRemovedAt: null,
    complaintOpen: false,
    awaitingRerun: false,
    ...overrides,
  });

  it("falls due a week and two weeks after the final result", () => {
    expect(removalDueAt(declared, "records")).toEqual(new Date("2026-12-20T15:00:00Z"));
    expect(removalDueAt(declared, "nominations")).toEqual(new Date("2026-12-27T15:00:00Z"));
  });

  it("removes nothing before a full week, the pilot's 5-day complaint window included", () => {
    for (const now of [at(0), at(5), at(6, 23), at(7)]) {
      expect(removalPlan(state(), now)).toEqual({ kind: "not_yet", next: at(7) });
    }
  });

  it("removes the records after a week, then the nominations after two", () => {
    expect(removalPlan(state(), at(7, 1))).toEqual({ kind: "due", steps: ["records"] });
    const removed = state({ recordsRemovedAt: at(8) });
    expect(removalPlan(removed, at(8))).toEqual({ kind: "not_yet", next: at(14) });
    expect(removalPlan(removed, at(14))).toEqual({ kind: "not_yet", next: at(14) });
    expect(removalPlan(removed, at(14, 1))).toEqual({ kind: "due", steps: ["nominations"] });
    expect(
      removalPlan(state({ recordsRemovedAt: at(8), nominationsRemovedAt: at(15) }), at(400)),
    ).toEqual({ kind: "done" });
  });

  it("does both, in order, when the first was missed or held past two weeks", () => {
    expect(removalPlan(state(), at(20))).toEqual({
      kind: "due",
      steps: ["records", "nominations"],
    });
  });

  it("holds whatever is due while a complaint is open (D53)", () => {
    expect(removalPlan(state({ complaintOpen: true }), at(9))).toEqual({
      kind: "held",
      steps: ["records"],
    });
    expect(removalPlan(state({ complaintOpen: true, recordsRemovedAt: at(8) }), at(15))).toEqual({
      kind: "held",
      steps: ["nominations"],
    });
    // An open complaint before anything is due holds nothing yet.
    expect(removalPlan(state({ complaintOpen: true }), at(3))).toEqual({
      kind: "not_yet",
      next: at(7),
    });
  });

  it("waits while an official election's tie awaits its re-run (D51, D77)", () => {
    expect(removalPlan(state({ awaitingRerun: true }), at(30))).toEqual({ kind: "awaiting_rerun" });
  });

  it("counts from the last re-run's result once the tie is decided (D77)", () => {
    // The original was declared on day 0; its re-run decided the tie on day 10.
    const decided = state({ finalResultAt: at(10) });
    expect(removalPlan(decided, at(16))).toEqual({ kind: "not_yet", next: at(17) });
    expect(removalPlan(decided, at(17, 1))).toEqual({ kind: "due", steps: ["records"] });
    expect(removalPlan({ ...decided, recordsRemovedAt: at(18) }, at(24, 1))).toEqual({
      kind: "due",
      steps: ["nominations"],
    });
  });
});

describe("rerunTitle (D77)", () => {
  it("names the original and the position, within 120 characters", () => {
    expect(rerunTitle("Jerusalem HBC", "Chairperson")).toBe("Jerusalem HBC: Chairperson re-run");
    const long = rerunTitle("x".repeat(120), "Chairperson");
    expect([...long]).toHaveLength(120);
    expect(long).toMatch(/…: Chairperson re-run$/);
    expect(checkTitle(long)).toBe(long);
  });
});

describe("memberSeesCounts (D53, D57, D80)", () => {
  const DAY = 86_400_000;
  const final = new Date("2027-01-10T12:00:00Z");
  const after = (days: number, ms = 0) => new Date(final.getTime() + days * DAY + ms);

  it("shows each candidate's votes for 5 days after the final result, then not", () => {
    const state = { finalResultAt: final, recordsRemoved: false };
    expect(memberSeesCounts(state, final)).toBe(true);
    expect(memberSeesCounts(state, after(5, -1))).toBe(true);
    expect(memberSeesCounts(state, after(5))).toBe(false);
    expect(memberSeesCounts(state, after(6))).toBe(false);
  });

  it("shows them while a re-run is awaited: the window hasn't started (D77)", () => {
    expect(memberSeesCounts({ finalResultAt: null, recordsRemoved: false }, after(30))).toBe(true);
  });

  it("never once the counts are removed (D52)", () => {
    expect(memberSeesCounts({ finalResultAt: final, recordsRemoved: true }, final)).toBe(false);
    expect(memberSeesCounts({ finalResultAt: null, recordsRemoved: true }, final)).toBe(false);
  });
});
