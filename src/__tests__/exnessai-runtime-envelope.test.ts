import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalDigest, canonicalize } from "../exnessai-runtime/canonical.js";
import {
  envelopeSigningBytes,
  envelopeSigningPayload,
  handshakeTranscriptHash,
  parseCommandEnvelope,
  signEnvelope,
  validateEnvelopeTiming,
  verifyEnvelope,
  type UnsignedEnvelope,
} from "../exnessai-runtime/envelope.js";
import { COMMAND_PURPOSE, HANDSHAKE_PURPOSE, PROTOCOL_VERSION } from "../exnessai-runtime/protocol.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const { privateKey: otherPrivateKey, publicKey: otherPublicKey } = generateKeyPairSync("ed25519");

const WITHIN_LIFETIME = 10_000;
const NOW = 1_000_000;

function unsigned(overrides: Partial<UnsignedEnvelope> = {}): UnsignedEnvelope {
  return {
    v: PROTOCOL_VERSION,
    purpose: COMMAND_PURPOSE,
    msgId: "msg-1",
    sessionId: "b".repeat(64),
    serviceId: "worker-a",
    coordinatorInstanceId: "coordinator-1",
    coordinatorEpoch: 1,
    leaseId: "lease-1",
    leaseGeneration: 1,
    commandSeq: 1,
    operation: "health",
    issuedAtUtc: NOW,
    expiresAtUtc: NOW + WITHIN_LIFETIME,
    idempotencyKey: "idem-1",
    payload: { ping: 1 },
    ...overrides,
  };
}

const TIMING = {
  nowUtc: NOW + 1_000,
  clockSkewAllowanceMs: 5_000,
  maxEnvelopeLifetimeMs: 30_000,
};

