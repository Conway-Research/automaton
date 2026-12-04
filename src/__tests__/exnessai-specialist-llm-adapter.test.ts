import { describe, expect, it } from "vitest";
import {
  bridgeScannerOutput,
  type ScannerBridgeCandidate,
} from "../research-contract/scanner-bridge.js";
import {
  evaluateCandidateWithSpecialists,
  LLM_SPECIALIST_ROLE_IDS,
  type LlmSpecialistRole,
  type SpecialistInferRole,
  type SpecialistInferenceRequest,
} from "../research-contract/specialist-llm-adapter.js";
import { runReadOnlyResearchCycle } from "../research-contract/research-cycle-runner.js";
import { RESEARCH_ROLE_IDS } from "../research-contract/contract.js";

const NOW_MS = Date.parse("2023-11-14T22:20:00.000Z");

const passingPolicy = {
  evaluate: (tolerance: unknown) => ({
    toleranceStatus: "VALID",
    state: "PASS",
    toleranceValue: tolerance,
  }),
};

function scannerCandidate(
  overrides: Record<string, unknown> = {},
): ScannerBridgeCandidate {
  const result = bridgeScannerOutput({
    status: "CANDIDATES",
    strategy_version: "step6-v1",
    candidates: [
      {
        instrument_id: "GOLD",
        broker_symbol: "XAUUSD",
        direction: "BUY",
        score: 0.82,
        tick_timestamp_utc: new Date(NOW_MS - 1_000).toISOString(),
        candle_timestamp_utc: new Date(NOW_MS - 60_000).toISOString(),
        bid: 1_999.5,
        ask: 2_000.5,
        spread: 1,
        configured_spread_limit: 2,
        data_quality_status: "valid",
        strategy_version: "step6-v1",
        reason_codes: ["trend", "momentum"],
        ...overrides,
      },
    ],
  }, {
    nowMs: NOW_MS,
    freshness: { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 120_000 },
  });

  if (!result.ok) throw new Error(result.detail);
  return result.candidates[0]!;
}

function baseResponse(
  role: LlmSpecialistRole,
  candidate: ScannerBridgeCandidate,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const c = candidate.candidate;
  const identity = {
    role,
    candidateId: c.candidateId,
    instrumentId: c.instrumentId,
    brokerSymbol: c.brokerSymbol,
    direction: c.direction,
  };
  const stopLoss = c.direction === "BUY" ? c.entryPrice - 10 : c.entryPrice + 10;
  const targetPrice = c.direction === "BUY" ? c.entryPrice + 30 : c.entryPrice - 30;

  switch (role) {
    case "research.timing":
      return {
        ...identity,
        structureGate: "PASS",
        structureScore: 4,
        confirmationGate: "PASS",
        confirmationScore: 4,
        entryGate: "PASS",
        entryScore: 4,
        evidenceIds: [`${role}:evidence`],
        ...overrides,
      };
    case "research.strategy":
      return {
        ...identity,
        strategyGate: "PASS",
        strategyScore: 4,
        evidenceIds: [`${role}:evidence`],
        ...overrides,
      };
    case "research.news_macro":
      return {
        ...identity,
        eventRiskGate: "PASS",
        eventRiskScore: 4,
        evidenceIds: [`${role}:evidence`],
        ...overrides,
      };
    case "research.risk_portfolio":
      return {
        ...identity,
        stopLoss,
        targetPrice,
        rewardRisk: 3,
        plannedRiskCents: 100,
        stopAndRRGate: "PASS",
        stopAndRRScore: 4,
        conflictTolerance: { dimension: "atr", unit: "points", value: 1.5 },
        conflictObservation: { atr: 1.5 },
        portfolioVerification: "BROKER_VERIFIED",
        veto: false,
        vetoReason: null,
        evidenceIds: [`${role}:evidence`],
        ...overrides,
      };
    case "research.master_synth":
      return {
        ...identity,
        synthesisConfirmed: true,
        evidenceIds: [`${role}:evidence`],
        ...overrides,
      };
  }
}

interface InferHarness {
  readonly calls: SpecialistInferenceRequest[];
  readonly inferRole: SpecialistInferRole;
}

function inferHarness(
  candidate: ScannerBridgeCandidate,
  custom: Partial<Record<LlmSpecialistRole, (request: SpecialistInferenceRequest) => string | Promise<string>>> = {},
): InferHarness {
  const calls: SpecialistInferenceRequest[] = [];
  const inferRole: SpecialistInferRole = async (request) => {
    calls.push(request);
    const customResponse = custom[request.role];
    if (customResponse !== undefined) return customResponse(request);

    const text = JSON.stringify(baseResponse(request.role, candidate));
    return request.role === "research.timing"
      ? `\`\`\`json\n${text}\n\`\`\``
      : text;
  };
  return { calls, inferRole };
}

function runCycle(bundle: unknown) {
  return runReadOnlyResearchCycle({
    bundles: [bundle],
    observation: {
      consistency: "CONSISTENT",
      environment: "DEMO",
      openPositions: 0,
      pendingEntryOrders: 0,
    },
    conflictTolerancePolicy: passingPolicy,
    runId: "step6-adapter-cycle",
    clockMs: NOW_MS,
  });
}

