import { describe, expect, it } from "vitest";
import {
  applyAcknowledgedBaseline,
  initialClockState,
  observeClock,
  type ClockPolicy,
  type ClockState,
} from "../exnessai-runtime/clock.js";

const POLICY: ClockPolicy = { clockSkewAllowanceMs: 60_000, maxForwardStepMs: 300_000 };
const START = 1_000_000;

function blockedState(): ClockState {
  const observed = observeClock(initialClockState(START), START - 120_000, POLICY);
  expect(observed.event).toBe("ROLLBACK");
  return observed.next;
}

describe("clock trust", () => {
  it("never lowers the watermark on a small rollback", () => {
    const observed = observeClock(initialClockState(START), START - 30_000, POLICY);
    expect(observed.event).toBe("NONE");
    expect(observed.deltaMs).toBe(-30_000);
    expect(observed.next.lastWallClockUtc).toBe(START);
    expect(observed.next.lastObservedUtc).toBe(START - 30_000);
    expect(observed.next.state).toBe("OK");
  });

  it("accumulates incremental rollback against the high-water mark", () => {
    let state = initialClockState(START);

    const first = observeClock(state, START - 30_000, POLICY);
    expect(first.event).toBe("NONE");
    state = first.next;

    const second = observeClock(state, START - 60_000, POLICY);
    expect(second.event).toBe("NONE");
    expect(second.next.lastWallClockUtc).toBe(START);
    state = second.next;

    const third = observeClock(state, START - 90_000, POLICY);
    expect(third.event).toBe("ROLLBACK");
    expect(third.next.state).toBe("BLOCKED_CLOCK_ROLLBACK");
    expect(third.next.lastWallClockUtc).toBe(START);
    expect(third.next.rollbackDetectedAtUtc).toBe(START - 90_000);
  });

  it("records a forward jump without blocking", () => {
    const observed = observeClock(initialClockState(START), START + 400_000, POLICY);
    expect(observed.event).toBe("FORWARD_JUMP");
    expect(observed.next.state).toBe("OK");
    expect(observed.next.lastWallClockUtc).toBe(START + 400_000);
  });

  it("freezes the watermark while blocked", () => {
    const state = blockedState();
    const observed = observeClock(state, START + 10_000_000, POLICY);
    expect(observed.event).toBe("ALREADY_BLOCKED");
    expect(observed.next).toBe(state);
    expect(observed.next.lastWallClockUtc).toBe(START);
  });

  it("applies an acknowledgement only when blocked and exact", () => {
    const state = blockedState();
    const reset = applyAcknowledgedBaseline(
      state,
      { nowUtc: START - 60_000, acknowledgementId: "ack-1", detectedAtUtc: START - 120_000 },
      POLICY,
    );
    expect(reset.previousWatermarkUtc).toBe(START);
    expect(reset.previousObservedUtc).toBe(START - 120_000);
    expect(reset.next.state).toBe("OK");
    expect(reset.next.lastWallClockUtc).toBe(START - 60_000);
    expect(reset.next.acknowledgementId).toBe("ack-1");
    expect(reset.next.rollbackDetectedAtUtc).toBeNull();
  });

  it("rejects an acknowledgement with the wrong detection instant", () => {
    const state = blockedState();
    expect(() =>
      applyAcknowledgedBaseline(
        state,
        { nowUtc: START, acknowledgementId: "ack-1", detectedAtUtc: START - 1 },
        POLICY,
      ),
    ).toThrowError(/CLOCK_ACKNOWLEDGEMENT_MISMATCH/);
  });

  it("rejects an acknowledgement with no identifier", () => {
    const state = blockedState();
    expect(() =>
      applyAcknowledgedBaseline(
        state,
        { nowUtc: START, acknowledgementId: "  ", detectedAtUtc: START - 120_000 },
        POLICY,
      ),
    ).toThrowError(/CLOCK_ACKNOWLEDGEMENT_MISMATCH/);
  });

  it("rejects an acknowledgement when no rollback is pending", () => {
    expect(() =>
      applyAcknowledgedBaseline(
        initialClockState(START),
        { nowUtc: START, acknowledgementId: "ack-1", detectedAtUtc: START },
        POLICY,
      ),
    ).toThrowError(/CLOCK_NOT_BLOCKED/);
  });

  it("refuses unapproved or nonsensical policies and timestamps", () => {
    expect(() =>
      observeClock(initialClockState(START), START, { ...POLICY, clockSkewAllowanceMs: 0 }),
    ).toThrowError(/TOLERANCE_UNSET/);
    expect(() => observeClock(initialClockState(START), Number.NaN, POLICY)).toThrowError(
      /CLOCK_ROLLBACK/,
    );
    expect(() => initialClockState(-1)).toThrowError(/CLOCK_ROLLBACK/);
  });
});