describe("signed command envelopes", () => {
  it("round-trips signature and payload digest", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(signed.payloadDigest).toBe(canonicalDigest(signed.payload));
    expect(() => verifyEnvelope(signed, publicKey)).not.toThrow();
    expect(parseCommandEnvelope(signed).msgId).toBe("msg-1");
  });

  it("derives the digest instead of trusting the caller", () => {
    const signed = signEnvelope(unsigned({ payload: { ping: 9 } }), privateKey);
    expect(signed.payloadDigest).toBe(canonicalDigest({ ping: 9 }));
  });

  it("rejects a tampered payload", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    const tampered = { ...signed, payload: { ping: 2 } };
    expect(() => verifyEnvelope(tampered, publicKey)).toThrowError(/BAD_SIGNATURE/);
  });

  it("rejects a tampered signed field", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(() => verifyEnvelope({ ...signed, commandSeq: 2 }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );
    expect(() => verifyEnvelope({ ...signed, payloadDigest: "f".repeat(64) }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );
  });

  it("rejects a signature from a different key", () => {
    const signed = signEnvelope(unsigned(), otherPrivateKey);
    expect(() => verifyEnvelope(signed, publicKey)).toThrowError(/BAD_SIGNATURE/);
    expect(() => verifyEnvelope(signed, otherPublicKey)).not.toThrow();
  });

  it("rejects malformed signatures without accepting an empty one", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(() => verifyEnvelope({ ...signed, signature: "" }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );
    expect(() => verifyEnvelope({ ...signed, signature: "AAAA" }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );
  });

  it("checks the payload digest after authentication", () => {
    // A signer with the private key can sign an inconsistent body; the digest
    // check exists so such an envelope still cannot be interpreted.
    const body = {
      ...unsigned(),
      payloadDigest: canonicalDigest({ ping: 99 }),
    };
    const signature = sign(
      null,
      envelopeSigningBytes(body),
      privateKey,
    ).toString("base64url");
    const envelope = parseCommandEnvelope({ ...body, signature });
    expect(() => verifyEnvelope(envelope, publicKey)).toThrowError(/PAYLOAD_MISMATCH/);
  });

  it("requires an ed25519 key of the right kind", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(() => verifyEnvelope(signed, privateKey)).toThrowError(/IDENTITY_INVALID/);
    expect(() => signEnvelope(unsigned(), publicKey)).toThrowError(/IDENTITY_INVALID/);
  });

  it("parses strictly, rejecting unknown fields and wrong versions", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(() => parseCommandEnvelope({ ...signed, extra: true })).toThrowError(
      /ENVELOPE_SHAPE_INVALID/,
    );
    expect(() => parseCommandEnvelope({ ...signed, v: 2 })).toThrowError(/UNSUPPORTED_VERSION/);
    expect(() => parseCommandEnvelope({ ...signed, purpose: "other" })).toThrowError(
      /ENVELOPE_SHAPE_INVALID/,
    );
    expect(() => parseCommandEnvelope({ ...signed, sessionId: "short" })).toThrowError(
      /ENVELOPE_SHAPE_INVALID/,
    );
  });

  it("rejects an expired envelope", () => {
    const signed = signEnvelope(unsigned({ expiresAtUtc: NOW + 500 }), privateKey);
    expect(() => validateEnvelopeTiming(signed, TIMING)).toThrowError(/EXPIRED/);
  });

  it("accepts an envelope at its exact expiry instant", () => {
    const signed = signEnvelope(unsigned({ expiresAtUtc: TIMING.nowUtc }), privateKey);
    expect(() => validateEnvelopeTiming(signed, TIMING)).not.toThrow();
  });

  it("rejects a future-dated envelope beyond the skew allowance", () => {
    const issuedAtUtc = TIMING.nowUtc + TIMING.clockSkewAllowanceMs + 1;
    const signed = signEnvelope(
      unsigned({ issuedAtUtc, expiresAtUtc: issuedAtUtc + WITHIN_LIFETIME }),
      privateKey,
    );
    expect(() => validateEnvelopeTiming(signed, TIMING)).toThrowError(/FUTURE_DATED/);
  });

  it("rejects a lifetime above the approved maximum", () => {
    const signed = signEnvelope(
      unsigned({ expiresAtUtc: NOW + TIMING.maxEnvelopeLifetimeMs + 1 }),
      privateKey,
    );
    expect(() => validateEnvelopeTiming(signed, TIMING)).toThrowError(/LIFETIME_EXCEEDED/);
  });

  it("rejects a non-positive lifetime", () => {
    const signed = signEnvelope(unsigned({ expiresAtUtc: NOW }), privateKey);
    expect(() => validateEnvelopeTiming(signed, TIMING)).toThrowError(/LIFETIME_EXCEEDED/);
  });

  it("refuses to apply a timing policy with unset tolerances", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(() =>
      validateEnvelopeTiming(signed, { ...TIMING, clockSkewAllowanceMs: 0 }),
    ).toThrowError(/TOLERANCE_UNSET/);
    expect(() =>
      validateEnvelopeTiming(signed, { ...TIMING, maxEnvelopeLifetimeMs: 0 }),
    ).toThrowError(/TOLERANCE_UNSET/);
  });

  it("refuses non-finite timing tolerances instead of letting NaN bypass the check", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    const check = (overrides: Partial<typeof TIMING>) => () =>
      validateEnvelopeTiming(signed, { ...TIMING, ...overrides });

    expect(check({ clockSkewAllowanceMs: Number.NaN })).toThrowError(/TOLERANCE_UNSET/);
    expect(check({ clockSkewAllowanceMs: Number.POSITIVE_INFINITY })).toThrowError(
      /TOLERANCE_UNSET/,
    );
    expect(check({ clockSkewAllowanceMs: Number.NEGATIVE_INFINITY })).toThrowError(
      /TOLERANCE_UNSET/,
    );
    expect(check({ maxEnvelopeLifetimeMs: Number.NaN })).toThrowError(/TOLERANCE_UNSET/);
    expect(check({ maxEnvelopeLifetimeMs: Number.POSITIVE_INFINITY })).toThrowError(
      /TOLERANCE_UNSET/,
    );
    expect(check({ nowUtc: Number.NaN })).toThrowError(/EXPIRED/);
    expect(check({ nowUtc: Number.POSITIVE_INFINITY })).toThrowError(/EXPIRED/);
  });

  it("rejects non-canonical signature encodings", () => {
    const signed = signEnvelope(unsigned(), privateKey);

    // Padding is not part of the protocol's unpadded base64url form.
    expect(() => verifyEnvelope({ ...signed, signature: `${signed.signature}=` }, publicKey))
      .toThrowError(/BAD_SIGNATURE/);

    // Standard base64 uses padding and may use `+`/`/`, neither of which is
    // accepted on the wire.
    const standard = Buffer.from(signed.signature, "base64url").toString("base64");
    expect(() => verifyEnvelope({ ...signed, signature: standard }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );

    // Whitespace and non-alphabet characters are rejected before decoding.
    expect(() => verifyEnvelope({ ...signed, signature: `${signed.signature} ` }, publicKey))
      .toThrowError(/BAD_SIGNATURE/);
    expect(() => verifyEnvelope({ ...signed, signature: "$".repeat(86) }, publicKey))
      .toThrowError(/BAD_SIGNATURE/);
  });

  it("requires exactly 64 decoded signature bytes", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    for (const length of [0, 63, 65]) {
      const encoded = Buffer.alloc(length).toString("base64url");
      expect(() => verifyEnvelope({ ...signed, signature: encoded }, publicKey)).toThrowError(
        /BAD_SIGNATURE/,
      );
    }
  });

  it("rejects the same signature bytes under a non-canonical trailing encoding", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = signed.signature[signed.signature.length - 1] as string;
    const index = alphabet.indexOf(last);
    expect(index).toBeGreaterThanOrEqual(0);

    // The canonical final character has two zero trailing bits; flipping one of
    // them decodes to the same 64 bytes but re-encodes differently.
    const nonCanonical = `${signed.signature.slice(0, -1)}${alphabet[index | 1]}`;
    expect(nonCanonical).not.toBe(signed.signature);
    expect(Buffer.from(nonCanonical, "base64url")).toEqual(
      Buffer.from(signed.signature, "base64url"),
    );
    expect(() => verifyEnvelope({ ...signed, signature: nonCanonical }, publicKey)).toThrowError(
      /BAD_SIGNATURE/,
    );
  });

  it("signs a canonical form that is stable for reordered payload keys", () => {
    const a = signEnvelope(unsigned({ payload: { x: 1, y: 2 } }), privateKey);
    const b = signEnvelope(unsigned({ payload: { y: 2, x: 1 } }), privateKey);
    expect(envelopeSigningPayload(a)).toBe(envelopeSigningPayload(b));
    expect(a.payloadDigest).toBe(b.payloadDigest);
  });

  it("keeps the signing payload free of the signature itself", () => {
    const signed = signEnvelope(unsigned(), privateKey);
    expect(envelopeSigningPayload(signed)).not.toContain(signed.signature);
    expect(canonicalize(JSON.parse(envelopeSigningPayload(signed)))).toBe(
      envelopeSigningPayload(signed),
    );
  });

  it("domain-separates handshake transcripts", () => {
    const hello = {
      v: PROTOCOL_VERSION,
      purpose: HANDSHAKE_PURPOSE,
      serviceId: "worker-a",
      clientNonce: "a".repeat(32),
      keyFingerprint: "b".repeat(64),
    } as const;
    const challenge = {
      v: PROTOCOL_VERSION,
      purpose: HANDSHAKE_PURPOSE,
      coordinatorInstanceId: "coordinator-1",
      coordinatorEpoch: 1,
      serverNonce: "c".repeat(32),
    } as const;
    const hash = handshakeTranscriptHash(hello, challenge);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(handshakeTranscriptHash({ ...hello }, { ...challenge })).toBe(hash);
    expect(
      handshakeTranscriptHash(hello, { ...challenge, serverNonce: "d".repeat(32) }),
    ).not.toBe(hash);
  });
});
