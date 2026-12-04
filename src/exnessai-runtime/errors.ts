/**
 * ExnessAI Option B runtime — stable fault vocabulary.
 *
 * Every rejection inside the runtime raises a `RuntimeFault` carrying exactly
 * one code from `RUNTIME_REASON_CODES`. Codes are part of the audit contract:
 * they are written into the security journal and referenced by evidence, so a
 * rename is a migration, not an edit.
 *
 * This module performs no I/O, holds no keys, and grants no authority.
 */

export const RUNTIME_REASON_CODES = Object.freeze([
  // Framing and encoding
  "UNSUPPORTED_VERSION",
  "ENVELOPE_SHAPE_INVALID",
  "PAYLOAD_MISMATCH",
  "BAD_SIGNATURE",
  "CANONICALIZE_UNSUPPORTED",
  "CANONICALIZE_NON_FINITE",
  "CANONICALIZE_DEPTH",
  // Timing (per-envelope only; there is no global expiry watermark)
  "EXPIRED",
  "FUTURE_DATED",
  "LIFETIME_EXCEEDED",
  // Identity
  "IDENTITY_INVALID",
  "IDENTITY_MISMATCH",
  "IDENTITY_NOT_PINNED",
  "IDENTITY_INACTIVE",
  "SESSION_MISMATCH",
  // Fencing
  "WRONG_INSTANCE",
  "OWNER_TOKEN_MISMATCH",
  "STALE_EPOCH",
  "FUTURE_EPOCH",
  "UNKNOWN_LEASE",
  "STALE_LEASE",
  "FUTURE_LEASE",
  "LEASE_EXPIRED",
  "LEASE_REVOKED",
  "LEASE_SERVICE_MISMATCH",
  "STALE_SEQUENCE",
  "REPLAY_REJECTED",
  // Idempotency and dispatch intent
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
  "IDEMPOTENCY_INDETERMINATE",
  "IDEMPOTENCY_STALE_DISPATCH",
  "IDEMPOTENCY_UNKNOWN",
  // Clock
  "CLOCK_ROLLBACK",
  "CLOCK_FORWARD_JUMP",
  "CLOCK_NOT_BLOCKED",
  "CLOCK_ACKNOWLEDGEMENT_MISMATCH",
  "TOLERANCE_UNSET",
  // Journal
  "HEAD_MISMATCH",
  "JOURNAL_CORRUPT",
  "SCHEMA_VERSION_MISMATCH",
  // Handler governance
  "HANDLER_CLASS_PROHIBITED",
  "OPERATION_NOT_PERMITTED",
] as const);

export type RuntimeReasonCode = (typeof RUNTIME_REASON_CODES)[number];

/** Structured, serialisable fault. Never carries secrets or key material. */
export class RuntimeFault extends Error {
  readonly code: RuntimeReasonCode;
  readonly detail: string;

  constructor(code: RuntimeReasonCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "RuntimeFault";
    this.code = code;
    this.detail = detail;
  }

  toJSON(): { code: RuntimeReasonCode; detail: string } {
    return { code: this.code, detail: this.detail };
  }
}

export function fault(code: RuntimeReasonCode, detail: string): RuntimeFault {
  return new RuntimeFault(code, detail);
}

export function isRuntimeFault(value: unknown): value is RuntimeFault {
  return value instanceof RuntimeFault;
}

/**
 * Narrow an unknown throwable to a `RuntimeFault` code, defaulting to a
 * fail-closed value. Callers must treat the default as a hard failure.
 */
export function reasonCodeOf(value: unknown): RuntimeReasonCode {
  return isRuntimeFault(value) ? value.code : "JOURNAL_CORRUPT";
}
