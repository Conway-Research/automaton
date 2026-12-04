import { describe, expect, it } from "vitest";
import {
  HANDLER_CLASSES,
  HANDLER_CLASS_POLICY,
  JOURNAL_GENESIS_HASH,
  OPERATIONS,
  PROTOCOL_VERSION,
  isOperation,
  validateTolerances,
  type RuntimeTolerances,
} from "../exnessai-runtime/protocol.js";

const APPROVED: RuntimeTolerances = {
  maxLeaseMs: 60_000,
  maxEnvelopeLifetimeMs: 30_000,
  clockSkewAllowanceMs: 5_000,
  maxForwardStepMs: 60_000,
  guardStartupDeadlineMs: 10_000,
};

describe("protocol vocabulary", () => {
  it("declares the protocol revision and genesis hash", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(JOURNAL_GENESIS_HASH).toBe("0".repeat(64));
    expect(JOURNAL_GENESIS_HASH).toHaveLength(64);
  });

  it("declares only non-trading operations", () => {
    expect(OPERATIONS).toEqual(["health", "echo-digest"]);
    expect(Object.isFrozen(OPERATIONS)).toBe(true);
    expect(OPERATIONS).not.toContain("order");
    expect(OPERATIONS).not.toContain("modify");
    expect(isOperation("health")).toBe(true);
    expect(isOperation("close-position")).toBe(false);
  });

  it("permits only repeatable handler classes", () => {
    expect(HANDLER_CLASSES).toEqual([
      "READ_ONLY_REPEATABLE",
      "DETERMINISTIC_PURE",
      "SIDE_EFFECTING",
    ]);
    expect(HANDLER_CLASS_POLICY.READ_ONLY_REPEATABLE).toEqual({
      repeatable: true,
      deterministic: false,
      permitted: true,
    });
    expect(HANDLER_CLASS_POLICY.DETERMINISTIC_PURE).toEqual({
      repeatable: true,
      deterministic: true,
      permitted: true,
    });
    expect(HANDLER_CLASS_POLICY.SIDE_EFFECTING).toEqual({
      repeatable: false,
      deterministic: false,
      permitted: false,
    });
  });

  it("accepts a fully approved tolerance set and returns a plain copy", () => {
    expect(validateTolerances(APPROVED)).toEqual(APPROVED);
    expect(validateTolerances({ ...APPROVED })).not.toBe(APPROVED);
  });

  it("has no default tolerance", () => {
    expect(() => validateTolerances({})).toThrowError(/TOLERANCE_UNSET/);
    for (const field of Object.keys(APPROVED) as (keyof RuntimeTolerances)[]) {
      const partial: Partial<RuntimeTolerances> = { ...APPROVED };
      delete partial[field];
      expect(() => validateTolerances(partial)).toThrowError(/TOLERANCE_UNSET/);
    }
  });

  it("rejects zero, negative and non-finite tolerances", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateTolerances({ ...APPROVED, maxLeaseMs: bad })).toThrowError(
        /TOLERANCE_UNSET/,
      );
    }
  });
});
