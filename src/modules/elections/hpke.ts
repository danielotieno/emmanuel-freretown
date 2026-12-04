/**
 * HPKE (RFC 9180), base mode, for one suite only: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and
 * AES-128-GCM (ADR 0004 §1). Written directly on WebCrypto, which workerd, Node and every
 * browser provide, so it needs no dependency and no WebAssembly. The offline tool (#227) inlines
 * this same code, unminified, so keep it short and plain. Any change here changes the tool's file
 * and its SHA-256, which then needs a new tool tag and new minutes (tools/ballot-keys/README.md).
 *
 * Tested against RFC 9180's Appendix A.3.1 vectors and cross-checked against `@hpke/core`, a
 * dev dependency only (hpke.test.ts).
 */

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();

// RFC 9180 §7: the identifiers of this suite.
const KEM_ID = 0x0010; // DHKEM(P-256, HKDF-SHA256)
const KDF_ID = 0x0001; // HKDF-SHA256
const AEAD_ID = 0x0001; // AES-128-GCM
const MODE_BASE = 0x00;

/** Sizes in bytes: an encapsulated key (an uncompressed P-256 point), AES key, nonce, tag. */
export const HPKE_ENC_LENGTH = 65;
const N_SECRET = 32;
const N_K = 16;
const N_N = 12;
const N_H = 32;
export const HPKE_TAG_LENGTH = 16;

type Bytes = Uint8Array<ArrayBuffer>;

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** I2OSP(n, length): n as a big-endian integer of `length` bytes. */
function i2osp(n: number, length: number): Bytes {
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0 && n > 0; i--) {
    out[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return out;
}

const KEM_SUITE = concat(encoder.encode("KEM"), i2osp(KEM_ID, 2));
const HPKE_SUITE = concat(
  encoder.encode("HPKE"),
  i2osp(KEM_ID, 2),
  i2osp(KDF_ID, 2),
  i2osp(AEAD_ID, 2),
);
const VERSION_LABEL = encoder.encode("HPKE-v1");

async function hmac(key: Uint8Array, message: Uint8Array): Promise<Bytes> {
  // An empty salt means HashLen zero bytes (RFC 5869 §2.2); HMAC pads keys with zeros, so the
  // two are the same key, and some WebCrypto implementations refuse a zero-length one.
  const raw = key.length === 0 ? new Uint8Array(N_H) : key;
  const k = await subtle.importKey("raw", raw as Bytes, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await subtle.sign("HMAC", k, message as Bytes));
}

/** HKDF-Expand (RFC 5869 §2.3) with SHA-256. */
async function expand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Bytes> {
  const out = new Uint8Array(length);
  let block: Uint8Array = new Uint8Array(0);
  for (let i = 1, at = 0; at < length; i++) {
    block = await hmac(prk, concat(block, info, new Uint8Array([i])));
    out.set(block.subarray(0, Math.min(block.length, length - at)), at);
    at += block.length;
  }
  return out;
}

/** RFC 9180 §4: LabeledExtract and LabeledExpand, for the KEM's suite or HPKE's. */
function labeledExtract(suite: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array) {
  return hmac(salt, concat(VERSION_LABEL, suite, encoder.encode(label), ikm));
}

function labeledExpand(
  suite: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
) {
  const labeledInfo = concat(i2osp(length, 2), VERSION_LABEL, suite, encoder.encode(label), info);
  return expand(prk, labeledInfo, length);
}

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;

/** DH(sk, pk): the x-coordinate of the shared point, 32 bytes. */
async function dh(privateKey: CryptoKey, publicKeyRaw: Uint8Array): Promise<Bytes> {
  const publicKey = await subtle.importKey("raw", publicKeyRaw as Bytes, P256, false, []);
  return new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256),
  );
}

/** RFC 9180 §4.1: ExtractAndExpand(dh, kem_context). */
async function kemSharedSecret(dhValue: Uint8Array, kemContext: Uint8Array): Promise<Bytes> {
  const prk = await labeledExtract(KEM_SUITE, new Uint8Array(0), "eae_prk", dhValue);
  return labeledExpand(KEM_SUITE, prk, "shared_secret", kemContext, N_SECRET);
}

