/**
 * The offline tool's work (ADR 0004 §3, #227): making an election's key pair, keeping the private
 * key in a passphrase-encrypted file, and counting the shuffled ballots with it. WebCrypto only,
 * no database: this runs on a committee member's laptop with the network off, never on the
 * server. Inlined, unminified, with hpke.ts, online-ballot.ts and ballot-export.ts, in
 * `tools/ballot-keys/index.html`. Any change to it changes the tool's file and its SHA-256, which
 * then needs a new tool tag and new minutes (tools/ballot-keys/README.md).
 */
import { fromBase64, fromHex, toBase64, toHex, type BallotExport } from "./ballot-export";
import { decryptBallot } from "./online-ballot";

export const KEY_FILE_FORMAT = "ack-ballot-key/1";
/** PBKDF2-SHA256 iterations for the key file (ADR 0004 §3). */
export const KEY_FILE_ITERATIONS = 600_000;
/** The iterations a key file may name: a file outside them isn't one this tool made. */
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 10_000_000;
/** Words in a passphrase: six from the EFF long wordlist, about 77 bits. */
export const PASSPHRASE_WORDS = 6;
export const WORDLIST_SIZE = 7776;

const crypt = globalThis.crypto;
const P256_ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const utf8 = new TextEncoder();

type Bytes = Uint8Array<ArrayBuffer>;

/**
 * A passphrase the tool makes: six words drawn uniformly from the 7,776-word list, joined by
 * spaces. Never one a person chose: that could be guessed offline by whoever holds the file.
 */
export function makePassphrase(
  words: readonly string[],
  random: (array: Uint32Array) => Uint32Array = (a) => crypt.getRandomValues(a),
): string {
  if (words.length !== WORDLIST_SIZE) throw new Error("the wordlist must have 7,776 words");
  // Rejection sampling, so every word is equally likely.
  const limit = Math.floor(0x1_0000_0000 / WORDLIST_SIZE) * WORDLIST_SIZE;
  const chosen: string[] = [];
  const draw = new Uint32Array(1);
  while (chosen.length < PASSPHRASE_WORDS) {
    const n = random(draw)[0]!;
    if (n < limit) chosen.push(words[n % WORDLIST_SIZE]!);
  }
  return chosen.join(" ");
}

/** A passphrase as typed: case, extra spaces and line breaks don't matter. */
export function normalizePassphrase(input: string): string {
  return input.normalize("NFC").trim().toLowerCase().split(/\s+/).join(" ");
}

/** The fingerprint the staff portal shows: SHA-256 of the 65-byte key, first 16 bytes, in 4s. */
export async function keyFingerprint(publicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypt.subtle.digest("SHA-256", publicKey as Bytes));
  return toHex(digest.slice(0, 16)).replace(/(.{4})(?!$)/g, "$1 ");
}

/**
 * The saved key file: the private key, encrypted with the passphrase. Every byte value is in
 * lowercase hex, which has no look-alike letters on paper, and whitespace is ignored when it is
 * read, so the printed copy can be typed back however its lines wrapped.
 */
export interface KeyFile {
  format: string;
  publicKey: string;
  fingerprint: string;
  kdf: { name: "PBKDF2"; hash: "SHA-256"; iterations: number; salt: string };
  cipher: { name: "AES-GCM"; iv: string };
  privateKey: string;
}

