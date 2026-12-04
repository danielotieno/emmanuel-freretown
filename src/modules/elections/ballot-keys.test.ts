import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readBallotExport, writeBallotExport, type BallotExport } from "./ballot-export";
import {
  KEY_FILE_ITERATIONS,
  KeyFileError,
  keyFingerprint,
  makeKeyFile,
  makePassphrase,
  normalizePassphrase,
  openKeyFile,
  redFlags,
  tallyBallots,
} from "./ballot-keys";
import { encryptBallot } from "./online-ballot";
import { fingerprintOf, formatFingerprint } from "./rules";

// ADR 0004 §3, #227: the offline tool's key file, passphrase and tally. Synthetic ids only.

const WORDS = readFileSync("tools/ballot-keys/eff_large_wordlist.txt", "utf8")
  .trim()
  .split("\n")
  .map((line) => line.split("\t")[1]!);
const FAST = 100_000; // the tests' iterations; the tool always uses KEY_FILE_ITERATIONS

const ELECTION = "0f6f1d4e-0b8a-4c5e-9d3f-2a1b3c4d5e6f";
const CHAIR = "11111111-1111-4111-8111-111111111111";
const TREASURER = "22222222-2222-4222-8222-222222222222";
const AMANI = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BAHATI = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CHIKU = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DALO = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const POSITIONS = [
  {
    id: CHAIR,
    title: "Chairperson",
    candidates: [
      { id: AMANI, name: "Amani Test" },
      { id: BAHATI, name: "Bahati Test" },
    ],
  },
  {
    id: TREASURER,
    title: "Treasurer",
    candidates: [
      { id: CHIKU, name: "Chiku Test" },
      { id: DALO, name: "Dalo Test" },
    ],
  },
];

describe("the passphrase (ADR 0004 §3)", () => {
  it("is six words from the EFF long wordlist", () => {
    expect(WORDS).toHaveLength(7776);
    const phrase = makePassphrase(WORDS).split(" ");
    expect(phrase).toHaveLength(6);
    for (const word of phrase) expect(WORDS).toContain(word);
  });

  it("draws every word with equal chance, discarding the uneven top of the range", () => {
    const limit = Math.floor(0x1_0000_0000 / 7776) * 7776;
    const draws = [limit, limit + 5, 0, 1, 7775, 7776, 2, 3];
    let i = 0;
    const random = (a: Uint32Array) => ((a[0] = draws[i++]!), a);
    // The two draws at or above the limit are thrown away.
    expect(makePassphrase(WORDS, random)).toBe(
      [WORDS[0], WORDS[1], WORDS[7775], WORDS[0], WORDS[2], WORDS[3]].join(" "),
    );
  });

  it("is read whatever the case, spacing or line breaks", () => {
    expect(normalizePassphrase("  Abacus\n ZOOM\tdrop-down  ")).toBe("abacus zoom drop-down");
  });
});

