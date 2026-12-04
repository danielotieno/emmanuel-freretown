import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { describe, expect, it } from "vitest";
import { internals, openBase, sealBase } from "./hpke";
import {
  BALLOT_PLAINTEXT_LENGTH,
  decodeBallot,
  decryptBallot,
  encodeBallot,
  encryptBallot,
} from "./online-ballot";

// ADR 0004 §1: HPKE written on WebCrypto, checked against RFC 9180's published vectors for this
// exact suite (Appendix A.3.1, base mode) and cross-checked against @hpke/core, a dev dependency
// only, never shipped.

const hex = (text: string) =>
  Uint8Array.from(text.replace(/\s+/g, "").match(/../g)!, (pair) => parseInt(pair, 16));
const toHex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** A P-256 private key from its scalar and raw public point, as WebCrypto imports it. */
function importPrivate(sk: Uint8Array, pk: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: b64url(sk),
      x: b64url(pk.subarray(1, 33)),
      y: b64url(pk.subarray(33, 65)),
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}

// RFC 9180, Appendix A.3.1.
const A31 = {
  info: hex("4f6465206f6e2061204772656369616e2055726e"),
  pkEm: hex(`04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b32
             5ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4`),
  skEm: hex("4995788ef4b9d6132b249ce59a77281493eb39af373d236a1fe415cb0c2d7beb"),
  pkRm: hex(`04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f70
             6a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0`),
  skRm: hex("f3ce7fdae57e1a310d87f1ebbde6f328be0a99cdbcadf4d6589cf29de4b8ffd2"),
  sharedSecret: "c0d26aeab536609a572b07695d933b589dcf363ff9d93c93adea537aeabb8cb8",
  key: "868c066ef58aae6dc589b6cfdd18f97e",
  baseNonce: "4e0bc5018beba4bf004cca59",
  // Sequence number 0, the only one a single-shot seal uses.
  pt: hex("4265617574792069732074727574682c20747275746820626561757479"),
  aad: hex("436f756e742d30"),
  ct: `5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f
       9076ac232e3ab2523f39513434`.replace(/\s+/g, ""),
};

describe("HPKE against RFC 9180 Appendix A.3.1 (base mode)", () => {
  it("derives the same shared secret, key and nonce", async () => {
    const skE = await importPrivate(A31.skEm, A31.pkEm);
    const dh = await internals.dh(skE, A31.pkRm);
    const shared = await internals.kemSharedSecret(dh, new Uint8Array([...A31.pkEm, ...A31.pkRm]));
    expect(toHex(shared)).toBe(A31.sharedSecret);
    const { key, nonce } = await internals.keySchedule(shared, A31.info);
    expect(toHex(key)).toBe(A31.key);
    expect(toHex(nonce)).toBe(A31.baseNonce);
  });

  it("seals to the published ciphertext with the published ephemeral key", async () => {
    const ephemeral = { privateKey: await importPrivate(A31.skEm, A31.pkEm), publicKey: A31.pkEm };
    const { enc, ciphertext } = await sealBase(A31.pkRm, A31.info, A31.aad, A31.pt, ephemeral);
    expect(toHex(enc)).toBe(toHex(A31.pkEm));
    expect(toHex(ciphertext)).toBe(A31.ct);
  });

  it("opens the published ciphertext with the recipient's key", async () => {
    const recipient = { privateKey: await importPrivate(A31.skRm, A31.pkRm), publicKey: A31.pkRm };
    const opened = await openBase(recipient, A31.pkEm, A31.info, A31.aad, hex(A31.ct));
    expect(toHex(opened)).toBe(toHex(A31.pt));
  });

  it("refuses a ciphertext that was changed, or opened with another info", async () => {
    const recipient = { privateKey: await importPrivate(A31.skRm, A31.pkRm), publicKey: A31.pkRm };
    const tampered = hex(A31.ct);
    tampered[0]! ^= 1;
    await expect(openBase(recipient, A31.pkEm, A31.info, A31.aad, tampered)).rejects.toThrow();
    await expect(
      openBase(recipient, A31.pkEm, new Uint8Array([1]), A31.aad, hex(A31.ct)),
    ).rejects.toThrow();
  });
});

describe("HPKE cross-checked against @hpke/core", () => {
  const suite = new CipherSuite({
    kem: new DhkemP256HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Aes128Gcm(),
  });
  const info = new TextEncoder().encode("0f6f1d4e-0b8a-4c5e-9d3f-2a1b3c4d5e6f");
  const aad = new Uint8Array(0);
  const pt = new TextEncoder().encode("a ballot, more or less");

  it("@hpke/core opens what this code seals", async () => {
    const pair = await suite.kem.generateKeyPair();
    const pkR = new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey));
    const { enc, ciphertext } = await sealBase(pkR, info, aad, pt);
    const opened = await suite.open(
      { recipientKey: pair.privateKey, enc: enc.buffer, info: info.buffer },
      ciphertext.buffer,
      aad.buffer,
    );
    expect(new Uint8Array(opened)).toEqual(pt);
  });

  it("this code opens what @hpke/core seals", async () => {
    const pair = await suite.kem.generateKeyPair();
    const pkR = new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey));
    const sealed = await suite.seal(
      { recipientPublicKey: pair.publicKey, info: info.buffer },
      pt.buffer,
      aad.buffer,
    );
    const opened = await openBase(
      { privateKey: pair.privateKey, publicKey: pkR },
      new Uint8Array(sealed.enc),
      info,
      aad,
      new Uint8Array(sealed.ct),
    );
    expect(opened).toEqual(pt);
  });

  it("uses a fresh ephemeral key each time, so equal plaintexts differ", async () => {
    const pair = await suite.kem.generateKeyPair();
    const pkR = new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey));
    const a = await sealBase(pkR, info, aad, pt);
    const b = await sealBase(pkR, info, aad, pt);
    expect(toHex(a.enc)).not.toBe(toHex(b.enc));
    expect(toHex(a.ciphertext)).not.toBe(toHex(b.ciphertext));
  });
});

describe("online ballots", () => {
  const electionId = "0f6f1d4e-0b8a-4c5e-9d3f-2a1b3c4d5e6f";
  const choices = [
    {
      positionId: "11111111-1111-4111-8111-111111111111",
      candidateId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
    { positionId: "22222222-2222-4222-8222-222222222222", candidateId: null },
  ];

  it("encodes to a fixed length and decodes back", () => {
    const encoded = encodeBallot(electionId, choices);
    expect(encoded.length).toBe(BALLOT_PLAINTEXT_LENGTH);
    expect(decodeBallot(encoded)).toEqual({ electionId, choices });
  });

  it("encrypts every ballot to the same size, whatever the choices", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const one = await encryptBallot(publicKey, electionId, choices.slice(0, 1));
    const two = await encryptBallot(publicKey, electionId, choices);
    expect(one.length).toBe(593);
    expect(two.length).toBe(593);
    const recipient = { privateKey: pair.privateKey, publicKey };
    expect(await decryptBallot(recipient, electionId, two)).toEqual(choices);
    // The election id is HPKE's info: a ballot can't be moved to another election.
    await expect(
      decryptBallot(recipient, "0f6f1d4e-0b8a-4c5e-9d3f-2a1b3c4d5e60", two),
    ).rejects.toThrow();
  });

  it("refuses ids that aren't lowercase uuids, and empty ballots", () => {
    expect(() => encodeBallot("not-a-uuid", choices)).toThrow();
    expect(() => encodeBallot(electionId, [])).toThrow();
  });
});
