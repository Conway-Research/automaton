import { describe, expect, it } from "vitest";
import { MAX_JSON_STRING_LENGTH } from "../research-contract/validation.js";
import { evaluateCandidateDecision } from "../exnessai-coordinator/decision.js";

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consistency: "CONSISTENT",
    environment: "DEMO",
    openPositions: 0,
    pendingEntryOrders: 0,
    ...overrides,
  };
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidateId: "candidate-1",
    reviewStatus: "RECOMMEND_REVIEW",
    observation: observation(),
    ...overrides,
  };
}

describe("Phase 3.1 candidate-decision binder", () => {
  it("returns REVIEW_ONLY for a recommended candidate with no declared account block", () => {
    const result = evaluateCandidateDecision(request());
    expect(result.candidateId).toBe("candidate-1");
    expect(result.declaredReviewStatus).toBe("RECOMMEND_REVIEW");
    expect(result.decision).toBe("REVIEW_ONLY");
    expect(result.reasons).toEqual([]);
  });

  it("never authorizes execution and always requires human approval", () => {
    for (const reviewStatus of ["RECOMMEND_REVIEW", "NO_TRADE", "NOT_EVALUATED"]) {
      const result = evaluateCandidateDecision(request({ reviewStatus }));
      expect(result.authorizesExecution).toBe(false);
      expect(result.authorization).toBe("NOT_ISSUED");
      expect(result.requiresHumanApproval).toBe(true);
      expect(result.monetaryRiskVerified).toBe(false);
      expect(result.policyAuthenticated).toBe(false);
      expect(result.accountSafety.accountVerification).toBe("NOT_ESTABLISHED");
      expect(result.accountSafety.authorizesExecution).toBe(false);
      expect(result.limitations).toEqual([
        "ACCOUNT_VERIFICATION_NOT_ESTABLISHED",
        "MONETARY_RISK_NOT_VERIFIED",
        "POLICY_NOT_AUTHENTICATED",
        "EXECUTION_NOT_AUTHORIZED",
      ]);
    }
  });

  it("returns NO_SELECTION for non-recommended candidate labels", () => {
    for (const reviewStatus of ["NO_TRADE", "NOT_EVALUATED"]) {
      const result = evaluateCandidateDecision(request({ reviewStatus }));
      expect(result.decision).toBe("NO_SELECTION");
      expect(result.reasons).toEqual(["CANDIDATE_NOT_RECOMMENDED"]);
    }
  });

  it("gives account-wide blocking precedence over the candidate review label", () => {
    const result = evaluateCandidateDecision(
      request({ reviewStatus: "RECOMMEND_REVIEW", observation: observation({ openPositions: 1 }) }),
    );
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual(["POSITION_LIMIT_REACHED"]);
  });

  it("blocks when the declared evidence is stale even for a recommended candidate", () => {
    const result = evaluateCandidateDecision(
      request({ observation: observation({ consistency: "STALE" }) }),
    );
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual(["ACCOUNT_EVIDENCE_STALE"]);
  });

  it("blocks when a pending entry order is declared", () => {
    const result = evaluateCandidateDecision(
      request({ observation: observation({ pendingEntryOrders: 1 }) }),
    );
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual(["PENDING_ENTRY_ORDER_PRESENT"]);
  });

  it("fails closed for malformed request shapes without throwing", () => {
    for (const value of [null, undefined, [], "request", 1, true]) {
      const result = evaluateCandidateDecision(value);
      expect(result.candidateId).toBe("unknown");
      expect(result.declaredReviewStatus).toBe("NOT_EVALUATED");
      expect(result.decision).toBe("BLOCKED");
      expect(result.reasons).toEqual([
        "CANDIDATE_REQUEST_INVALID",
        "ACCOUNT_OBSERVATION_INVALID",
      ]);
      expect(result.authorizesExecution).toBe(false);
    }
  });

  it("rejects extra keys, missing keys, class instances, and accessors", () => {
    expect(evaluateCandidateDecision(request({ extra: true })).decision).toBe("BLOCKED");

    const missing = request();
    delete missing.observation;
    expect(evaluateCandidateDecision(missing).decision).toBe("BLOCKED");

    class Request {
      readonly candidateId = "candidate-1";
      readonly reviewStatus = "RECOMMEND_REVIEW";
      readonly observation = observation();
    }
    expect(evaluateCandidateDecision(new Request()).decision).toBe("BLOCKED");

    const accessor = Object.defineProperty(
      { reviewStatus: "RECOMMEND_REVIEW", observation: observation() },
      "candidateId",
      { enumerable: true, configurable: true, get: () => "candidate-1" },
    );
    expect(evaluateCandidateDecision(accessor).decision).toBe("BLOCKED");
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
    expect(evaluateCandidateDecision(hostile).decision).toBe("BLOCKED");
  });

  it("does not consult a request proxy get trap when descriptors are readable", () => {
    const hostile = new Proxy(request(), {
      get() {
        throw new Error("hostile get trap must not be used");
      },
    });
    expect(() => evaluateCandidateDecision(hostile)).not.toThrow();
    const result = evaluateCandidateDecision(hostile);
    expect(result.candidateId).toBe("candidate-1");
    expect(result.declaredReviewStatus).toBe("RECOMMEND_REVIEW");
    expect(result.decision).toBe("REVIEW_ONLY");
    expect(result.authorizesExecution).toBe(false);
    expect(result.authorization).toBe("NOT_ISSUED");
    expect(result.requiresHumanApproval).toBe(true);
  });

  it("fails closed when request inspection traps throw", () => {
    const hostileRequests: unknown[] = [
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
        ownKeys: () => ["candidateId", "reviewStatus", "observation"],
        getOwnPropertyDescriptor() {
          throw new Error("hostile getOwnPropertyDescriptor");
        },
      }),
    ];

    for (const hostile of hostileRequests) {
      expect(() => evaluateCandidateDecision(hostile)).not.toThrow();
      const result = evaluateCandidateDecision(hostile);
      expect(result.decision).toBe("BLOCKED");
      expect(result.reasons).toEqual([
        "CANDIDATE_REQUEST_INVALID",
        "ACCOUNT_OBSERVATION_INVALID",
      ]);
      expect(result.authorizesExecution).toBe(false);
      expect(result.authorization).toBe("NOT_ISSUED");
    }
  });

  it("fails closed for a revoked request proxy without throwing", () => {
    const revocable = Proxy.revocable(request(), {});
    revocable.revoke();
    expect(() => evaluateCandidateDecision(revocable.proxy)).not.toThrow();
    const result = evaluateCandidateDecision(revocable.proxy);
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "CANDIDATE_REQUEST_INVALID",
      "ACCOUNT_OBSERVATION_INVALID",
    ]);
  });

  it("rejects a non-enumerable extra request property", () => {
    const input = request();
    Object.defineProperty(input, "hidden", {
      value: true,
      enumerable: false,
      configurable: true,
    });
    const result = evaluateCandidateDecision(input);
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "CANDIDATE_REQUEST_INVALID",
      "ACCOUNT_OBSERVATION_INVALID",
    ]);
  });

  it("rejects a symbol request property", () => {
    const input = request();
    Object.defineProperty(input, Symbol("hidden"), {
      value: true,
      enumerable: true,
      configurable: true,
    });
    expect(evaluateCandidateDecision(input).decision).toBe("BLOCKED");
  });

  it("rejects an ordinary request accessor without invoking its getter", () => {
    let invoked = false;
    const accessor = Object.defineProperty(
      { reviewStatus: "RECOMMEND_REVIEW", observation: observation() },
      "candidateId",
      {
        enumerable: true,
        configurable: true,
        get: () => {
          invoked = true;
          return "candidate-1";
        },
      },
    );
    const result = evaluateCandidateDecision(accessor);
    expect(invoked).toBe(false);
    expect(result.decision).toBe("BLOCKED");
    expect(result.authorizesExecution).toBe(false);
    expect(result.authorization).toBe("NOT_ISSUED");
  });

  it("never authorizes or escapes through malformed inspection inputs", () => {
    const revocable = Proxy.revocable(request(), {});
    revocable.revoke();
    const malformed: unknown[] = [
      revocable.proxy,
      new Proxy({}, {
        ownKeys() {
          throw new Error("hostile ownKeys");
        },
      }),
      new Proxy(request(), {
        get() {
          throw new Error("hostile get");
        },
      }),
    ];

    for (const input of malformed) {
      expect(() => evaluateCandidateDecision(input)).not.toThrow();
      const result = evaluateCandidateDecision(input);
      expect(result.authorizesExecution).toBe(false);
      expect(result.authorization).toBe("NOT_ISSUED");
      expect(result.requiresHumanApproval).toBe(true);
      expect(result.monetaryRiskVerified).toBe(false);
      expect(result.policyAuthenticated).toBe(false);
      expect(["BLOCKED", "NO_SELECTION", "REVIEW_ONLY"]).toContain(result.decision);
    }
  });

  it("validates the candidate reference as a non-empty bounded string", () => {
    for (const candidateId of ["", 1, null, true, {}, "a".repeat(MAX_JSON_STRING_LENGTH + 1)]) {
      const result = evaluateCandidateDecision(request({ candidateId }));
      expect(result.decision).toBe("BLOCKED");
      expect(result.reasons).toContain("CANDIDATE_REQUEST_INVALID");
      expect(result.candidateId).toBe("unknown");
    }
  });

  it("accepts a candidate reference at the existing upper bound", () => {
    const candidateId = "a".repeat(MAX_JSON_STRING_LENGTH);
    const result = evaluateCandidateDecision(request({ candidateId }));
    expect(result.candidateId).toBe(candidateId);
    expect(result.decision).toBe("REVIEW_ONLY");
  });

  it("rejects an unapproved review status", () => {
    for (const reviewStatus of ["ACTIONABLE", "PASS", "", null, 1]) {
      const result = evaluateCandidateDecision(request({ reviewStatus }));
      expect(result.decision).toBe("BLOCKED");
      expect(result.reasons).toContain("CANDIDATE_REQUEST_INVALID");
      expect(result.declaredReviewStatus).toBe("NOT_EVALUATED");
    }
  });

  it("uses account blocking even when the decision request is otherwise malformed", () => {
    const result = evaluateCandidateDecision(
      request({
        candidateId: "",
        observation: observation({ consistency: "STALE", environment: "LIVE" }),
      }),
    );
    expect(result.decision).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "CANDIDATE_REQUEST_INVALID",
      "ACCOUNT_EVIDENCE_STALE",
      "ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED",
    ]);
  });

  it("freezes the result and nested structures, and does not mutate input", () => {
    const input = request();
    const copy = { ...input, observation: { ...(input.observation as Record<string, unknown>) } };
    const result = evaluateCandidateDecision(input);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.reasons)).toBe(true);
    expect(Object.isFrozen(result.limitations)).toBe(true);
    expect(Object.isFrozen(result.accountSafety)).toBe(true);
    expect(Object.isFrozen(result.accountSafety.blocking)).toBe(true);
    expect(input).toEqual(copy);
  });

  it("is deterministic across repeated calls", () => {
    const input = request({ observation: observation({ consistency: "CONFLICTING" }) });
    expect(evaluateCandidateDecision(input)).toEqual(evaluateCandidateDecision(input));
  });

  it("never produces an ACTIONABLE decision or authority-producing output", () => {
    const results = [
      evaluateCandidateDecision(request()),
      evaluateCandidateDecision(request({ reviewStatus: "NO_TRADE" })),
      evaluateCandidateDecision(request({ observation: observation({ openPositions: 1 }) })),
      evaluateCandidateDecision(null),
    ];
    for (const result of results) {
      expect(result.decision).not.toBe("ACTIONABLE_RESEARCH_CANDIDATE");
      expect(JSON.stringify(result)).not.toContain("ACTIONABLE");
      expect(JSON.stringify(result)).not.toContain('"authorization":"AUTHORIZED"');
      expect(result.authorization).toBe("NOT_ISSUED");
      expect(result.authorizesExecution).toBe(false);
    }
  });
});
