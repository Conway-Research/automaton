import { describe, expect, it } from "vitest";
import {
  MAX_PLANNED_RISK_CENTS,
  type GateState,
  type MandatoryGateId,
  type ResearchScorecard,
} from "../research-contract/contract.js";
import { computeTotalScore } from "../research-contract/scoring.js";
import {
  MAX_JSON_STRING_LENGTH,
  validateEvidenceJournalRecord,
} from "../research-contract/validation.js";
import {
  buildSpecialistEvidenceJournalRecord,
  formatSpecialistDecisionSummary,
  runSpecialistPipeline,
  type SpecialistPipelineResult,
} from "../research-contract/specialist-pipeline.js";

const ALL_PASS: Record<MandatoryGateId, GateState> = {
  structure: "PASS",
  strategy: "PASS",
  confirmation: "PASS",
  entry: "PASS",
  stopAndRR: "PASS",
  eventRisk: "PASS",
  dataQuality: "PASS",
  conflictTolerance: "PASS",
};

const passingPolicy = {
  evaluate: (tolerance: unknown) => ({
    toleranceStatus: "VALID",
    state: "PASS",
    toleranceValue: tolerance,
  }),
};

const testTolerance = Object.freeze({
  dimension: "test_fixture",
  unit: "test_fixture",
  value: 1,
});

function scorecard(value: number): ResearchScorecard {
  return {
    structure: value,
    strategy: value,
    confirmation: value,
    entry: value,
    stopAndRR: value,
    eventRisk: value,
    dataQuality: value,
  };
}

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consistency: "CONSISTENT",
    environment: "DEMO",
    openPositions: 0,
    pendingEntryOrders: 0,
    ...overrides,
  };
}

type RoleKey =
  | "research.market_scanner"
  | "research.timing"
  | "research.strategy"
  | "research.news_macro"
  | "research.risk_portfolio"
  | "research.master_synth";

interface CandidateSpec {
  readonly candidateId: string;
  readonly instrumentId: "GOLD" | "SILVER" | "EURUSD";
  readonly brokerSymbol: "XAUUSD" | "XAGUSD" | "EURUSD";
  readonly direction: "BUY" | "SELL";
  readonly entryPrice: number;
  readonly stopLoss: number;
  readonly targetPrice: number;
  readonly rewardRisk: number;
  readonly plannedRiskCents: number;
  readonly scores: ResearchScorecard;
  readonly gateOverrides?: Partial<Record<MandatoryGateId, GateState>>;
  readonly riskVeto?: boolean;
  readonly newsBlackout?: boolean;
  readonly masterConfirmed?: boolean;
  readonly omitRole?: RoleKey;
}

function makeBundle(spec: CandidateSpec): Record<string, unknown> {
  const gates = { ...ALL_PASS, ...spec.gateOverrides };
  const evidence = (role: string): string[] => [`${spec.candidateId}:${role}`];
  const bundle: Record<string, unknown> = {
    "research.market_scanner": {
      role: "research.market_scanner",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      entryPrice: spec.entryPrice,
      dataQualityGate: gates.dataQuality,
      dataQualityScore: spec.scores.dataQuality,
      evidenceIds: evidence("scanner"),
    },
    "research.timing": {
      role: "research.timing",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      structureGate: gates.structure,
      structureScore: spec.scores.structure,
      confirmationGate: gates.confirmation,
      confirmationScore: spec.scores.confirmation,
      entryGate: gates.entry,
      entryScore: spec.scores.entry,
      evidenceIds: evidence("timing"),
    },
    "research.strategy": {
      role: "research.strategy",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      strategyGate: gates.strategy,
      strategyScore: spec.scores.strategy,
      evidenceIds: evidence("strategy"),
    },
    "research.news_macro": {
      role: "research.news_macro",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      eventRiskGate: spec.newsBlackout ? "FAIL" : gates.eventRisk,
      eventRiskScore: spec.scores.eventRisk,
      evidenceIds: evidence("news"),
    },
    "research.risk_portfolio": {
      role: "research.risk_portfolio",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      stopLoss: spec.stopLoss,
      targetPrice: spec.targetPrice,
      rewardRisk: spec.rewardRisk,
      plannedRiskCents: spec.plannedRiskCents,
      stopAndRRGate: spec.riskVeto ? "FAIL" : gates.stopAndRR,
      stopAndRRScore: spec.scores.stopAndRR,
      conflictTolerance: testTolerance,
      conflictObservation: { source: "test" },
      portfolioVerification: "BROKER_VERIFIED",
      veto: spec.riskVeto ?? false,
      vetoReason: spec.riskVeto ? "INDEPENDENT_RISK_VETO" : null,
      evidenceIds: evidence("risk"),
    },
    "research.master_synth": {
      role: "research.master_synth",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      synthesisConfirmed: spec.masterConfirmed ?? true,
      evidenceIds: evidence("synth"),
    },
  };
  if (spec.omitRole !== undefined) delete bundle[spec.omitRole];
  return bundle;
}