describe("the key file (ADR 0004 §3)", () => {
  it("opens with its passphrase, typed any way, to the key it shows", async () => {
    const phrase = makePassphrase(WORDS);
    const made = await makeKeyFile(phrase, FAST);
    expect(made.file.kdf).toMatchObject({ name: "PBKDF2", hash: "SHA-256", iterations: FAST });
    const opened = await openKeyFile(JSON.stringify(made.file), phrase.toUpperCase());
    expect(opened.publicKey).toEqual(made.publicKey);
  });

  it("uses 600,000 iterations unless told otherwise", async () => {
    expect(KEY_FILE_ITERATIONS).toBe(600_000);
    const made = await makeKeyFile(makePassphrase(WORDS));
    expect(made.file.kdf.iterations).toBe(600_000);
  });

  it("shows the fingerprint the staff portal shows", async () => {
    const made = await makeKeyFile(makePassphrase(WORDS), FAST);
    const portal = formatFingerprint(await fingerprintOf(made.publicKey));
    expect(made.fingerprint).toBe(portal);
    expect(await keyFingerprint(made.publicKey)).toBe(portal);
  });

  it("refuses a wrong passphrase, a changed file and something else", async () => {
    const phrase = makePassphrase(WORDS);
    const { file } = await makeKeyFile(phrase, FAST);
    const json = JSON.stringify(file);
    await expect(openKeyFile(json, `${phrase} extra`)).rejects.toMatchObject({
      reason: "passphrase",
    });
    // Its public key is bound to the encrypted private key: swapping it breaks the file.
    const other = await makeKeyFile(phrase, FAST);
    const swapped = JSON.stringify({ ...file, publicKey: other.file.publicKey });
    await expect(openKeyFile(swapped, phrase)).rejects.toBeInstanceOf(KeyFileError);
    await expect(openKeyFile("{}", phrase)).rejects.toMatchObject({ reason: "not_a_key_file" });
    await expect(openKeyFile("not json", phrase)).rejects.toMatchObject({
      reason: "not_a_key_file",
    });
    // Iterations it would never make: too few to protect it, or enough to hang the laptop.
    for (const iterations of [99_999, 10_000_001, 1.5]) {
      const odd = JSON.stringify({ ...file, kdf: { ...file.kdf, iterations } });
      await expect(openKeyFile(odd, phrase)).rejects.toMatchObject({ reason: "not_a_key_file" });
    }
  });

  it("opens when typed back from paper, however its long lines wrapped", async () => {
    const phrase = makePassphrase(WORDS);
    const made = await makeKeyFile(phrase, FAST);
    // Hex only: no look-alike letters to misread.
    for (const value of [made.file.kdf.salt, made.file.cipher.iv, made.file.privateKey]) {
      expect(value).toMatch(/^[0-9a-f]+$/);
    }
    // The printed copy, with its long values broken across lines and indented, as typed.
    const typed = JSON.stringify(made.file, null, 1).replace(/[0-9a-f]{40}/g, "$&\n   ");
    expect(typed).not.toBe(JSON.stringify(made.file, null, 1));
    const opened = await openKeyFile(typed, phrase);
    expect(opened.publicKey).toEqual(made.publicKey);
  });
});

