import { describe, expect, it } from "vitest";
import { HarnessRegistry } from "../agent/harness-registry.js";
import { RESEARCH_ROLE_DEFINITIONS, type ResearchCandidateInput, type ResearchScorecard } from "../research-contract/contract.js";
import * as scoring from "../research-contract/scoring.js";
import { compareCandidates, computeTotalScore } from "../research-contract/scoring.js";
import {
  evaluateCandidateRun,
  riskReasonForRejection,
  validateInstrumentSelections,
  validateResearchCandidate,
} from "../research-contract/validation.js";

const allPass = {
  structure: "PASS", strategy: "PASS", confirmation: "PASS", entry: "PASS",
  stopAndRR: "PASS", eventRisk: "PASS", dataQuality: "PASS", conflictTolerance: "PASS",
} as const;
const high: ResearchScorecard = {
  structure: 4, strategy: 4, confirmation: 4, entry: 4,
  stopAndRR: 4, eventRisk: 4, dataQuality: 4,
};
// Test fixture only. No numeric RCT-1 tolerance is approved or proposed.
const testTolerance = Object.freeze({ dimension: "test_fixture", unit: "test_fixture", value: 1 });
const passingPolicy = {
  evaluate: (tolerance: unknown) => ({ toleranceStatus: "VALID", state: "PASS", toleranceValue: tolerance }),
};
function candidate(overrides: Partial<ResearchCandidateInput> = {}): ResearchCandidateInput {
  return {
    candidateId: "candidate-a", instrumentId: "GOLD", brokerSymbol: "XAUUSD",
    explicitlySelected: false, direction: "BUY", entryPrice: 100, stopLoss: 99,
    targetPrice: 102, rewardRisk: 2, plannedRiskCents: 100, scorecard: high,
    gates: allPass, conflictTolerance: testTolerance, conflictObservation: { source: "test" },
    portfolioVerification: "BROKER_VERIFIED", evidenceIds: ["evidence-a"],
    ...overrides,
  };
}