const goldSpec: CandidateSpec = {
  candidateId: "gold-1",
  instrumentId: "GOLD",
  brokerSymbol: "XAUUSD",
  direction: "BUY",
  entryPrice: 2000,
  stopLoss: 1990,
  targetPrice: 2030,
  rewardRisk: 3,
  plannedRiskCents: 100,
  scores: scorecard(4),
};

const silverSpec: CandidateSpec = {
  candidateId: "silver-1",
  instrumentId: "SILVER",
  brokerSymbol: "XAGUSD",
  direction: "BUY",
  entryPrice: 25,
  stopLoss: 24,
  targetPrice: 28,
  rewardRisk: 3,
  plannedRiskCents: 150,
  scores: scorecard(3),
};

const euroSpec: CandidateSpec = {
  candidateId: "eur-1",
  instrumentId: "EURUSD",
  brokerSymbol: "EURUSD",
  direction: "SELL",
  entryPrice: 1.1,
  stopLoss: 1.11,
  targetPrice: 1.08,
  rewardRisk: 2,
  plannedRiskCents: 200,
  scores: scorecard(2),
};

function run(
  bundles: readonly unknown[],
  options: { observation?: unknown; runId?: string } = {},
): SpecialistPipelineResult {
  return runSpecialistPipeline(bundles, {
    conflictTolerancePolicy: passingPolicy,
    observation: options.observation ?? observation(),
    runId: options.runId,
  });
}

