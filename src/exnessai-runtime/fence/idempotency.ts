/**
 * Dispatch intent and idempotency.
 *
 * The coordinator records intent *before* dispatch and the outcome after. That
 * is what allows the runtime to distinguish "never ran" from "may have run and
 * the reply was lost" — the second is `INDETERMINATE`, and it is never silently
 * retried.
 *
 * Scope is the service: the primary key is `(serviceId, idempotencyKey)`. Two
 * services may therefore use the same key without colliding, which matches how
 * keys are generated. There is no cross-service reuse and no global key space.
 *
 * A retry is only granted when the handler class is repeatable *and* the
 * in-flight window has elapsed. A non-repeatable handler leaves `PENDING` for
 * `INDETERMINATE`; it is never dispatched twice.
 *
 * None of this provides exactly-once execution across processes. It provides
 * at-most-once dispatch intent with an explicit unknown state, and the caller
 * must treat that state as a failure.
 */

import { sha256Hex } from "../canonical.js";
import { fault } from "../errors.js";
import { appendJournalEntry } from "../journal/chain.js";
import { HANDLER_CLASS_POLICY, isOperation, type HandlerClass } from "../protocol.js";
import { assertServiceId } from "../identity.js";
import { randomBytes } from "node:crypto";
import { isSqliteConstraintViolation, type FenceStore } from "./store.js";

export const IDEMPOTENCY_STATES = Object.freeze([
  "PENDING",
  "COMPLETED",
  "INDETERMINATE",
] as const);

export type IdempotencyState = (typeof IDEMPOTENCY_STATES)[number];

export interface IdempotencyRecord {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly operation: string;
  readonly payloadDigest: string;
  readonly state: IdempotencyState;
  readonly dispatchId: string;
  readonly attempt: number;
  readonly resultJson: string | null;
  readonly resultDigest: string | null;
  readonly createdAtUtc: number;
  readonly updatedAtUtc: number;
}

interface IdempotencyRow {
  service_id: string;
  idempotency_key: string;
  operation: string;
  payload_digest: string;
  state: IdempotencyState;
  dispatch_id: string;
  attempt: number;
  result_json: string | null;
  result_digest: string | null;
  created_at_utc: number;
  updated_at_utc: number;
}

function toRecord(row: IdempotencyRow): IdempotencyRecord {
  return Object.freeze({
    serviceId: row.service_id,
    idempotencyKey: row.idempotency_key,
    operation: row.operation,
    payloadDigest: row.payload_digest,
    state: row.state,
    dispatchId: row.dispatch_id,
    attempt: row.attempt,
    resultJson: row.result_json,
    resultDigest: row.result_digest,
    createdAtUtc: row.created_at_utc,
    updatedAtUtc: row.updated_at_utc,
  });
}

function readRow(
  store: FenceStore,
  serviceId: string,
  idempotencyKey: string,
): IdempotencyRow | null {
  const row = store.db
    .prepare(
      `SELECT service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
              attempt, result_json, result_digest, created_at_utc, updated_at_utc
         FROM idempotency WHERE service_id = ? AND idempotency_key = ?`,
    )
    .get(serviceId, idempotencyKey) as IdempotencyRow | undefined;
  return row ?? null;
}

export function readIdempotencyRecord(
  store: FenceStore,
  serviceId: string,
  idempotencyKey: string,
): IdempotencyRecord | null {
  const row = readRow(store, serviceId, idempotencyKey);
  return row === null ? null : toRecord(row);
}

export type AdmissionKind =
  | "NEW"
  | "REPLAY_COMPLETED"
  | "IN_PROGRESS"
  | "INDETERMINATE"
  | "REASSIGNED";

export interface Admission {
  readonly kind: AdmissionKind;
  readonly record: IdempotencyRecord;
}

export interface AdmitOperationInput {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly operation: string;
  readonly payloadDigest: string;
  readonly handlerClass: HandlerClass;
  readonly nowUtc: number;
  /**
   * How long a `PENDING` dispatch counts as in flight before a repeatable
   * handler may be dispatched again. Passed in; there is no default.
   */
  readonly retryAfterMs: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function assertTimestamp(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw fault("IDEMPOTENCY_UNKNOWN", `${name} is not a valid timestamp`);
  }
}

/** Digest shape required by every admission path. */
export function assertPayloadDigest(payloadDigest: string): void {
  if (typeof payloadDigest !== "string" || !SHA256_HEX.test(payloadDigest)) {
    throw fault(
      "ENVELOPE_SHAPE_INVALID",
      "payloadDigest must be 64 lowercase hex characters",
    );
  }
}

/**
 * Fields every idempotent admission must validate before writing intent.
 *
 * Exported so a specialised admission path (the protected-order gateway) can
 * reuse the same checks rather than duplicating or silently skipping them.
 */
export interface AdmissionEnvelope {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly nowUtc: number;
}

export function assertAdmissionEnvelope(input: AdmissionEnvelope): void {
  assertServiceId(input.serviceId);
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length === 0) {
    throw fault("IDEMPOTENCY_UNKNOWN", "idempotency key is required");
  }
  assertPayloadDigest(input.payloadDigest);
  assertTimestamp(input.nowUtc, "nowUtc");
}

