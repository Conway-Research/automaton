/**
 * Signed command envelopes.
 *
 * Authenticity and integrity come from a single Ed25519 signature over the
 * canonical form of the envelope minus its signature. There is no session key,
 * no MAC and no encryption: the transcript hash produced during the handshake
 * is a public correlation value, not secret material.
 *
 * Expiry is validated **per envelope and independently**. There is deliberately
 * no global `expiresAtUtc` high-water mark: a watermark would reject a
 * short-lived command merely because a longer-lived command was accepted
 * earlier. Replay is prevented by the durable fencing sequence, not by expiry.
 */

import { sign, verify, type KeyObject } from "node:crypto";
import { canonicalDigest, canonicalize, sha256Hex } from "./canonical.js";
import { fault } from "./errors.js";
import {
  COMMAND_PURPOSE,
  DOMAIN_TAGS,
  PROTOCOL_VERSION,
  type CommandEnvelope,
  type HandshakeChallenge,
  type HandshakeHello,
} from "./protocol.js";

type EnvelopeBody = Omit<CommandEnvelope, "signature">;

const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "v",
  "purpose",
  "msgId",
  "sessionId",
  "serviceId",
  "coordinatorInstanceId",
  "coordinatorEpoch",
  "leaseId",
  "leaseGeneration",
  "commandSeq",
  "operation",
  "issuedAtUtc",
  "expiresAtUtc",
  "idempotencyKey",
  "payloadDigest",
  "payload",
  "signature",
]);

const HEX_64 = /^[0-9a-f]{64}$/;
const BASE64URL_SIGNATURE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIGNATURE_BYTES = 64;

function bad(detail: string): never {
  throw fault("ENVELOPE_SHAPE_INVALID", detail);
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) bad(`${field} must be a non-empty string`);
  return value;
}

function requireInteger(record: Record<string, unknown>, field: string, minimum: number): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    bad(`${field} must be an integer >= ${minimum}`);
  }
  return value;
}

function requireDigest(record: Record<string, unknown>, field: string): string {
  const value = requireString(record, field);
  if (!HEX_64.test(value)) bad(`${field} must be 64 lowercase hex characters`);
  return value;
}

/**
 * Strict parse of untrusted input. Unknown keys are rejected rather than
 * ignored: a silently dropped field is a signature-confusion hazard.
 */
export function parseCommandEnvelope(raw: unknown): CommandEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    bad("envelope must be an object");
  }
  const record = raw as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!ENVELOPE_KEYS.has(key)) bad(`unexpected field ${key}`);
  }

  const v = requireInteger(record, "v", 1);
  if (v !== PROTOCOL_VERSION) {
    throw fault("UNSUPPORTED_VERSION", `protocol version ${v}`);
  }
  if (record.purpose !== COMMAND_PURPOSE) bad("purpose mismatch");

  const payload = record.payload;
  if (payload === undefined) bad("payload is required");

  return Object.freeze({
    v,
    purpose: COMMAND_PURPOSE,
    msgId: requireString(record, "msgId"),
    sessionId: requireDigest(record, "sessionId"),
    serviceId: requireString(record, "serviceId"),
    coordinatorInstanceId: requireString(record, "coordinatorInstanceId"),
    coordinatorEpoch: requireInteger(record, "coordinatorEpoch", 1),
    leaseId: requireString(record, "leaseId"),
    leaseGeneration: requireInteger(record, "leaseGeneration", 1),
    commandSeq: requireInteger(record, "commandSeq", 1),
    operation: requireString(record, "operation"),
    issuedAtUtc: requireInteger(record, "issuedAtUtc", 0),
    expiresAtUtc: requireInteger(record, "expiresAtUtc", 0),
    idempotencyKey: requireString(record, "idempotencyKey"),
    payloadDigest: requireDigest(record, "payloadDigest"),
    payload,
    signature: requireString(record, "signature"),
  });
}

/** Canonical bytes a signer commits to. Excludes the signature itself. */
export function envelopeSigningPayload(envelope: EnvelopeBody): string {
  return canonicalize({
    v: envelope.v,
    purpose: envelope.purpose,
    msgId: envelope.msgId,
    sessionId: envelope.sessionId,
    serviceId: envelope.serviceId,
    coordinatorInstanceId: envelope.coordinatorInstanceId,
    coordinatorEpoch: envelope.coordinatorEpoch,
    leaseId: envelope.leaseId,
    leaseGeneration: envelope.leaseGeneration,
    commandSeq: envelope.commandSeq,
    operation: envelope.operation,
    issuedAtUtc: envelope.issuedAtUtc,
    expiresAtUtc: envelope.expiresAtUtc,
    idempotencyKey: envelope.idempotencyKey,
    payloadDigest: envelope.payloadDigest,
    payload: envelope.payload,
  });
}

/**
 * D1 domain-separated signing bytes: `COMMAND` tag followed by the canonical
 * payload. The canonical payload itself stays pure JSON so it can be inspected;
 * the tag exists only in the bytes that Ed25519 signs.
 */