describe("ExnessAI Phase 3B specialist pipeline", () => {
  it("assembles all six roles and ranks XAUUSD above XAGUSD and EURUSD", () => {
    const result = run(
      [makeBundle(goldSpec), makeBundle(silverSpec), makeBundle(euroSpec)],
      { runId: "run-ranking" },
    );

    expect(result.runResult.candidates.map((candidate) => candidate.brokerSymbol))
      .toEqual(["XAUUSD", "XAGUSD", "EURUSD"]);
    expect(result.runResult.candidates.map((candidate) => candidate.tier))
      .toEqual(["WATCHLIST", "WATCHLIST", "WATCHLIST"]);
    expect(result.runResult.decision).toBe("NO_TRADE");
    expect(result.runResult.reasonCodes).toContain("R_PORTFOLIO_UNVERIFIED");

    expect(result.selected?.candidateId).toBe("gold-1");
    expect(result.selected?.brokerSymbol).toBe("XAUUSD");
    expect(result.selected?.totalScore).toBe(400);
    expect(result.selected?.contractActionable).toBe(false);
    expect(result.selected?.researchEligible).toBe(true);
    expect(result.reviewStatus).toBe("RECOMMEND_REVIEW");
    expect(result.decision.decision).toBe("REVIEW_ONLY");
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.authorization).toBe("NOT_ISSUED");

    const summary = formatSpecialistDecisionSummary(result);
    expect(summary.decision).toBe("REVIEW_ONLY");
    expect(summary.candidateId).toBe("gold-1");
    expect(summary.brokerSymbol).toBe("XAUUSD");
    expect(summary.direction).toBe("BUY");
    expect(summary.entryPrice).toBe(2000);
    expect(summary.stopLoss).toBe(1990);
    expect(summary.targetPrice).toBe(2030);
    expect(summary.rewardRisk).toBe(3);
    expect(summary.totalScore).toBe(400);
    expect(summary.evidenceIds).toEqual([
      "gold-1:scanner",
      "gold-1:news",
      "gold-1:strategy",
      "gold-1:timing",
      "gold-1:risk",
      "gold-1:synth",
    ]);
    expect(summary.authorizesExecution).toBe(false);
  });

  it("builds a deterministic audit record for the multi-agent run", () => {
    const result = run([makeBundle(goldSpec)], { runId: "run-journal" });
    const record = buildSpecialistEvidenceJournalRecord({
      result,
      seq: 1,
      prevHash: "0".repeat(64),
      clockMs: 1_700_000_000_000,
    });
    const again = buildSpecialistEvidenceJournalRecord({
      result,
      seq: 1,
      prevHash: "0".repeat(64),
      clockMs: 1_700_000_000_000,
    });

    expect(record).toEqual(again);
    expect(record.seq).toBe(1);
    expect(record.runId).toBe("run-journal");
    expect(record.kind).toBe("RESEARCH_SPECIALIST_PIPELINE");
    expect(record.actor).toBe("research.specialist_pipeline");
    expect(record.recordHash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.prevHash).toBe("0".repeat(64));
    expect(record.payload).toMatchObject({
      decision: "REVIEW_ONLY",
      candidateId: "gold-1",
      authorizesExecution: false,
      authorization: "NOT_ISSUED",
    });
    expect(validateEvidenceJournalRecord(record).valid).toBe(true);
  });

  it("rejects a 380/400 setup when risk_portfolio exercises an independent veto", () => {
    const scores380: ResearchScorecard = {
      structure: 4,
      strategy: 4,
      confirmation: 4,
      entry: 4,
      stopAndRR: 4,
      eventRisk: 2,
      dataQuality: 4,
    };
    const result = run([makeBundle({
      ...goldSpec,
      candidateId: "veto-380",
      scores: scores380,
      riskVeto: true,
    })], { runId: "run-veto" });

    const assembled = result.assemblies[0]?.candidate;
    expect(assembled).not.toBeNull();
    expect(computeTotalScore(assembled!.scorecard)).toBe(380);
    expect(assembled!.gates.stopAndRR).toBe("FAIL");
    expect(result.rejectionCodes).toContain("SPECIALIST_RISK_VETO");
    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.runResult.rejected).toContainEqual({
      candidateId: "veto-380",
      reasonCode: "R_GATE_FAILED",
    });
    expect(result.selected).toBeNull();
    expect(result.reviewStatus).toBe("NO_TRADE");
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("rejects excessive planned risk even when every gate is otherwise PASS", () => {
    const result = run([makeBundle({
      ...goldSpec,
      candidateId: "risk-250",
      plannedRiskCents: MAX_PLANNED_RISK_CENTS + 50,
      riskVeto: true,
    })], { runId: "run-risk-limit" });

    expect(result.rejectionCodes).toContain("SPECIALIST_RISK_VETO");
    expect(result.runResult.rejected.some((entry) => entry.reasonCode === "R_PLANNED_RISK_LIMIT"))
      .toBe(true);
    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("rejects a candidate on a news blackout veto", () => {
    const result = run([makeBundle({
      ...goldSpec,
      candidateId: "news-blackout",
      newsBlackout: true,
    })], { runId: "run-news" });

    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.runResult.rejected).toContainEqual({
      candidateId: "news-blackout",
      reasonCode: "R_GATE_FAILED",
    });
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("fails closed when a specialist role report is missing", () => {
    const result = run([makeBundle({
      ...goldSpec,
      candidateId: "missing-timing",
      omitRole: "research.timing",
    })], { runId: "run-missing" });

    expect(result.rejectionCodes).toContain("SPECIALIST_ROLE_MISSING");
    const assembled = result.assemblies[0]?.candidate;
    expect(assembled).not.toBeNull();
    expect(assembled!.gates.structure).toBe("UNKNOWN");
    expect(assembled!.gates.confirmation).toBe("UNKNOWN");
    expect(assembled!.gates.entry).toBe("UNKNOWN");
    expect(assembled!.scorecard.structure).toBe(0);
    expect(assembled!.scorecard.confirmation).toBe(0);
    expect(assembled!.scorecard.entry).toBe(0);
    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("fails closed when specialist reports disagree on identity", () => {
    const bundle = makeBundle(goldSpec);
    (bundle["research.timing"] as Record<string, unknown>).direction = "SELL";
    const result = run([bundle], { runId: "run-conflict" });

    expect(result.rejectionCodes).toContain("SPECIALIST_IDENTITY_CONFLICT");
    expect(result.assemblies[0]?.failClosed).toBe(true);
    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("fails closed on an unbounded specialist report", () => {
    const bundle = makeBundle(goldSpec);
    (bundle["research.timing"] as Record<string, unknown>).evidenceIds = [
      "x".repeat(MAX_JSON_STRING_LENGTH + 1),
    ];
    const result = run([bundle], { runId: "run-unbounded" });

    expect(result.rejectionCodes).toContain("SPECIALIST_ROLE_UNBOUNDED");
    expect(result.assemblies[0]?.candidate).toBeNull();
    expect(result.runResult.candidates).toHaveLength(0);
    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.decision.authorizesExecution).toBe(false);
  });

  it("blocks when account safety reports an open position", () => {
    const result = run([makeBundle(goldSpec)], {
      runId: "run-blocked",
      observation: observation({ openPositions: 1 }),
    });

    expect(result.selected?.candidateId).toBe("gold-1");
    expect(result.reviewStatus).toBe("RECOMMEND_REVIEW");
    expect(result.decision.decision).toBe("BLOCKED");
    expect(result.decision.reasons).toContain("POSITION_LIMIT_REACHED");
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.authorization).toBe("NOT_ISSUED");
    expect(result.decision.accountSafety.authorizesExecution).toBe(false);
  });

  it("never authorizes execution across review, veto, missing, blocked, and empty outcomes", () => {
    const results = [
      run([makeBundle(goldSpec)], { runId: "all-review" }),
      run([makeBundle({ ...goldSpec, riskVeto: true })], { runId: "all-veto" }),
      run([makeBundle({ ...goldSpec, omitRole: "research.strategy" })], { runId: "all-missing" }),
      run([makeBundle(goldSpec)], {
        runId: "all-blocked",
        observation: observation({ openPositions: 1 }),
      }),
      run([], { runId: "all-empty" }),
    ];

    for (const result of results) {
      expect(result.authorizesExecution).toBe(false);
      expect(result.decision.authorizesExecution).toBe(false);
      expect(result.decision.authorization).toBe("NOT_ISSUED");
      expect(result.decision.requiresHumanApproval).toBe(true);
      expect(result.decision.monetaryRiskVerified).toBe(false);
      expect(result.decision.policyAuthenticated).toBe(false);
      expect(formatSpecialistDecisionSummary(result).authorizesExecution).toBe(false);
    }
  });
});