/** Handler class of the protected-order admission. */
export const PROTECTED_ORDER_ADMISSION_CLASS: HandlerClass = "SIDE_EFFECTING";

/**
 * Invariant for the one side-effecting admission path.
 *
 * The generic runtime must never dispatch it (`permitted` stays false), and it
 * must never be repeatable, because a second order dispatch could duplicate a
 * broker effect. If the class policy is ever changed, the gateway fails closed
 * here instead of silently gaining retry behaviour.
 */
export function assertProtectedOrderAdmissionClass(): void {
  const policy = HANDLER_CLASS_POLICY[PROTECTED_ORDER_ADMISSION_CLASS];
  if (policy.repeatable) {
    throw fault(
      "HANDLER_CLASS_PROHIBITED",
      "protected order admission class must not be repeatable",
    );
  }
  if (policy.permitted) {
    throw fault(
      "HANDLER_CLASS_PROHIBITED",
      "protected order admission class must not be generically dispatchable",
    );
  }
}

function assertAdmissionInput(input: AdmitOperationInput): void {
  assertAdmissionEnvelope(input);
  if (!isOperation(input.operation)) {
    throw fault(
      "OPERATION_NOT_PERMITTED",
      `operation ${String(input.operation)} is not part of the protocol`,
    );
  }
  if (!Number.isSafeInteger(input.retryAfterMs) || input.retryAfterMs <= 0) {
    throw fault("TOLERANCE_UNSET", "retryAfterMs requires explicit operator approval");
  }
}

function newDispatchId(): string {
  return `dispatch-${randomBytes(16).toString("hex")}`;
}

export function admitOperation(store: FenceStore, input: AdmitOperationInput): Admission {
  assertAdmissionInput(input);

  const policy = HANDLER_CLASS_POLICY[input.handlerClass];
  if (!policy.permitted) {
    throw fault("HANDLER_CLASS_PROHIBITED", `handler class ${input.handlerClass} may not run`);
  }

  return store.immediate(() => {
    const existing = readRow(store, input.serviceId, input.idempotencyKey);

    if (existing === null) {
      const dispatchId = newDispatchId();
      try {
        store.db
          .prepare(
            `INSERT INTO idempotency (
               service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
               attempt, result_json, result_digest, created_at_utc, updated_at_utc
             ) VALUES (?, ?, ?, ?, 'PENDING', ?, 1, NULL, NULL, ?, ?)`,
          )
          .run(
            input.serviceId,
            input.idempotencyKey,
            input.operation,
            input.payloadDigest,
            dispatchId,
            input.nowUtc,
            input.nowUtc,
          );
      } catch (error) {
        if (isSqliteConstraintViolation(error)) {
          throw fault(
            "IDEMPOTENCY_CONFLICT",
            "concurrent admission for the same idempotency key",
          );
        }
        throw error;
      }

      appendJournalEntry(store, {
        atUtc: input.nowUtc,
        type: "OPERATION_ADMITTED",
        subject: input.serviceId,
        detail: {
          idempotencyKey: input.idempotencyKey,
          operation: input.operation,
          dispatchId,
          attempt: 1,
          handlerClass: input.handlerClass,
        },
      });

      const record = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
      if (record === null) {
        throw fault("IDEMPOTENCY_UNKNOWN", "admission vanished inside its own transaction");
      }
      return Object.freeze({ kind: "NEW" as const, record });
    }

    if (existing.operation !== input.operation || existing.payload_digest !== input.payloadDigest) {
      throw fault(
        "IDEMPOTENCY_CONFLICT",
        "idempotency key was already used for a different operation or payload",
      );
    }

    const record = toRecord(existing);

    if (existing.state === "COMPLETED") {
      return Object.freeze({ kind: "REPLAY_COMPLETED" as const, record });
    }
    if (existing.state === "INDETERMINATE") {
      return Object.freeze({ kind: "INDETERMINATE" as const, record });
    }

    // PENDING.
    if (input.nowUtc < existing.updated_at_utc + input.retryAfterMs) {
      return Object.freeze({ kind: "IN_PROGRESS" as const, record });
    }

    if (!policy.repeatable) {
      store.db
        .prepare(
          `UPDATE idempotency SET state = 'INDETERMINATE', updated_at_utc = ?
             WHERE service_id = ? AND idempotency_key = ?`,
        )
        .run(input.nowUtc, input.serviceId, input.idempotencyKey);

      appendJournalEntry(store, {
        atUtc: input.nowUtc,
        type: "OPERATION_INDETERMINATE",
        subject: input.serviceId,
        detail: {
          idempotencyKey: input.idempotencyKey,
          dispatchId: existing.dispatch_id,
          attempt: existing.attempt,
          reason: "PENDING_EXPIRED_NON_REPEATABLE",
        },
      });

      const updated = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
      if (updated === null) {
        throw fault("IDEMPOTENCY_UNKNOWN", "record vanished inside its own transaction");
      }
      return Object.freeze({ kind: "INDETERMINATE" as const, record: updated });
    }

    const dispatchId = newDispatchId();
    const attempt = existing.attempt + 1;

    store.db
      .prepare(
        `UPDATE idempotency SET dispatch_id = ?, attempt = ?, updated_at_utc = ?
           WHERE service_id = ? AND idempotency_key = ?`,
      )
      .run(dispatchId, attempt, input.nowUtc, input.serviceId, input.idempotencyKey);

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "OPERATION_REDISPATCHED",
      subject: input.serviceId,
      detail: {
        idempotencyKey: input.idempotencyKey,
        previousDispatchId: existing.dispatch_id,
        dispatchId,
        attempt,
      },
    });

    const updated = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
    if (updated === null) {
      throw fault("IDEMPOTENCY_UNKNOWN", "record vanished inside its own transaction");
    }
    return Object.freeze({ kind: "REASSIGNED" as const, record: updated });
  });
}