describe("ExnessAI Phase 6 specialist LLM adapter", () => {
  it("assembles six valid role responses into a REVIEW_ONLY cycle", async () => {
    const candidate = scannerCandidate();
    const harness = inferHarness(candidate);

    const result = await evaluateCandidateWithSpecialists({
      candidate,
      marketContext: {
        timeframe: "M15",
        trend: "up",
        atr: 1.5,
        session: "london",
      },
      inferRole: harness.inferRole,
      maxResponseBytes: 4_096,
      timeoutMs: 1_000,
    });

    expect(result.inputValid).toBe(true);
    expect(result.bundle).not.toBeNull();
    expect(result.reasonCodes).toEqual([]);
    expect(result.diagnostics.every((diagnostic) => diagnostic.ok)).toBe(true);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);

    const bundle = result.bundle as Record<string, unknown>;
    expect(Object.keys(bundle).sort()).toEqual([...RESEARCH_ROLE_IDS].sort());
    expect(LLM_SPECIALIST_ROLE_IDS).toHaveLength(5);

    const scannerReport = bundle["research.market_scanner"] as Record<string, unknown>;
    expect(scannerReport.role).toBe("research.market_scanner");
    expect(scannerReport.candidateId).toBe(candidate.candidate.candidateId);
    expect(scannerReport.entryPrice).toBe(candidate.candidate.entryPrice);
    expect(scannerReport.dataQualityGate).toBe("PASS");
    expect(scannerReport.dataQualityScore).toBe(4);

    const riskReport = bundle["research.risk_portfolio"] as Record<string, unknown>;
    expect(riskReport.stopAndRRGate).toBe("PASS");
    expect(riskReport.stopAndRRScore).toBe(4);
    expect(riskReport.plannedRiskCents).toBe(100);

    const timingReport = bundle["research.timing"] as Record<string, unknown>;
    expect(timingReport.structureGate).toBe("PASS");
    expect(timingReport.structureScore).toBe(4);

    expect(harness.calls.map((request) => request.role).sort())
      .toEqual([...LLM_SPECIALIST_ROLE_IDS].sort());
    const timingCall = harness.calls.find((request) => request.role === "research.timing")!;
    expect(timingCall.systemPrompt).toContain("research.timing");
    expect(timingCall.systemPrompt).toContain("structureGate");
    expect(timingCall.systemPrompt).toContain("confirmationGate");
    expect(timingCall.systemPrompt).toContain("entryGate");
    expect(timingCall.userPrompt).toContain(candidate.candidate.candidateId);
    expect(timingCall.userPrompt).toContain("untrusted data");
    expect(timingCall.maxResponseBytes).toBe(4_096);
    expect(timingCall.timeoutMs).toBe(1_000);

    const strategyCall = harness.calls.find((request) => request.role === "research.strategy")!;
    expect(strategyCall.systemPrompt).not.toContain("structureGate");
    expect(strategyCall.systemPrompt).toContain("strategyGate");

    const cycle = runCycle(result.bundle);
    expect(cycle.reviewStatus).toBe("RECOMMEND_REVIEW");
    expect(cycle.decision.decision).toBe("REVIEW_ONLY");
    expect(cycle.summary.candidateId).toBe(candidate.candidate.candidateId);
    expect(cycle.summary.brokerSymbol).toBe("XAUUSD");
    expect(cycle.summary.direction).toBe("BUY");
    expect(cycle.decision.authorizesExecution).toBe(false);
    expect(cycle.decision.executionPermitted).toBe(false);
    expect(cycle.authorizesExecution).toBe(false);
    expect(cycle.executionPermitted).toBe(false);
  });

  it("fails the timing role closed on malformed JSON and returns NO_SELECTION", async () => {
    const candidate = scannerCandidate();
    const harness = inferHarness(candidate, {
      "research.timing": () => "{ this is not valid json",
    });

    const result = await evaluateCandidateWithSpecialists({
      candidate,
      marketContext: { timeframe: "M15" },
      inferRole: harness.inferRole,
      maxResponseBytes: 4_096,
      timeoutMs: 1_000,
    });

    expect(result.inputValid).toBe(true);
    expect(result.reasonCodes).toContain("LLM_ROLE_INVALID_JSON");
    const timingDiagnostic = result.diagnostics.find(
      (diagnostic) => diagnostic.role === "research.timing",
    );
    expect(timingDiagnostic?.ok).toBe(false);
    expect(timingDiagnostic?.reasonCode).toBe("LLM_ROLE_INVALID_JSON");

    const timingReport = (result.bundle as Record<string, unknown>)["research.timing"] as Record<string, unknown>;
    expect(timingReport.structureGate).toBe("UNKNOWN");
    expect(timingReport.structureScore).toBe(0);
    expect(timingReport.confirmationGate).toBe("UNKNOWN");
    expect(timingReport.entryGate).toBe("UNKNOWN");
    expect(timingReport.entryScore).toBe(0);

    const cycle = runCycle(result.bundle);
    expect(cycle.decision.decision).toBe("NO_SELECTION");
    expect(cycle.authorizesExecution).toBe(false);
    expect(cycle.executionPermitted).toBe(false);
  });

  it("fails a role closed when the response contains an unexpected extra key", async () => {
    const candidate = scannerCandidate();
    const harness = inferHarness(candidate, {
      "research.strategy": () => JSON.stringify({
        ...baseResponse("research.strategy", candidate),
        authorizesExecution: true,
      }),
    });

    const result = await evaluateCandidateWithSpecialists({
      candidate,
      marketContext: { timeframe: "M15" },
      inferRole: harness.inferRole,
    });

    expect(result.inputValid).toBe(true);
    expect(result.reasonCodes).toContain("LLM_ROLE_SCHEMA_INVALID");
    const strategyDiagnostic = result.diagnostics.find(
      (diagnostic) => diagnostic.role === "research.strategy",
    );
    expect(strategyDiagnostic?.reasonCode).toBe("LLM_ROLE_SCHEMA_INVALID");

    const strategyReport = (result.bundle as Record<string, unknown>)["research.strategy"] as Record<string, unknown>;
    expect(strategyReport.strategyGate).toBe("UNKNOWN");
    expect(strategyReport.strategyScore).toBe(0);
    expect(strategyReport.authorizesExecution).toBeUndefined();

    const cycle = runCycle(result.bundle);
    expect(cycle.decision.decision).toBe("NO_SELECTION");
    expect(cycle.authorizesExecution).toBe(false);
    expect(cycle.executionPermitted).toBe(false);
  });

  it("fails closed on timeout and inference rejection without throwing", async () => {
    const candidate = scannerCandidate();
    const harness = inferHarness(candidate, {
      "research.timing": () => new Promise<string>(() => {
        // Intentionally never resolves; the adapter must time out.
      }),
      "research.strategy": () => {
        throw new Error("simulated inference failure");
      },
    });

    const result = await evaluateCandidateWithSpecialists({
      candidate,
      marketContext: { timeframe: "M15" },
      inferRole: harness.inferRole,
      timeoutMs: 25,
    });

    expect(result.inputValid).toBe(true);
    expect(result.reasonCodes).toContain("LLM_ROLE_TIMEOUT");
    expect(result.reasonCodes).toContain("LLM_ROLE_INFERENCE_FAILED");

    const timingDiagnostic = result.diagnostics.find(
      (diagnostic) => diagnostic.role === "research.timing",
    );
    expect(timingDiagnostic?.reasonCode).toBe("LLM_ROLE_TIMEOUT");
    const strategyDiagnostic = result.diagnostics.find(
      (diagnostic) => diagnostic.role === "research.strategy",
    );
    expect(strategyDiagnostic?.reasonCode).toBe("LLM_ROLE_INFERENCE_FAILED");

    const bundle = result.bundle as Record<string, unknown>;
    expect((bundle["research.timing"] as Record<string, unknown>).structureGate).toBe("UNKNOWN");
    expect((bundle["research.strategy"] as Record<string, unknown>).strategyGate).toBe("UNKNOWN");

    const cycle = runCycle(result.bundle);
    expect(cycle.decision.decision).toBe("NO_SELECTION");
    expect(cycle.authorizesExecution).toBe(false);
    expect(cycle.executionPermitted).toBe(false);
  });

  it("honors an LLM Risk Guardian veto and never authorizes a trade", async () => {
    const candidate = scannerCandidate();
    const harness = inferHarness(candidate, {
      "research.risk_portfolio": () => JSON.stringify(baseResponse(
        "research.risk_portfolio",
        candidate,
        {
          stopAndRRGate: "FAIL",
          stopAndRRScore: 0,
          veto: true,
          vetoReason: "LLM_RISK_VETO",
        },
      )),
    });

    const result = await evaluateCandidateWithSpecialists({
      candidate,
      marketContext: { timeframe: "M15", newsRisk: "high" },
      inferRole: harness.inferRole,
    });

    expect(result.inputValid).toBe(true);
    expect(result.reasonCodes).toEqual([]);
    const riskReport = (result.bundle as Record<string, unknown>)["research.risk_portfolio"] as Record<string, unknown>;
    expect(riskReport.stopAndRRGate).toBe("FAIL");
    expect(riskReport.stopAndRRScore).toBe(0);
    expect(riskReport.veto).toBe(true);
    expect(riskReport.vetoReason).toBe("LLM_RISK_VETO");

    const cycle = runCycle(result.bundle);
    expect(cycle.decision.decision).toBe("NO_SELECTION");
    expect(cycle.rejectionCodes).toContain("SPECIALIST_RISK_VETO");
    expect(cycle.decision.authorizesExecution).toBe(false);
    expect(cycle.decision.executionPermitted).toBe(false);
    expect(cycle.authorizesExecution).toBe(false);
    expect(cycle.executionPermitted).toBe(false);
  });
});