describe("ExnessAI Phase 3.0 research invariants", () => {
  it("keeps every caller-asserted portfolio state from producing ACTIONABLE", () => {
    // Caller-supplied portfolio state is not independent verification, and
    // evaluateCandidateRun is the only producer of candidate tiers.
    const asserted = evaluateCandidateRun([candidate()], passingPolicy);
    expect(asserted.decision).toBe("NO_TRADE");
    expect(asserted.candidates[0]?.tier).toBe("WATCHLIST");
    for (const portfolioVerification of ["BROKER_VERIFIED", "OPERATOR_DECLARED", "UNKNOWN"] as const) {
      const run = evaluateCandidateRun([candidate({ portfolioVerification })], passingPolicy);
      expect(run.decision).toBe("NO_TRADE");
      expect(run.candidates[0]?.tier).toBe("WATCHLIST");
      expect(run.reasonCodes).toEqual(["R_PORTFOLIO_UNVERIFIED"]);
    }

    const requirementCases: Array<[Partial<ResearchCandidateInput>, string]> = [
      [{ targetPrice: null }, "R_TARGET_REQUIRED"],
      [{ stopLoss: null }, "R_STOP_REQUIRED"],
      [{ rewardRisk: 1.49 }, "R_REWARD_RISK_TOO_LOW"],
      // Valid prices and RR (2.0); the only remaining failure is that the
      // caller-asserted broker portfolio state is not independent verification.
      [{ targetPrice: 102 }, "R_PORTFOLIO_UNVERIFIED"],
    ];
    for (const [overrides, expectedCode] of requirementCases) {
      const run = evaluateCandidateRun([candidate(overrides)], passingPolicy);
      expect(run.decision).toBe("NO_TRADE");
      expect(run.reasonCodes).toEqual([expectedCode]);
      expect(run.candidates.every((item) => item.tier === "WATCHLIST")).toBe(true);
    }

    const overLimit = evaluateCandidateRun([candidate({ plannedRiskCents: 201 })], passingPolicy);
    expect(overLimit.candidates).toHaveLength(0);
    expect(overLimit.rejected[0]?.reasonCode).toBe("R_PLANNED_RISK_LIMIT");

    const failedGate = evaluateCandidateRun([candidate({ gates: { ...allPass, entry: "FAIL" } })], passingPolicy);
    expect(failedGate.candidates).toHaveLength(0);
    expect(failedGate.rejected[0]?.reasonCode).toBe("R_GATE_FAILED");
  });

  it("does not export a direct actionability helper", () => {
    // M-2: actionability is internal to the run evaluator. No public helper may
    // let a caller assert first rank, provenance, or actionable status.
    expect(Object.hasOwn(scoring, "canBeActionable")).toBe(false);
  });

  it("preserves every actionable failure without letting portfolio provenance hide evidence", () => {
    const both = evaluateCandidateRun([
      candidate({ evidenceIds: [], portfolioVerification: "UNKNOWN" }),
    ], passingPolicy);
    // The primary compatibility reason remains the portfolio failure.
    expect(both.reasonCodes).toEqual(["R_PORTFOLIO_UNVERIFIED"]);
    expect(both.actionableFailures).toEqual(["R_EVIDENCE_MISSING", "R_PORTFOLIO_UNVERIFIED"]);

    const portfolioOnly = evaluateCandidateRun([candidate()], passingPolicy);
    expect(portfolioOnly.actionableFailures).toEqual(["R_PORTFOLIO_UNVERIFIED"]);

    const noSurvivors = evaluateCandidateRun([], passingPolicy);
    expect(noSurvivors.reasonCodes).toEqual(["R_NO_GATE_SURVIVORS"]);
    expect(noSurvivors.actionableFailures).toEqual([]);
  });

  it("rejects a non-finite computed reward/risk instead of promoting it", () => {
    // Finite prices can still overflow the reward/risk ratio to Infinity.
    const run = evaluateCandidateRun([candidate({
      entryPrice: 1e-323,
      stopLoss: 5e-324,
      targetPrice: 1e308,
      rewardRisk: 2,
    })], passingPolicy);
    expect(run.decision).toBe("NO_TRADE");
    expect(run.reasonCodes).toEqual(["R_REWARD_RISK_TOO_LOW"]);
    expect(run.actionableFailures).toContain("R_REWARD_RISK_TOO_LOW");
    expect(run.candidates[0]?.tier).toBe("WATCHLIST");
  });

  it("does not let a gate-failed higher-ranked candidate reserve rank", () => {
    const higher = candidate({
      candidateId: "higher",
      gates: { ...allPass, entry: "FAIL" },
    });
    const lower = candidate({
      candidateId: "lower", instrumentId: "SILVER", brokerSymbol: "XAGUSD",
      scorecard: { ...high, stopAndRR: 3 },
    });
    const run = evaluateCandidateRun([higher, lower], passingPolicy);
    expect(run.rejected.find((item) => item.candidateId === "higher")?.reasonCode).toBe("R_GATE_FAILED");
    expect(run.candidates).toHaveLength(1);
    expect(run.candidates[0]?.candidateId).toBe("lower");
    expect(run.candidates[0]?.tier).toBe("WATCHLIST");
    expect(run.reasonCodes).not.toContain("R_NOT_FIRST_RANK");
    expect(run.reasonCodes).toEqual(["R_PORTFOLIO_UNVERIFIED"]);
  });

  it("keeps run decisions separate from candidate tiers and never emits multiple actionable candidates", () => {
    const first = candidate({ candidateId: "a" });
    const second = candidate({ candidateId: "b", instrumentId: "SILVER", brokerSymbol: "XAGUSD" });
    const low = candidate({
      candidateId: "low", scorecard: { structure: 2, strategy: 2, confirmation: 2, entry: 2, stopAndRR: 2, eventRisk: 2, dataQuality: 2 },
    });
    const run = evaluateCandidateRun([second, low, first], passingPolicy);
    // ACTIONABLE is unreachable without independently trusted verification.
    expect(run.decision).toBe("NO_TRADE");
    expect(run.candidates.filter((item) => item.tier === "ACTIONABLE_RESEARCH_CANDIDATE")).toHaveLength(0);
    expect(run.candidates.every((item) => item.tier === "WATCHLIST")).toBe(true);
    expect(run.candidates[0]?.candidateId).toBe("a");
    expect(run.candidates.find((item) => item.candidateId === "low")?.tier).toBe("WATCHLIST");

    const watchOnly = evaluateCandidateRun([candidate({ portfolioVerification: "OPERATOR_DECLARED" })], passingPolicy);
    expect(watchOnly.decision).toBe("NO_TRADE");
    expect(watchOnly.candidates[0]?.tier).toBe("WATCHLIST");
    expect(watchOnly.reasonCodes).not.toContain("R_LOW_SCORE");
  });

  it("uses the exact deterministic tie-break order", () => {
    const base = candidate();
    expect(compareCandidates(
      candidate({ scorecard: { ...high, stopAndRR: 4 } }),
      candidate({ scorecard: { ...high, stopAndRR: 3 } }),
    )).toBeLessThan(0);
    expect(compareCandidates(
      candidate({ scorecard: { ...high, dataQuality: 4 } }),
      candidate({ scorecard: { ...high, dataQuality: 3 } }),
    )).toBeLessThan(0);
    expect(compareCandidates(candidate({ plannedRiskCents: 100 }), candidate({ plannedRiskCents: 101 }))).toBeLessThan(0);
    expect(compareCandidates(candidate({ instrumentId: "GOLD" }), candidate({ instrumentId: "SILVER", brokerSymbol: "XAGUSD" }))).toBeLessThan(0);
    expect(compareCandidates(candidate({ candidateId: "a" }), candidate({ candidateId: "b" }))).toBeLessThan(0);
    expect(compareCandidates(base, base)).toBe(0);
  });

  it("reports UNKNOWN conflict tolerance as a failed mandatory gate", () => {
    const run = evaluateCandidateRun([candidate({ gates: allPass })], {
      evaluate: () => ({ toleranceStatus: "INVALID", state: "PASS", toleranceValue: testTolerance }),
    });
    expect(run.decision).toBe("NO_TRADE");
    expect(run.reasonCodes).not.toContain("R_LOW_SCORE");
    expect(run.rejected[0]?.reasonCode).toBe("R_CONFLICT_UNKNOWN");
    expect(run.candidates).toHaveLength(0);

    // A caller-asserted gate PASS cannot substitute for an injected policy.
    const noPolicy = evaluateCandidateRun([candidate({ gates: allPass })], undefined);
    expect(noPolicy.decision).toBe("NO_TRADE");
    expect(noPolicy.rejected[0]?.reasonCode).toBe("R_CONFLICT_UNKNOWN");
    expect(noPolicy.candidates).toHaveLength(0);

    // A status-only PASS cannot substitute for a validated value.
    const statusOnly = evaluateCandidateRun([candidate()], {
      evaluate: () => ({ toleranceStatus: "VALID", state: "PASS" }),
    });
    expect(statusOnly.decision).toBe("NO_TRADE");
    expect(statusOnly.rejected[0]?.reasonCode).toBe("R_CONFLICT_UNKNOWN");
    expect(statusOnly.candidates).toHaveLength(0);
  });

  it("exercises every approved rejection-code bridge through validator behavior", () => {
    const selection = validateInstrumentSelections([
      { instrumentId: "EURUSD", brokerSymbol: "US100", explicitlySelected: true },
    ]);
    expect(selection).toMatchObject({ valid: false, reasonCode: "R_INSTRUMENT_NOT_ALLOWED" });
    if (!selection.valid) expect(riskReasonForRejection(selection.reasonCode)).toBe("SYMBOL_NOT_APPROVED");

    const invalidTarget = validateResearchCandidate({ ...candidate(), targetPrice: 0 });
    expect(invalidTarget).toMatchObject({ valid: false, reasonCode: "R_TARGET_INVALID" });
    if (!invalidTarget.valid) expect(riskReasonForRejection(invalidTarget.reasonCode)).toBe("TAKE_PROFIT_INVALID");

    const runCases: Array<[Partial<ResearchCandidateInput>, string, string]> = [
      [{ targetPrice: null }, "R_TARGET_REQUIRED", "TAKE_PROFIT_INVALID"],
      [{ targetPrice: 99 }, "R_TARGET_INVALID", "TAKE_PROFIT_INVALID"],
      [{ stopLoss: null }, "R_STOP_REQUIRED", "STOP_INVALID"],
      [{ stopLoss: 101 }, "R_STOP_INVALID", "STOP_INVALID"],
      [{ plannedRiskCents: 0 }, "R_PLANNED_RISK_INVALID", "RISK_INVALID"],
      [{ portfolioVerification: "UNKNOWN" }, "R_PORTFOLIO_UNVERIFIED", "POSITION_STATE_UNKNOWN"],
    ];
    for (const [overrides, expectedCode, expectedReason] of runCases) {
      const run = evaluateCandidateRun([candidate(overrides)], passingPolicy);
      expect(run.decision).toBe("NO_TRADE");
      expect(run.reasonCodes).toEqual([expectedCode]);
      expect(riskReasonForRejection(run.reasonCodes[0]!)).toBe(expectedReason);
    }

    const assertedBroker = evaluateCandidateRun([candidate()], passingPolicy);
    expect(assertedBroker.decision).toBe("NO_TRADE");
    expect(assertedBroker.reasonCodes).toEqual(["R_PORTFOLIO_UNVERIFIED"]);
    expect(riskReasonForRejection("R_PORTFOLIO_UNVERIFIED")).toBe("POSITION_STATE_UNKNOWN");

    const overLimit = validateResearchCandidate({ ...candidate(), plannedRiskCents: 201 });
    expect(overLimit).toMatchObject({ valid: false, reasonCode: "R_PLANNED_RISK_LIMIT" });
    if (!overLimit.valid) expect(riskReasonForRejection(overLimit.reasonCode)).toBe("RISK_LIMIT_EXCEEDED");
  });

  it("defines roles without runtime registration, tools, or execution authority", () => {
    const registry = new HarnessRegistry();
    const registered = registry.listMappings().map(({ role }) => role);
    expect(registered.some((role) => role.startsWith("research."))).toBe(false);
    expect(RESEARCH_ROLE_DEFINITIONS).toHaveLength(6);
    expect(RESEARCH_ROLE_DEFINITIONS.every((role) => !Object.hasOwn(role, "tools"))).toBe(true);
    expect(RESEARCH_ROLE_DEFINITIONS.some((role) => role.id === "research.master_synth")).toBe(true);
    expect(computeTotalScore(high)).toBe(400);
  });
});

