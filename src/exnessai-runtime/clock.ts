/**
 * Clock trust for the runtime.
 *
 * `lastWallClockUtc` is the **maximum trusted wall-clock observation**, and it
 * is monotone non-decreasing by construction. A reading inside the permitted
 * tolerance updates only `lastObservedUtc`; it can never lower the watermark.
 * That property is what makes repeated incremental rollback detectable: the
 * deficit is always measured against the high-water mark, not against the
 * previous sample, so N small steps accumulate to N x step.
 *
 * Two mutators exist and nothing else may write clock state:
 *
 *   observe()                    max-only advance; may trip ROLLBACK
 *   applyAcknowledgedBaseline()  the only operation that lowers the watermark
 *
 * `applyAcknowledgedBaseline` requires a committed acknowledgement id and an
 * exact `detectedAtUtc` match. It returns the previous watermark so the caller
 * can preserve it in the hash-chained journal: the old baseline is *recorded*,
 * never silently overwritten.
 *
 * Time never decides authority. Ordering and fencing use the durable epoch,
 * lease generation and command sequence; the clock only bounds how long a lease
 * or envelope lives. This module is pure and performs no I/O.
 */

import { fault } from "./errors.js";

export type ClockStatus = "OK" | "BLOCKED_CLOCK_ROLLBACK";

export interface ClockPolicy {
  readonly clockSkewAllowanceMs: number;
  readonly maxForwardStepMs: number;
}

export interface ClockState {
  /** Maximum trusted observation. Monotone non-decreasing except on acknowledgement. */
  readonly lastWallClockUtc: number;
  /** Most recent observation. Forensic only; no decision may read it. */
  readonly lastObservedUtc: number;
  readonly state: ClockStatus;
  readonly rollbackDetectedAtUtc: number | null;
  readonly rollbackObservedUtc: number | null;
  readonly acknowledgementId: string | null;
}

export type ClockEvent = "NONE" | "ROLLBACK" | "FORWARD_JUMP" | "ALREADY_BLOCKED";

export interface ClockObservation {
  readonly next: ClockState;
  readonly event: ClockEvent;
  /** `nowUtc - lastWallClockUtc`. Negative means the clock is behind the watermark. */
  readonly deltaMs: number;
}

export interface ClockAcknowledgement {
  readonly nowUtc: number;
  readonly acknowledgementId: string;
  readonly detectedAtUtc: number;
}

export interface ClockReset {
  readonly next: ClockState;
  readonly previousWatermarkUtc: number;
  readonly previousObservedUtc: number;
}

export function validateClockPolicy(policy: ClockPolicy): void {
  for (const [name, value] of [
    ["clockSkewAllowanceMs", policy.clockSkewAllowanceMs],
    ["maxForwardStepMs", policy.maxForwardStepMs],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw fault("TOLERANCE_UNSET", `${name} requires explicit operator approval`);
    }
  }
}

function assertTimestamp(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw fault("CLOCK_ROLLBACK", `${name} is not a valid timestamp`);
  }
}

export function initialClockState(nowUtc: number): ClockState {
  assertTimestamp(nowUtc, "nowUtc");
  return Object.freeze({
    lastWallClockUtc: nowUtc,
    lastObservedUtc: nowUtc,
    state: "OK" as ClockStatus,
    rollbackDetectedAtUtc: null,
    rollbackObservedUtc: null,
    acknowledgementId: null,
  });
}

/**
 * Apply one observation. Used identically by the heartbeat path and by every
 * fence transaction — there is no second implementation to drift.
 */
export function observeClock(
  state: ClockState,
  nowUtc: number,
  policy: ClockPolicy,
): ClockObservation {
  validateClockPolicy(policy);
  assertTimestamp(nowUtc, "nowUtc");

  const deltaMs = nowUtc - state.lastWallClockUtc;

  if (state.state === "BLOCKED_CLOCK_ROLLBACK") {
    // While blocked the watermark is frozen and nothing is refreshed.
    return { next: state, event: "ALREADY_BLOCKED", deltaMs };
  }

  const isRollback = deltaMs < -policy.clockSkewAllowanceMs;
  const isForwardJump = deltaMs > policy.maxForwardStepMs;

  // The watermark may only rise. `Math.max` is the whole defence against
  // incremental rollback; replacing it with `nowUtc` reintroduces the defect.
  const nextWatermark = Math.max(state.lastWallClockUtc, nowUtc);

  const next: ClockState = Object.freeze({
    lastWallClockUtc: nextWatermark,
    lastObservedUtc: nowUtc,
    state: isRollback ? ("BLOCKED_CLOCK_ROLLBACK" as ClockStatus) : state.state,
    rollbackDetectedAtUtc: isRollback
      ? (state.rollbackDetectedAtUtc ?? nowUtc)
      : state.rollbackDetectedAtUtc,
    rollbackObservedUtc: isRollback ? nowUtc : state.rollbackObservedUtc,
    acknowledgementId: state.acknowledgementId,
  });

  const event: ClockEvent = isRollback ? "ROLLBACK" : isForwardJump ? "FORWARD_JUMP" : "NONE";
  return { next, event, deltaMs };
}

/**
 * Establish a new baseline after an operator acknowledgement.
 *
 * This is the only downward movement of `lastWallClockUtc` in the system. It
 * refuses unless the state is blocked and the acknowledgement names the exact
 * detection instant, so a stale or mismatched acknowledgement cannot be applied.
 */
export function applyAcknowledgedBaseline(
  state: ClockState,
  acknowledgement: ClockAcknowledgement,
  policy: ClockPolicy,
): ClockReset {
  validateClockPolicy(policy);
  assertTimestamp(acknowledgement.nowUtc, "nowUtc");

  if (state.state !== "BLOCKED_CLOCK_ROLLBACK") {
    throw fault("CLOCK_NOT_BLOCKED", "no rollback is pending acknowledgement");
  }
  if (acknowledgement.acknowledgementId.trim().length === 0) {
    throw fault("CLOCK_ACKNOWLEDGEMENT_MISMATCH", "acknowledgement id is required");
  }
  if (state.rollbackDetectedAtUtc === null) {
    throw fault("CLOCK_ACKNOWLEDGEMENT_MISMATCH", "no detection instant recorded");
  }
  if (acknowledgement.detectedAtUtc !== state.rollbackDetectedAtUtc) {
    throw fault(
      "CLOCK_ACKNOWLEDGEMENT_MISMATCH",
      `detectedAtUtc ${acknowledgement.detectedAtUtc} does not match ${state.rollbackDetectedAtUtc}`,
    );
  }

  const next: ClockState = Object.freeze({
    lastWallClockUtc: acknowledgement.nowUtc,
    lastObservedUtc: acknowledgement.nowUtc,
    state: "OK" as ClockStatus,
    rollbackDetectedAtUtc: null,
    rollbackObservedUtc: null,
    acknowledgementId: acknowledgement.acknowledgementId,
  });

  return {
    next,
    previousWatermarkUtc: state.lastWallClockUtc,
    previousObservedUtc: state.lastObservedUtc,
  };
}

/** Process-lifetime monotonic reference. Never persisted; resets on restart. */
export function monotonicNowNs(): bigint {
  return process.hrtime.bigint();
}

export function elapsedMsSince(startNs: bigint, endNs: bigint = monotonicNowNs()): number {
  return Number(endNs - startNs) / 1_000_000;
}
