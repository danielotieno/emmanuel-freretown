/**
 * The export file the committee downloads after an election is shuffled and takes to the offline
 * tool (ADR 0004 §2–§3, #227; the staff portal produces it in #36). One JSON file:
 *
 * - `format`: "ack-ballot-export/1"
 * - `electionId`, `title`: the election
 * - `publicKey`: the election's public key, the 65 bytes in hex, which the tool checks against
 *   the private key before opening anything
 * - `positions`: the ballot's positions in its order, the contested ones (E3), each with its
 *   accepted candidates, so the tally can name them
 * - `onlineParticipation`: how many members voted online (D57), which the tool compares with
 *   the ballots
 * - `ballots`: each shuffled ciphertext in base64, in stored order (`export_ballots`)
 *
 * It names candidates and holds ballots, so it lives only on the keyholders' USB stick and is
 * destroyed with the tally's outputs (ADR 0004 §7). This file is inlined, unminified, in
 * `tools/ballot-keys/index.html`: keep it plain, with no imports. Any change to it changes the
 * tool's file and its SHA-256, which then needs a new tool tag and new minutes
 * (tools/ballot-keys/README.md).
 */

export const BALLOT_EXPORT_FORMAT = "ack-ballot-export/1";

export interface ExportCandidate {
  id: string;
  name: string;
}

export interface ExportPosition {
  id: string;
  title: string;
  candidates: ExportCandidate[];
}

export interface BallotExport {
  electionId: string;
  title: string;
  publicKey: Uint8Array;
  positions: ExportPosition[];
  /** Members who voted online, from the staff portal's participation (D57). */
  onlineParticipation: number;
  ballots: Uint8Array[];
}

const EXPORT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(text: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
}

/** The export as the staff portal writes it. */
export function writeBallotExport(data: BallotExport): string {
  return JSON.stringify(
    {
      format: BALLOT_EXPORT_FORMAT,
      electionId: data.electionId,
      title: data.title,
      publicKey: toHex(data.publicKey),
      positions: data.positions.map((p) => ({
        id: p.id,
        title: p.title,
        candidates: p.candidates.map((c) => ({ id: c.id, name: c.name })),
      })),
      onlineParticipation: data.onlineParticipation,
      ballots: data.ballots.map(toBase64),
    },
    null,
    1,
  );
}

function fail(): never {
  throw new Error("This isn't a ballot export from the staff portal, or it has been changed.");
}

function text(value: unknown, max = 200): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) fail();
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !EXPORT_UUID.test(value)) fail();
  return value;
}

/** Reads an export, checking its shape; throws with a plain message if it isn't one. */
export function readBallotExport(json: string): BallotExport {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json) as Record<string, unknown>;
  } catch {
    fail();
  }
  if (!data || typeof data !== "object" || data.format !== BALLOT_EXPORT_FORMAT) fail();
  const publicKey = fromHexOrFail(data.publicKey);
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) fail();
  if (!Array.isArray(data.positions) || data.positions.length === 0) fail();
  const seen = new Set<string>();
  const positions = data.positions.map((p: Record<string, unknown>) => {
    if (!p || typeof p !== "object" || !Array.isArray(p.candidates)) fail();
    const position: ExportPosition = {
      id: uuid(p.id),
      title: text(p.title),
      candidates: p.candidates.map((c: Record<string, unknown>) => {
        if (!c || typeof c !== "object") fail();
        return { id: uuid(c.id), name: text(c.name) };
      }),
    };
    for (const id of [position.id, ...position.candidates.map((c) => c.id)]) {
      if (seen.has(id)) fail();
      seen.add(id);
    }
    return position;
  });
  const onlineParticipation = data.onlineParticipation;
  if (typeof onlineParticipation !== "number" || !Number.isSafeInteger(onlineParticipation)) fail();
  if (onlineParticipation < 0) fail();
  if (!Array.isArray(data.ballots)) fail();
  const ballots = data.ballots.map((b: unknown) => {
    if (typeof b !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(b) || b.length % 4 !== 0) fail();
    try {
      return fromBase64(b);
    } catch {
      fail();
    }
  });
  return {
    electionId: uuid(data.electionId),
    title: text(data.title),
    publicKey,
    positions,
    onlineParticipation,
    ballots,
  };
}

function fromHexOrFail(value: unknown): Uint8Array {
  if (typeof value !== "string") fail();
  try {
    return fromHex(value);
  } catch {
    fail();
  }
}