/** RFC 9180 §5.1, base mode: the AEAD key and nonce for a shared secret and `info`. */
async function keySchedule(sharedSecret: Uint8Array, info: Uint8Array) {
  const empty = new Uint8Array(0);
  const pskIdHash = await labeledExtract(HPKE_SUITE, empty, "psk_id_hash", empty);
  const infoHash = await labeledExtract(HPKE_SUITE, empty, "info_hash", info);
  const context = concat(new Uint8Array([MODE_BASE]), pskIdHash, infoHash);
  const secret = await labeledExtract(HPKE_SUITE, sharedSecret, "secret", empty);
  const key = await labeledExpand(HPKE_SUITE, secret, "key", context, N_K);
  // Sequence number 0: single-shot, so the nonce is the base nonce itself.
  const nonce = await labeledExpand(HPKE_SUITE, secret, "base_nonce", context, N_N);
  return { key, nonce };
}

async function aesKey(raw: Uint8Array, usage: "encrypt" | "decrypt") {
  return subtle.importKey("raw", raw as Bytes, { name: "AES-GCM" }, false, [usage]);
}

/** An ephemeral key pair, for tests only: RFC 9180's vectors fix it. */
export interface EphemeralKey {
  privateKey: CryptoKey;
  publicKey: Uint8Array;
}

/**
 * SealBase (RFC 9180 §6.1): encrypts `plaintext` to the recipient's public key, a raw
 * uncompressed P-256 point. Returns the encapsulated key (65 bytes) and the ciphertext with its
 * tag. Every call uses a fresh random ephemeral key, so equal plaintexts never give equal
 * ciphertexts (ADR 0004 §1); `ephemeral` exists only for the RFC's test vectors.
 */
export async function sealBase(
  recipientPublicKey: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
  ephemeral?: EphemeralKey,
): Promise<{ enc: Bytes; ciphertext: Bytes }> {
  if (recipientPublicKey.length !== HPKE_ENC_LENGTH || recipientPublicKey[0] !== 0x04) {
    throw new Error("not an uncompressed P-256 public key");
  }
  let skE: CryptoKey;
  let enc: Bytes;
  if (ephemeral) {
    skE = ephemeral.privateKey;
    enc = concat(ephemeral.publicKey);
  } else {
    const pair = await subtle.generateKey(P256, false, ["deriveBits"]);
    skE = pair.privateKey;
    enc = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  }
  const sharedSecret = await kemSharedSecret(
    await dh(skE, recipientPublicKey),
    concat(enc, recipientPublicKey),
  );
  const { key, nonce } = await keySchedule(sharedSecret, info);
  const sealed = await subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad as Bytes },
    await aesKey(key, "encrypt"),
    plaintext as Bytes,
  );
  return { enc, ciphertext: new Uint8Array(sealed) };
}

/**
 * OpenBase (RFC 9180 §6.1): the reverse of `sealBase`, with the recipient's private key and its
 * raw public key. Throws if the ciphertext doesn't open. Never run on the server with a real
 * key: the private key stays with the keyholders (ADR 0004 §3); this is for the offline tool
 * and for tests.
 */
export async function openBase(
  recipient: { privateKey: CryptoKey; publicKey: Uint8Array },
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Bytes> {
  const sharedSecret = await kemSharedSecret(
    await dh(recipient.privateKey, enc),
    concat(enc, recipient.publicKey),
  );
  const { key, nonce } = await keySchedule(sharedSecret, info);
  const opened = await subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad as Bytes },
    await aesKey(key, "decrypt"),
    ciphertext as Bytes,
  );
  return new Uint8Array(opened);
}

/** For tests: the KEM's shared secret and the key schedule, to compare with the RFC. */
export const internals = { kemSharedSecret, keySchedule, dh };