describe("the tally (ADR 0004 §3)", () => {
  async function election(choices: [string | null, string | null][]) {
    const phrase = makePassphrase(WORDS);
    const { file, publicKey } = await makeKeyFile(phrase, FAST);
    const recipient = await openKeyFile(JSON.stringify(file), phrase);
    const ballots = await Promise.all(
      choices.map(([chair, treasurer]) =>
        encryptBallot(publicKey, ELECTION, [
          { positionId: CHAIR, candidateId: chair },
          { positionId: TREASURER, candidateId: treasurer },
        ]),
      ),
    );
    const data: BallotExport = {
      electionId: ELECTION,
      title: "Pilot test election",
      publicKey,
      positions: POSITIONS,
      onlineParticipation: ballots.length,
      ballots,
    };
    // Through the file format, as the tool reads it.
    return { recipient, data: readBallotExport(writeBallotExport(data)), publicKey };
  }

  it("counts each candidate, abstentions and totals per position", async () => {
    const { recipient, data } = await election([
      [AMANI, CHIKU],
      [AMANI, null],
      [BAHATI, DALO],
      [null, CHIKU],
    ]);
    const tally = await tallyBallots(recipient, data);
    expect(tally).toMatchObject({ ballots: 4, counted: 4, duplicates: 0, failedToOpen: 0 });
    expect(tally.positions).toEqual([
      {
        id: CHAIR,
        title: "Chairperson",
        candidates: [
          { id: AMANI, name: "Amani Test", votes: 2 },
          { id: BAHATI, name: "Bahati Test", votes: 1 },
        ],
        abstentions: 1,
        total: 4,
      },
      {
        id: TREASURER,
        title: "Treasurer",
        candidates: [
          { id: CHIKU, name: "Chiku Test", votes: 2 },
          { id: DALO, name: "Dalo Test", votes: 1 },
        ],
        abstentions: 1,
        total: 4,
      },
    ]);
    expect(redFlags(tally)).toEqual([]);
  });

  it("refuses an export made for another key before opening anything", async () => {
    const { data } = await election([[AMANI, CHIKU]]);
    const phrase = makePassphrase(WORDS);
    const other = await makeKeyFile(phrase, FAST);
    const recipient = await openKeyFile(JSON.stringify(other.file), phrase);
    await expect(tallyBallots(recipient, data)).rejects.toThrow(/another key/);
  });

  it("flags copies, ballots that don't open and ballots that don't fit", async () => {
    const { recipient, data, publicKey } = await election([
      [AMANI, CHIKU],
      [BAHATI, DALO],
    ]);
    const damaged = new Uint8Array(data.ballots[1]!);
    damaged[100]! ^= 1;
    const otherElection = await encryptBallot(publicKey, "0f6f1d4e-0b8a-4c5e-9d3f-2a1b3c4d5e60", [
      { positionId: CHAIR, candidateId: AMANI },
      { positionId: TREASURER, candidateId: CHIKU },
    ]);
    const wrongCandidate = await encryptBallot(publicKey, ELECTION, [
      { positionId: CHAIR, candidateId: CHIKU },
      { positionId: TREASURER, candidateId: DALO },
    ]);
    const missingPosition = await encryptBallot(publicKey, ELECTION, [
      { positionId: CHAIR, candidateId: AMANI },
    ]);
    const tally = await tallyBallots(recipient, {
      ...data,
      onlineParticipation: 7,
      ballots: [
        ...data.ballots,
        data.ballots[0]!,
        damaged,
        otherElection,
        wrongCandidate,
        missingPosition,
      ],
    });
    // The copy is counted, and flagged: the committee decides with the technical lead.
    expect(tally).toMatchObject({
      ballots: 7,
      counted: 3,
      duplicates: 1,
      failedToOpen: 2,
      notValid: 2,
    });
    expect(tally.positions[0]!.candidates.map((c) => c.votes)).toEqual([2, 1]);
    expect(redFlags(tally)).toHaveLength(3);
  });

  it("flags ballots that aren't online participation (D57)", async () => {
    const { recipient, data } = await election([
      [AMANI, CHIKU],
      [BAHATI, DALO],
    ]);
    const tally = await tallyBallots(recipient, { ...data, onlineParticipation: 3 });
    expect(tally).toMatchObject({ ballots: 2, onlineParticipation: 3, counted: 2 });
    expect(redFlags(tally)).toEqual(["2 ballot(s) in the export, but 3 member(s) voted online"]);
  });
});

describe("the export file (ADR 0004 §2, #36 writes it)", () => {
  it("round-trips, and refuses anything else", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const data: BallotExport = {
      electionId: ELECTION,
      title: "Pilot test election",
      publicKey,
      positions: POSITIONS,
      onlineParticipation: 2,
      ballots: [new Uint8Array([1, 2, 3]), new Uint8Array(593)],
    };
    expect(readBallotExport(writeBallotExport(data))).toEqual(data);
    const json = JSON.parse(writeBallotExport(data));
    for (const broken of [
      { ...json, format: "something/1" },
      { ...json, electionId: ELECTION.toUpperCase() },
      { ...json, publicKey: "04" },
      { ...json, positions: [] },
      { ...json, positions: [POSITIONS[0], POSITIONS[0]] },
      { ...json, ballots: ["not base64!"] },
      { ...json, ballots: ["A"] },
      { ...json, onlineParticipation: undefined },
      { ...json, onlineParticipation: -1 },
      { ...json, onlineParticipation: 1.5 },
      { ...json, onlineParticipation: "2" },
    ]) {
      expect(() => readBallotExport(JSON.stringify(broken))).toThrow(/ballot export/);
    }
    expect(() => readBallotExport("not json")).toThrow(/ballot export/);
  });
});