async function passphraseKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: "encrypt" | "decrypt",
) {
  const base = await crypt.subtle.importKey(
    "raw",
    utf8.encode(normalizePassphrase(passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypt.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as Bytes, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Makes an election's key pair and its key file. The file is opened again before it is
 * returned, so a key file that can't be opened with its passphrase is never handed out.
 */
export async function makeKeyFile(
  passphrase: string,
  iterations = KEY_FILE_ITERATIONS,
): Promise<{ file: KeyFile; publicKey: Uint8Array; fingerprint: string }> {
  const pair = await crypt.subtle.generateKey(P256_ECDH, true, ["deriveBits"]);
  const publicKey = new Uint8Array(await crypt.subtle.exportKey("raw", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypt.subtle.exportKey("pkcs8", pair.privateKey));
  const salt = crypt.getRandomValues(new Uint8Array(16));
  const iv = crypt.getRandomValues(new Uint8Array(12));
  const sealed = await crypt.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: publicKey },
    await passphraseKey(passphrase, salt, iterations, "encrypt"),
    pkcs8,
  );
  pkcs8.fill(0);
  const fingerprint = await keyFingerprint(publicKey);
  const file: KeyFile = {
    format: KEY_FILE_FORMAT,
    publicKey: toHex(publicKey),
    fingerprint,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: toHex(salt) },
    cipher: { name: "AES-GCM", iv: toHex(iv) },
    privateKey: toHex(new Uint8Array(sealed)),
  };
  await openKeyFile(JSON.stringify(file), passphrase);
  return { file, publicKey, fingerprint };
}

export class KeyFileError extends Error {
  constructor(readonly reason: "not_a_key_file" | "passphrase" | "damaged") {
    super(
      {
        not_a_key_file: "This isn't a key file made by this tool.",
        passphrase: "The passphrase doesn't open this key file. Check each word and try again.",
        damaged: "The key file opened, but its private key doesn't match its public key.",
      }[reason],
    );
  }
}

/** Opens a key file with its passphrase: the private key, and the public key it belongs to. */
export async function openKeyFile(
  json: string,
  passphrase: string,
): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  let file: KeyFile;
  let publicKey: Uint8Array;
  let salt: Uint8Array;
  let iv: Uint8Array;
  let sealed: Uint8Array;
  try {
    // No field read here holds whitespace: a line break typed from the paper copy doesn't matter.
    file = JSON.parse(json.replace(/\s+/g, "")) as KeyFile;
    if (file.format !== KEY_FILE_FORMAT || file.kdf.name !== "PBKDF2") throw new Error();
    const iterations = file.kdf.iterations;
    if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS)
      throw new Error();
    publicKey = fromHex(file.publicKey);
    salt = fromHex(file.kdf.salt);
    iv = fromHex(file.cipher.iv);
    sealed = fromHex(file.privateKey);
    if (publicKey.length !== 65 || salt.length !== 16 || iv.length !== 12) throw new Error();
  } catch {
    throw new KeyFileError("not_a_key_file");
  }
  let pkcs8: Uint8Array;
  try {
    pkcs8 = new Uint8Array(
      await crypt.subtle.decrypt(
        { name: "AES-GCM", iv: iv as Bytes, additionalData: publicKey as Bytes },
        await passphraseKey(passphrase, salt, file.kdf.iterations, "decrypt"),
        sealed as Bytes,
      ),
    );
  } catch {
    throw new KeyFileError("passphrase");
  }
  try {
    const privateKey = await crypt.subtle.importKey("pkcs8", pkcs8 as Bytes, P256_ECDH, true, [
      "deriveBits",
    ]);
    const jwk = await crypt.subtle.exportKey("jwk", privateKey);
    const point = toHex(publicKey);
    const fromJwk = (part: string | undefined) => toHex(fromBase64Url(part ?? ""));
    if (point !== `04${fromJwk(jwk.x)}${fromJwk(jwk.y)}`) throw new Error();
    return { privateKey, publicKey };
  } catch {
    throw new KeyFileError("damaged");
  } finally {
    pkcs8.fill(0);
  }
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  return fromBase64(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

export interface PositionTally {
  id: string;
  title: string;
  candidates: { id: string; name: string; votes: number }[];
  abstentions: number;
  /** Ballots counted for this position: the candidates' votes plus abstentions. */
  total: number;
}

export interface Tally {
  electionId: string;
  title: string;
  /** Ballots in the export. */
  ballots: number;
  /** Members who voted online, from the export: it must equal `ballots` (D57). */
  onlineParticipation: number;
  /** Ballots that opened, belong to this election and answer exactly its positions. */
  counted: number;
  /** Ballots identical to an earlier one in the export: a copy, a red flag (ADR 0004 §3). */
  duplicates: number;
  /** Ballots that didn't open with this key, or belong to another election. */
  failedToOpen: number;
  /** Ballots that opened but don't answer exactly the export's positions and candidates. */
  notValid: number;
  positions: PositionTally[];
}

/**
 * Counts an export's ballots with the election's private key (ADR 0004 §3): checks the export is
 * for this key first, flags identical ciphertexts, opens each ballot, checks it is this
 * election's and answers exactly its positions, and counts each candidate and abstentions.
 */
export async function tallyBallots(
  recipient: { privateKey: CryptoKey; publicKey: Uint8Array },
  data: BallotExport,
): Promise<Tally> {
  if (toHex(recipient.publicKey) !== toHex(data.publicKey)) {
    throw new Error(
      "This export was made for another key: its public key isn't this key file's. Check that both are for the same election.",
    );
  }
  const positions: PositionTally[] = data.positions.map((p) => ({
    id: p.id,
    title: p.title,
    candidates: p.candidates.map((c) => ({ id: c.id, name: c.name, votes: 0 })),
    abstentions: 0,
    total: 0,
  }));
  const seen = new Set<string>();
  const tally: Tally = {
    electionId: data.electionId,
    title: data.title,
    ballots: data.ballots.length,
    onlineParticipation: data.onlineParticipation,
    counted: 0,
    duplicates: 0,
    failedToOpen: 0,
    notValid: 0,
    positions,
  };
  for (const ballot of data.ballots) {
    const copy = toBase64(ballot);
    if (seen.has(copy)) tally.duplicates++;
    seen.add(copy);
    let choices;
    try {
      choices = await decryptBallot(recipient, data.electionId, ballot);
    } catch {
      tally.failedToOpen++;
      continue;
    }
    // Exactly the export's positions, each once, each with one of its candidates or abstain.
    const picks = new Map(choices.map((c) => [c.positionId, c.candidateId]));
    const valid =
      picks.size === choices.length &&
      choices.length === positions.length &&
      positions.every(
        (p) =>
          picks.has(p.id) &&
          (picks.get(p.id) === null || p.candidates.some((c) => c.id === picks.get(p.id))),
      );
    if (!valid) {
      tally.notValid++;
      continue;
    }
    tally.counted++;
    for (const p of positions) {
      const pick = picks.get(p.id);
      if (pick === null) p.abstentions++;
      else p.candidates.find((c) => c.id === pick)!.votes++;
      p.total++;
    }
  }
  return tally;
}

/** The red flags the committee must look at before declaring an online result (ADR 0004 §3). */
export function redFlags(tally: Tally): string[] {
  const flags: string[] = [];
  if (tally.ballots !== tally.onlineParticipation) {
    flags.push(
      `${tally.ballots} ballot(s) in the export, but ${tally.onlineParticipation} member(s) voted online`,
    );
  }
  if (tally.duplicates > 0) flags.push(`${tally.duplicates} ballot(s) identical to another`);
  if (tally.failedToOpen > 0) flags.push(`${tally.failedToOpen} ballot(s) failed to open`);
  if (tally.notValid > 0)
    flags.push(`${tally.notValid} ballot(s) don't match this election's ballot`);
  return flags;
}
