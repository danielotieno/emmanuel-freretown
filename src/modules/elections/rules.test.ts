import { describe, expect, it } from "vitest";
import { GLOBAL, type RoleGrant, type StaffRole } from "../access";
import {
  checkTitle,
  contestedPositions,
  detailsEditable,
  ELECTION_STATUSES,
  fingerprintOf,
  formatFingerprint,
  isP256PublicKey,
  mayDo,
  nextStatus,
  POSITION_TEMPLATES,
  readFingerprint,
  readPublicKey,
  type ElectionWork,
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
    ELECTION_COMMITTEE_MEMBER: { administer: true, keysAndBallots: true, electionDay: true },
    // ADR 0004 §5: the technical lead administers but never handles keys or ballots, and is
    // no election officer (D72).
    SUPER_ADMIN: { administer: true, keysAndBallots: false, electionDay: false },
    MEMBERSHIP_ADMIN: { administer: false, keysAndBallots: false, electionDay: false },
    REGISTRATION_OFFICER: { administer: false, keysAndBallots: false, electionDay: false },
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
