import { describe, expect, it } from "vitest";
import {
  DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
  MAX_OPEN_POSITIONS,
} from "../risk-policy/policy.js";
import { evaluateAccountSafety } from "../exnessai-coordinator/safety.js";

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consistency: "CONSISTENT",
    environment: "DEMO",
    openPositions: 0,
    pendingEntryOrders: 0,
    ...overrides,
  };
}

function reasonsFor(overrides: Record<string, unknown>): readonly string[] {
  return evaluateAccountSafety(observation(overrides)).blocking;
}

describe("Phase 3.1 account-safety evaluator", () => {
  it("uses the authoritative one-position and inactive-daily-loss constants", () => {
    expect(MAX_OPEN_POSITIONS).toBe(1);
    expect(DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT).toBe(false);
  });

  it("returns no blocking reason for a declared consistent DEMO observation with zero counts", () => {
    const result = evaluateAccountSafety(observation());
    expect(result.blocking).toEqual([]);
    expect(result.evaluatedFrom).toBe("DECLARED_OBSERVATION");
    expect(result.declaredConsistency).toBe("CONSISTENT");
    expect(result.declaredEnvironment).toBe("DEMO");
    expect(result.openPositions).toBe(0);
    expect(result.pendingEntryOrders).toBe(0);
    expect(result.dailyLossLimit).toBe("INACTIVE_NOT_ENFORCED");
    expect(result.accountVerification).toBe("NOT_ESTABLISHED");
    expect(result.authorizesExecution).toBe(false);
  });

  it("never treats a declared DEMO environment as verification", () => {
    const result = evaluateAccountSafety(observation({ environment: "DEMO" }));
    expect(result.accountVerification).toBe("NOT_ESTABLISHED");
    expect(result.authorizesExecution).toBe(false);
  });

  it("maps every non-consistent observation status to its blocking reason", () => {
    expect(reasonsFor({ consistency: "STALE" })).toEqual(["ACCOUNT_EVIDENCE_STALE"]);
    expect(reasonsFor({ consistency: "CONFLICTING" })).toEqual(["ACCOUNT_EVIDENCE_CONFLICTING"]);
    expect(reasonsFor({ consistency: "UNKNOWN" })).toEqual(["ACCOUNT_EVIDENCE_UNKNOWN"]);
    expect(reasonsFor({ consistency: "UNAVAILABLE" })).toEqual(["ACCOUNT_EVIDENCE_UNAVAILABLE"]);
  });

  it("blocks a LIVE environment and an UNKNOWN environment", () => {
    expect(reasonsFor({ environment: "LIVE" })).toEqual(["ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED"]);
    expect(reasonsFor({ environment: "UNKNOWN" })).toEqual(["ACCOUNT_ENVIRONMENT_UNVERIFIED"]);
  });

  it("blocks any open-position count at or above the approved limit", () => {
    expect(reasonsFor({ openPositions: 1 })).toEqual(["POSITION_LIMIT_REACHED"]);
    expect(reasonsFor({ openPositions: 2 })).toEqual(["POSITION_LIMIT_REACHED"]);
    expect(reasonsFor({ openPositions: 100 })).toEqual(["POSITION_LIMIT_REACHED"]);
  });

  it("blocks unknown or invalid open-position counts", () => {
    for (const value of [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0", true, {}, []]) {
      expect(reasonsFor({ openPositions: value })).toEqual(["POSITION_STATE_UNKNOWN"]);
    }
  });

  it("blocks any pending entry order and unknown pending-order state", () => {
    expect(reasonsFor({ pendingEntryOrders: 1 })).toEqual(["PENDING_ENTRY_ORDER_PRESENT"]);
    expect(reasonsFor({ pendingEntryOrders: 2 })).toEqual(["PENDING_ENTRY_ORDER_PRESENT"]);
    for (const value of [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0", true, {}, []]) {
      expect(reasonsFor({ pendingEntryOrders: value })).toEqual(["PENDING_ENTRY_STATE_UNKNOWN"]);
    }
  });

  it("rejects non-record observations without throwing", () => {
    for (const value of [null, undefined, [], "observation", 1, true]) {
      const result = evaluateAccountSafety(value);
      expect(result.blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
      expect(result.declaredConsistency).toBe("UNKNOWN");
      expect(result.declaredEnvironment).toBe("UNKNOWN");
      expect(result.openPositions).toBeNull();
      expect(result.pendingEntryOrders).toBeNull();
      expect(result.accountVerification).toBe("NOT_ESTABLISHED");
      expect(result.authorizesExecution).toBe(false);
    }
  });

  it("rejects extra keys, missing keys, class instances, and accessors", () => {
    expect(reasonsFor({ extra: true })).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);

    const missing = observation();
    delete missing.pendingEntryOrders;
    expect(evaluateAccountSafety(missing).blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);

    class Observation {
      readonly consistency = "CONSISTENT";
      readonly environment = "DEMO";
      readonly openPositions = 0;
      readonly pendingEntryOrders = 0;
    }
    expect(evaluateAccountSafety(new Observation()).blocking).toEqual([
      "ACCOUNT_OBSERVATION_INVALID",
    ]);

    const accessor = Object.defineProperty(
      { environment: "DEMO", openPositions: 0, pendingEntryOrders: 0 },
      "consistency",
      { enumerable: true, configurable: true, get: () => "CONSISTENT" },
    );
    expect(evaluateAccountSafety(accessor).blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
  });

  it("rejects an invalid consistency or environment literal", () => {
    expect(reasonsFor({ consistency: "VERIFIED" })).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
    expect(reasonsFor({ environment: "PRODUCTION" })).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
  });

  it("rejects a hostile proxy without throwing", () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("hostile getPrototypeOf");
        },
        ownKeys() {
          throw new Error("hostile ownKeys");
        },
      },
    );
    expect(evaluateAccountSafety(hostile).blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
  });

  it("does not consult a proxy get trap when validated descriptors are readable", () => {
    const hostile = new Proxy(observation(), {
      get() {
        throw new Error("hostile get trap must not be used");
      },
    });
    expect(() => evaluateAccountSafety(hostile)).not.toThrow();
    const result = evaluateAccountSafety(hostile);
    expect(result.blocking).toEqual([]);
    expect(result.declaredConsistency).toBe("CONSISTENT");
    expect(result.accountVerification).toBe("NOT_ESTABLISHED");
    expect(result.authorizesExecution).toBe(false);
  });

  it("uses descriptor values rather than inconsistent proxy get results", () => {
    let getCalls = 0;
    const proxy = new Proxy(observation({ consistency: "CONFLICTING" }), {
      get() {
        getCalls += 1;
        return "STALE";
      },
    });
    const result = evaluateAccountSafety(proxy);
    expect(getCalls).toBe(0);
    expect(result.declaredConsistency).toBe("CONFLICTING");
    expect(result.blocking).toEqual(["ACCOUNT_EVIDENCE_CONFLICTING"]);
  });

  it("fails closed for a revoked proxy without throwing", () => {
    const revocable = Proxy.revocable(observation(), {});
    revocable.revoke();
    expect(() => evaluateAccountSafety(revocable.proxy)).not.toThrow();
    expect(evaluateAccountSafety(revocable.proxy).blocking).toEqual([
      "ACCOUNT_OBSERVATION_INVALID",
    ]);
  });

  it("rejects a non-enumerable extra property", () => {
    const input = observation();
    Object.defineProperty(input, "hidden", {
      value: true,
      enumerable: false,
      configurable: true,
    });
    expect(evaluateAccountSafety(input).blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
  });

  it("rejects a symbol property", () => {
    const input = observation();
    Object.defineProperty(input, Symbol("hidden"), {
      value: true,
      enumerable: true,
      configurable: true,
    });
    expect(evaluateAccountSafety(input).blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
  });

  it("rejects an ordinary accessor without invoking its getter", () => {
    let invoked = false;
    const accessor = Object.defineProperty(
      { environment: "DEMO", openPositions: 0, pendingEntryOrders: 0 },
      "consistency",
      {
        enumerable: true,
        configurable: true,
        get: () => {
          invoked = true;
          return "CONSISTENT";
        },
      },
    );
    const result = evaluateAccountSafety(accessor);
    expect(invoked).toBe(false);
    expect(result.blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
    expect(result.authorizesExecution).toBe(false);
  });

  it("fails closed without an uncaught exception when inspection traps throw", () => {
    const hostileInputs: unknown[] = [
      new Proxy({}, {
        getPrototypeOf() {
          throw new Error("hostile getPrototypeOf");
        },
      }),
      new Proxy({}, {
        ownKeys() {
          throw new Error("hostile ownKeys");
        },
      }),
      new Proxy({}, {
        ownKeys: () => ["consistency", "environment", "openPositions", "pendingEntryOrders"],
        getOwnPropertyDescriptor() {
          throw new Error("hostile getOwnPropertyDescriptor");
        },
      }),
    ];

    for (const hostile of hostileInputs) {
      expect(() => evaluateAccountSafety(hostile)).not.toThrow();
      const result = evaluateAccountSafety(hostile);
      expect(result.blocking).toEqual(["ACCOUNT_OBSERVATION_INVALID"]);
      expect(result.accountVerification).toBe("NOT_ESTABLISHED");
      expect(result.authorizesExecution).toBe(false);
    }
  });

  it("reports multiple blocking reasons in deterministic order", () => {
    const result = evaluateAccountSafety({
      consistency: "STALE",
      environment: "LIVE",
      openPositions: 1,
      pendingEntryOrders: 1,
    });
    expect(result.blocking).toEqual([
      "ACCOUNT_EVIDENCE_STALE",
      "ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED",
      "POSITION_LIMIT_REACHED",
      "PENDING_ENTRY_ORDER_PRESENT",
    ]);
  });

  it("does not accept, calculate, or activate a daily-loss threshold", () => {
    const result = evaluateAccountSafety(observation());
    expect(result.dailyLossLimit).toBe("INACTIVE_NOT_ENFORCED");
    expect(JSON.stringify(result)).not.toContain("dailyPnl");
    expect(JSON.stringify(result)).not.toContain("20");
  });

  it("freezes the result and nested arrays, and does not mutate input", () => {
    const input = observation();
    const copy = { ...input };
    const result = evaluateAccountSafety(input);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.blocking)).toBe(true);
    expect(input).toEqual(copy);
  });

  it("is deterministic across repeated calls", () => {
    const input = observation({ consistency: "CONFLICTING", environment: "UNKNOWN" });
    expect(evaluateAccountSafety(input)).toEqual(evaluateAccountSafety(input));
  });
});