export function envelopeSigningBytes(envelope: EnvelopeBody): Buffer {
  return Buffer.concat([
    Buffer.from(DOMAIN_TAGS.COMMAND, "utf8"),
    Buffer.from(envelopeSigningPayload(envelope), "utf8"),
  ]);
}

/**
 * D1 handshake transcript hash. The `HANDSHAKE` tag keeps a transcript from
 * being reused as a journal entry, command payload or lease digest.
 */
export function handshakeTranscriptHash(
  hello: HandshakeHello,
  challenge: HandshakeChallenge,
): string {
  return sha256Hex(
    Buffer.concat([
      Buffer.from(DOMAIN_TAGS.HANDSHAKE, "utf8"),
      Buffer.from(canonicalize({ hello, challenge }), "utf8"),
    ]),
  );
}

function assertSigningKey(privateKey: KeyObject): void {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", "signing requires an ed25519 private key");
  }
}

function assertVerificationKey(publicKey: KeyObject): void {
  if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", "verification requires an ed25519 public key");
  }
}

export type UnsignedEnvelope = Omit<CommandEnvelope, "payloadDigest" | "signature">;

/** Compute the payload digest and sign. The digest is always derived, never supplied. */
export function signEnvelope(unsigned: UnsignedEnvelope, privateKey: KeyObject): CommandEnvelope {
  assertSigningKey(privateKey);
  const body: EnvelopeBody = { ...unsigned, payloadDigest: canonicalDigest(unsigned.payload) };
  const signature = sign(null, envelopeSigningBytes(body), privateKey);
  return Object.freeze({ ...body, signature: signature.toString("base64url") });
}

/**
 * Decode an Ed25519 signature under the protocol's canonical representation:
 * unpadded base64url that round-trips to the same 64-byte value. A lenient
 * decoder would accept alternative spellings of the same signature; rejecting
 * them keeps the wire form unambiguous.
 */
function decodeSignature(signature: string): Buffer {
  if (typeof signature !== "string" || !BASE64URL_SIGNATURE.test(signature)) {
    throw fault("BAD_SIGNATURE", "signature is not base64url encoded");
  }
  const bytes = Buffer.from(signature, "base64url");
  if (bytes.length !== ED25519_SIGNATURE_BYTES) {
    throw fault(
      "BAD_SIGNATURE",
      `signature must decode to ${ED25519_SIGNATURE_BYTES} bytes`,
    );
  }
  if (bytes.toString("base64url") !== signature) {
    throw fault("BAD_SIGNATURE", "signature is not canonically encoded");
  }
  return bytes;
}

/**
 * Verify authenticity, then integrity. Signature is checked before the payload
 * digest is compared: a message must be authenticated before its content is
 * interpreted, and a valid signature over a mismatched digest is itself a fault.
 */
export function verifyEnvelope(envelope: CommandEnvelope, publicKey: KeyObject): void {
  assertVerificationKey(publicKey);

  const { signature, ...body } = envelope;
  const data = envelopeSigningBytes(body);
  const signatureBytes = decodeSignature(signature);

  const authentic = verify(null, data, publicKey, signatureBytes);
  if (!authentic) {
    throw fault("BAD_SIGNATURE", "envelope signature is not valid for the pinned key");
  }

  const recomputed = canonicalDigest(envelope.payload);
  if (recomputed !== envelope.payloadDigest) {
    throw fault("PAYLOAD_MISMATCH", "payload digest does not match the signed digest");
  }
}

export interface EnvelopeTimingFacts {
  readonly nowUtc: number;
  readonly clockSkewAllowanceMs: number;
  readonly maxEnvelopeLifetimeMs: number;
}

/**
 * Independent per-envelope expiry. Order is intentional: a future-dated
 * envelope is reported as such even if it also looks expired, because the two
 * conditions mean different things to an operator.
 */
export function validateEnvelopeTiming(
  envelope: CommandEnvelope,
  facts: EnvelopeTimingFacts,
): void {
  const { nowUtc, clockSkewAllowanceMs, maxEnvelopeLifetimeMs } = facts;

  if (!Number.isFinite(nowUtc)) {
    throw fault("EXPIRED", "nowUtc is not a valid timestamp");
  }
  if (
    !Number.isFinite(clockSkewAllowanceMs) ||
    clockSkewAllowanceMs <= 0 ||
    !Number.isFinite(maxEnvelopeLifetimeMs) ||
    maxEnvelopeLifetimeMs <= 0
  ) {
    throw fault("TOLERANCE_UNSET", "timing tolerances require explicit operator approval");
  }

  const lifetime = envelope.expiresAtUtc - envelope.issuedAtUtc;
  if (lifetime <= 0) {
    throw fault("LIFETIME_EXCEEDED", "expiry is not after issue time");
  }
  if (lifetime > maxEnvelopeLifetimeMs) {
    throw fault("LIFETIME_EXCEEDED", `lifetime ${lifetime}ms exceeds the approved maximum`);
  }
  if (envelope.issuedAtUtc > nowUtc + clockSkewAllowanceMs) {
    throw fault("FUTURE_DATED", "issuedAtUtc is ahead of local time beyond the allowed skew");
  }
  if (envelope.expiresAtUtc < nowUtc) {
    throw fault("EXPIRED", "envelope has expired");
  }
}