export interface CompleteOperationInput {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly dispatchId: string;
  readonly resultJson: string;
  readonly nowUtc: number;
}

/**
 * Record a terminal result. The digest is computed here from the exact result
 * text; a caller cannot supply a digest that disagrees with the payload.
 */
export function completeOperation(
  store: FenceStore,
  input: CompleteOperationInput,
): IdempotencyRecord {
  assertServiceId(input.serviceId);
  if (typeof input.resultJson !== "string") {
    throw fault("IDEMPOTENCY_UNKNOWN", "result text is required");
  }
  assertTimestamp(input.nowUtc, "nowUtc");

  return store.immediate(() => {
    const existing = readRow(store, input.serviceId, input.idempotencyKey);
    if (existing === null) {
      throw fault("IDEMPOTENCY_UNKNOWN", "no dispatch intent exists for this key");
    }
    if (existing.state === "INDETERMINATE") {
      throw fault("IDEMPOTENCY_INDETERMINATE", "cannot complete an indeterminate operation");
    }
    if (existing.dispatch_id !== input.dispatchId) {
      throw fault(
        "IDEMPOTENCY_STALE_DISPATCH",
        "result belongs to a superseded dispatch attempt",
      );
    }

    const resultDigest = sha256Hex(input.resultJson);

    // Re-delivery of the same result for the same attempt is a no-op, not a
    // conflict. A *different* result for the same attempt is a conflict.
    if (existing.state === "COMPLETED") {
      if (existing.result_digest !== resultDigest) {
        throw fault("IDEMPOTENCY_CONFLICT", "a different result was already recorded");
      }
      return toRecord(existing);
    }

    store.db
      .prepare(
        `UPDATE idempotency
            SET state = 'COMPLETED', result_json = ?, result_digest = ?, updated_at_utc = ?
          WHERE service_id = ? AND idempotency_key = ?`,
      )
      .run(
        input.resultJson,
        resultDigest,
        input.nowUtc,
        input.serviceId,
        input.idempotencyKey,
      );

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "OPERATION_COMPLETED",
      subject: input.serviceId,
      detail: {
        idempotencyKey: input.idempotencyKey,
        dispatchId: input.dispatchId,
        attempt: existing.attempt,
        resultDigest,
      },
    });

    const updated = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
    if (updated === null) {
      throw fault("IDEMPOTENCY_UNKNOWN", "record vanished inside its own transaction");
    }
    return updated;
  });
}

export interface MarkIndeterminateInput {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly dispatchId: string;
  readonly nowUtc: number;
}

/** Called when a dispatch failed without a verifiable result. Never retried. */
export function markIndeterminate(
  store: FenceStore,
  input: MarkIndeterminateInput,
): IdempotencyRecord {
  assertServiceId(input.serviceId);
  assertTimestamp(input.nowUtc, "nowUtc");

  return store.immediate(() => {
    const existing = readRow(store, input.serviceId, input.idempotencyKey);
    if (existing === null) {
      throw fault("IDEMPOTENCY_UNKNOWN", "no dispatch intent exists for this key");
    }
    if (existing.dispatch_id !== input.dispatchId) {
      throw fault("IDEMPOTENCY_STALE_DISPATCH", "dispatch attempt has been superseded");
    }
    if (existing.state !== "PENDING") {
      throw fault("IDEMPOTENCY_INDETERMINATE", `record is already ${existing.state}`);
    }

    store.db
      .prepare(
        `UPDATE idempotency SET state = 'INDETERMINATE', updated_at_utc = ?
          WHERE service_id = ? AND idempotency_key = ?`,
      )
      .run(input.nowUtc, input.serviceId, input.idempotencyKey);

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "OPERATION_INDETERMINATE",
      subject: input.serviceId,
      detail: {
        idempotencyKey: input.idempotencyKey,
        dispatchId: input.dispatchId,
        attempt: existing.attempt,
        reason: "DISPATCH_FAILED",
      },
    });

    const updated = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
    if (updated === null) {
      throw fault("IDEMPOTENCY_UNKNOWN", "record vanished inside its own transaction");
    }
    return updated;
  });
}
