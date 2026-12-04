/**
 * Protocol vocabulary shared by every runtime stage.
 *
 * This module is declaration-only. It defines wire shapes, operation names and
 * the handler-governance policy. It reads no configuration, opens no socket and
 * grants no authority.
 *
 * The runtime is Option B: one coordinator owning durable state, and one worker
 * that holds no database and no authority. Nothing here implements isolation —
 * OS-level separation is a Stage 9 concern and remains unverified.
 */

import { fault } from "./errors.js";

/** Wire protocol revision. A mismatch is `UNSUPPORTED_VERSION`, never a downgrade. */
export const PROTOCOL_VERSION = 1;

export const HANDSHAKE_PURPOSE = "exnessai/handshake/v1";
export const COMMAND_PURPOSE = "exnessai/command/v1";

/**
 * D1 domain-separation tags. Every signed or hashed structure prefixes its
 * canonical payload with one of these so a value produced for one purpose can
 * never be replayed as another. The journal also versions its scheme; see
 * `journal/chain.ts`.
 */
export const DOMAIN_TAGS = Object.freeze({
  JOURNAL_ENTRY_V2: "EXNESSAI/JOURNAL/ENTRY/V2:",
  COMMAND: "EXNESSAI/COMMAND/V1:",
  HANDSHAKE: "EXNESSAI/HANDSHAKE/V1:",
  FENCE_LEASE: "EXNESSAI/FENCE/LEASE/V1:",
} as const);

/**
 * Journal genesis previous-hash. The first entry chains onto this value.
 * Shared by the fence store (seeding) and the journal (appending) so the two
 * cannot disagree about the chain origin.
 */
export const JOURNAL_GENESIS_HASH: string = "0".repeat(64);

/** Operations the runtime may dispatch. No order, position or broker operation exists. */
export const OPERATIONS = Object.freeze(["health", "echo-digest"] as const);
export type Operation = (typeof OPERATIONS)[number];

/**
 * Handler classification. The retry policy is derived from the class, never
 * chosen per handler, so an author cannot self-certify determinism.
 */
export const HANDLER_CLASSES = Object.freeze([
  "READ_ONLY_REPEATABLE",
  "DETERMINISTIC_PURE",
  "SIDE_EFFECTING",
] as const);
export type HandlerClass = (typeof HANDLER_CLASSES)[number];

export interface HandlerClassPolicy {
  /** Safe to run more than once with no persistent effect. */
  readonly repeatable: boolean;
  /** Same canonical input always yields a byte-identical result. */
  readonly deterministic: boolean;
  /** May be dispatched by this batch of the runtime at all. */
  readonly permitted: boolean;
}

export const HANDLER_CLASS_POLICY: Readonly<Record<HandlerClass, HandlerClassPolicy>> = Object.freeze({
  // `health` is safe to repeat but its values change over time.
  READ_ONLY_REPEATABLE: Object.freeze({ repeatable: true, deterministic: false, permitted: true }),
  // `echo-digest` is a pure function of its canonical input.
  DETERMINISTIC_PURE: Object.freeze({ repeatable: true, deterministic: true, permitted: true }),
  // Prohibited: Batch 2 registers no side-effecting handler and the registry refuses one.
  SIDE_EFFECTING: Object.freeze({ repeatable: false, deterministic: false, permitted: false }),
});

/**
 * Runtime tolerances. Every value requires explicit operator approval
 * (decision D-11). There is no default anywhere in the tree — an unset value
 * raises `TOLERANCE_UNSET` at runtime startup and is never silently replaced.
 *
 * These are consumed as *parameters*. Pure modules never import configuration.
 */
export interface RuntimeTolerances {
  readonly maxLeaseMs: number;
  readonly maxEnvelopeLifetimeMs: number;
  readonly clockSkewAllowanceMs: number;
  readonly maxForwardStepMs: number;
  readonly guardStartupDeadlineMs: number;
}

const TOLERANCE_FIELDS = Object.freeze([
  "maxLeaseMs",
  "maxEnvelopeLifetimeMs",
  "clockSkewAllowanceMs",
  "maxForwardStepMs",
  "guardStartupDeadlineMs",
] as const);

/**
 * Fail closed on any unapproved or nonsensical tolerance. Deliberately throws
 * rather than substituting a value: an invented number would become policy.
 */
export function validateTolerances(tolerances: Partial<RuntimeTolerances>): RuntimeTolerances {
  for (const field of TOLERANCE_FIELDS) {
    const value = tolerances[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw fault("TOLERANCE_UNSET", `${field} requires explicit operator approval`);
    }
  }
  return {
    maxLeaseMs: tolerances.maxLeaseMs as number,
    maxEnvelopeLifetimeMs: tolerances.maxEnvelopeLifetimeMs as number,
    clockSkewAllowanceMs: tolerances.clockSkewAllowanceMs as number,
    maxForwardStepMs: tolerances.maxForwardStepMs as number,
    guardStartupDeadlineMs: tolerances.guardStartupDeadlineMs as number,
  };
}

/** Structural check used by the registry; does not imply any operation is permitted. */
export function isOperation(value: string): value is Operation {
  return (OPERATIONS as readonly string[]).includes(value);
}

// ── Handshake frames ────────────────────────────────────────────────────────

export interface HandshakeHello {
  readonly v: number;
  readonly purpose: typeof HANDSHAKE_PURPOSE;
  readonly serviceId: string;
  readonly clientNonce: string;
  readonly keyFingerprint: string;
}

export interface HandshakeChallenge {
  readonly v: number;
  readonly purpose: typeof HANDSHAKE_PURPOSE;
  readonly coordinatorInstanceId: string;
  readonly coordinatorEpoch: number;
  readonly serverNonce: string;
}

/**
 * Mutual proof. Each side signs the same transcript hash with its own Ed25519
 * identity key. There is no session key and no shared secret: the transcript
 * hash is a public correlation value, not key material.
 */
export interface HandshakeProof {
  readonly transcriptHash: string;
  readonly signature: string;
}

// ── Command frames ──────────────────────────────────────────────────────────

export interface CommandEnvelope {
  readonly v: number;
  readonly purpose: typeof COMMAND_PURPOSE;
  readonly msgId: string;
  readonly sessionId: string;
  readonly serviceId: string;
  readonly coordinatorInstanceId: string;
  readonly coordinatorEpoch: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly commandSeq: number;
  readonly operation: string;
  readonly issuedAtUtc: number;
  readonly expiresAtUtc: number;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly payload: unknown;
  readonly signature: string;
}

export type UnsignedCommandEnvelope = Omit<CommandEnvelope, "payloadDigest" | "signature">;

/**
 * Coordinator → worker dispatch. `dispatchId` identifies one attempt; a pure
 * handler may be dispatched again under a new `dispatchId`, and a stale reply
 * is rejected rather than applied.
 */
export interface ExecuteFrame {
  readonly v: number;
  readonly purpose: typeof COMMAND_PURPOSE;
  readonly dispatchId: string;
  readonly operation: string;
  readonly payload: unknown;
  readonly payloadDigest: string;
  readonly idempotencyKey: string;
  readonly deadlineUtc: number;
}

export interface ResultFrame {
  readonly v: number;
  readonly dispatchId: string;
  readonly payloadDigest: string;
  readonly resultJson: string;
  readonly resultDigest: string;
  readonly resultObservedAtUtc: number;
}

export interface ErrorFrame {
  readonly v: number;
  readonly dispatchId: string;
  readonly code: string;
  readonly detail: string;
}
