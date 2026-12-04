/**
 * An online ballot's plaintext and its encryption (ADR 0004 §1). The plaintext is a fixed-size
 * record, so the ciphertext's length reveals nothing about the choices:
 *
 * | Bytes | Content |
 * |---|---|
 * | 0 | Format version, 1 |
 * | 1–16 | The election's id (the uuid's 16 bytes) |
 * | 17 | How many positions follow, n (the contested ones, E3) |
 * | 18 … 18 + 32n − 1 | For each position, in the ballot's order: the position's id (16 bytes), then the chosen candidate's id, or 16 zero bytes for an abstention |
 * | to 511 | Zero bytes |
 *
 * It is encrypted with HPKE (hpke.ts) to the election's public key, with the election's id (its
 * lowercase text) as `info`, so a ballot can't be moved to another election, and no `aad`. What
 * goes into the cast box is the encapsulated key (65 bytes) followed by the ciphertext and its
 * tag: 65 + 512 + 16 = 593 bytes for every ballot. The offline tool (#227) reads the same format
 * and inlines this file: any change to it changes the tool's file and its SHA-256, which then
 * needs a new tool tag and new minutes (tools/ballot-keys/README.md).
 */
import { HPKE_ENC_LENGTH, openBase, sealBase } from "./hpke";

export const BALLOT_FORMAT_VERSION = 1;
export const BALLOT_PLAINTEXT_LENGTH = 512;
const HEADER = 18;
const ENTRY = 32;
export const MAX_BALLOT_POSITIONS = Math.floor((BALLOT_PLAINTEXT_LENGTH - HEADER) / ENTRY);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One position's choice: a candidate's id, or null to abstain. */
export interface BallotChoice {
  positionId: string;
  candidateId: string | null;
}

function uuidBytes(id: string): Uint8Array {
  if (!UUID.test(id)) throw new Error("not a lowercase uuid");
  return Uint8Array.from(id.replace(/-/g, "").match(/../g)!, (pair) => parseInt(pair, 16));
}

function uuidText(bytes: Uint8Array): string {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeBallot(electionId: string, choices: readonly BallotChoice[]): Uint8Array {
  if (choices.length === 0 || choices.length > MAX_BALLOT_POSITIONS) {
    throw new Error("a ballot has 1 to 15 positions");
  }
  const out = new Uint8Array(BALLOT_PLAINTEXT_LENGTH);
  out[0] = BALLOT_FORMAT_VERSION;
  out.set(uuidBytes(electionId), 1);
  out[17] = choices.length;
  choices.forEach((choice, i) => {
    const at = HEADER + i * ENTRY;
    out.set(uuidBytes(choice.positionId), at);
    if (choice.candidateId) out.set(uuidBytes(choice.candidateId), at + 16);
  });
  return out;
}

export function decodeBallot(plaintext: Uint8Array): {
  electionId: string;
  choices: BallotChoice[];
} {
  if (plaintext.length !== BALLOT_PLAINTEXT_LENGTH || plaintext[0] !== BALLOT_FORMAT_VERSION) {
    throw new Error("not a ballot of this format");
  }
  const n = plaintext[17]!;
  if (n === 0 || n > MAX_BALLOT_POSITIONS) throw new Error("not a ballot of this format");
  const choices: BallotChoice[] = [];
  for (let i = 0; i < n; i++) {
    const at = HEADER + i * ENTRY;
    const candidate = plaintext.subarray(at + 16, at + 32);
    choices.push({
      positionId: uuidText(plaintext.subarray(at, at + 16)),
      candidateId: candidate.every((b) => b === 0) ? null : uuidText(candidate),
    });
  }
  return { electionId: uuidText(plaintext.subarray(1, 17)), choices };
}

/** Encrypts a ballot to the election's public key: what goes into the cast box. */
export async function encryptBallot(
  publicKey: Uint8Array,
  electionId: string,
  choices: readonly BallotChoice[],
): Promise<Uint8Array> {
  const { enc, ciphertext } = await sealBase(
    publicKey,
    new TextEncoder().encode(electionId),
    new Uint8Array(0),
    encodeBallot(electionId, choices),
  );
  const out = new Uint8Array(enc.length + ciphertext.length);
  out.set(enc, 0);
  out.set(ciphertext, enc.length);
  return out;
}

/**
 * Opens a stored ballot with the election's private key and checks it belongs to `electionId`.
 * For tests and the offline tool (#227); never with a real key on the server (ADR 0004 §3).
 */
export async function decryptBallot(
  recipient: { privateKey: CryptoKey; publicKey: Uint8Array },
  electionId: string,
  stored: Uint8Array,
): Promise<BallotChoice[]> {
  const plaintext = await openBase(
    recipient,
    stored.subarray(0, HPKE_ENC_LENGTH),
    new TextEncoder().encode(electionId),
    new Uint8Array(0),
    stored.subarray(HPKE_ENC_LENGTH),
  );
  const ballot = decodeBallot(plaintext);
  if (ballot.electionId !== electionId) throw new Error("a ballot of another election");
  return ballot.choices;
}
