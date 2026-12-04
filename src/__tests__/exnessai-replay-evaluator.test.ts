import { describe, expect, it } from "vitest";
import type {
  GateState,
  MandatoryGateId,
  ResearchScorecard,
} from "../research-contract/contract.js";
import {
  evaluateReplaySeries,
  type ReplaySlice,
} from "../research-contract/replay-evaluator.js";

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
}

function makeBundle(spec: CandidateSpec): Record<string, unknown> {
  const evidence = (role: string): string[] => [`${spec.candidateId}:${role}`];

  return {
    "research.market_scanner": {
      role: "research.market_scanner",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      entryPrice: spec.entryPrice,
      dataQualityGate: ALL_PASS.dataQuality,
      dataQualityScore: 4,
      evidenceIds: evidence("scanner"),
    },
    "research.timing": {
      role: "research.timing",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      structureGate: ALL_PASS.structure,
      structureScore: 4,
      confirmationGate: ALL_PASS.confirmation,
      confirmationScore: 4,
      entryGate: ALL_PASS.entry,
      entryScore: 4,
      evidenceIds: evidence("timing"),
    },
    "research.strategy": {
      role: "research.strategy",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      strategyGate: ALL_PASS.strategy,
      strategyScore: 4,
      evidenceIds: evidence("strategy"),
    },
    "research.news_macro": {
      role: "research.news_macro",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      eventRiskGate: ALL_PASS.eventRisk,
      eventRiskScore: 4,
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
      stopAndRRGate: ALL_PASS.stopAndRR,
      stopAndRRScore: 4,
      conflictTolerance: testTolerance,
      conflictObservation: { source: "test" },
      portfolioVerification: "BROKER_VERIFIED",
      veto: false,
      vetoReason: null,
      evidenceIds: evidence("risk"),
    },
    "research.master_synth": {
      role: "research.master_synth",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      synthesisConfirmed: true,
      evidenceIds: evidence("synth"),
    },
  };
}

const BASE_MS = 1_700_000_000_000;
const MINUTE_MS = 60_000;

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
};

interface Bar {
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

function sliceAt(
  index: number,
  spec: CandidateSpec,
  bar: Bar,
): ReplaySlice {
  return Object.freeze({
    timestampMs: BASE_MS + index * MINUTE_MS,
    bundles: Object.freeze([makeBundle(spec)]),
    high: bar.high,
    low: bar.low,
    close: bar.close,
  });
}

function evaluate(
  slices: readonly ReplaySlice[],
  extra: Record<string, unknown> = {},
) {
  return evaluateReplaySeries({
    slices,
    conflictTolerancePolicy: passingPolicy,
    ...extra,
  });
}

describe("ExnessAI Phase 5 replay evaluator", () => {
  it("hits a XAUUSD target and deducts spread and slippage", () => {
    const result = evaluate([
      sliceAt(0, goldSpec, { high: 2001, low: 1999, close: 2000 }),
      sliceAt(1, goldSpec, { high: 2035, low: 2010, close: 2030 }),
    ], {
      costs: { spreadCents: 5, slippageCents: 3 },
      minSampleSize: 1,
    });

    expect(result.inputValid).toBe(true);
    expect(result.validationErrors).toEqual([]);
    expect(result.cycles[0]?.decision).toBe("REVIEW_ONLY");
    expect(result.cycles[0]?.tradeOpened).toBe(true);
    expect(result.cycles[0]?.openPositions).toBe(0);
    expect(result.trades).toHaveLength(1);

    const trade = result.trades[0]!;
    expect(trade.brokerSymbol).toBe("XAUUSD");
    expect(trade.exitReason).toBe("TARGET");
    expect(trade.grossPnlCents).toBe(300);
    expect(trade.costsCents).toBe(8);
    expect(trade.netPnlCents).toBe(292);
    expect(trade.authorizesExecution).toBe(false);

    expect(result.overall.completedTrades).toBe(1);
    expect(result.overall.wins).toBe(1);
    expect(result.overall.losses).toBe(0);
    expect(result.overall.winRate).toBe(1);
    expect(result.overall.netPnlCents).toBe(292);
    expect(result.overall.grossProfitCents).toBe(292);
    expect(result.overall.grossLossCents).toBe(0);
    expect(result.overall.profitFactor).toBeNull();
    expect(result.overall.expectancyCents).toBe(292);
    expect(result.overall.maxDrawdownCents).toBe(0);
    expect(result.overall.evidenceSufficient).toBe(true);
    expect(result.overall.authorizesExecution).toBe(false);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
  });

  it("hits a XAGUSD stop loss", () => {
    const result = evaluate([
      sliceAt(0, silverSpec, { high: 25.2, low: 24.9, close: 25 }),
      sliceAt(1, silverSpec, { high: 25.4, low: 23.5, close: 23.8 }),
    ], {
      costs: { spreadCents: 5, slippageCents: 3 },
    });

    const trade = result.trades[0]!;
    expect(trade.brokerSymbol).toBe("XAGUSD");
    expect(trade.exitReason).toBe("STOP_LOSS");
    expect(trade.grossPnlCents).toBe(-150);
    expect(trade.netPnlCents).toBe(-158);

    expect(result.overall.completedTrades).toBe(1);
    expect(result.overall.wins).toBe(0);
    expect(result.overall.losses).toBe(1);
    expect(result.overall.winRate).toBe(0);
    expect(result.overall.netPnlCents).toBe(-158);
    expect(result.overall.profitFactor).toBe(0);
    expect(result.overall.maxDrawdownCents).toBe(158);
    expect(result.overall.evidenceSufficient).toBe(false);
  });

  it("triggers the stop loss first when a EURUSD bar touches both stop and target", () => {
    const result = evaluate([
      sliceAt(0, euroSpec, { high: 1.101, low: 1.099, close: 1.1 }),
      sliceAt(1, euroSpec, { high: 1.12, low: 1.07, close: 1.09 }),
    ], {
      costs: { spreadCents: 5, slippageCents: 3 },
    });

    const trade = result.trades[0]!;
    expect(trade.brokerSymbol).toBe("EURUSD");
    expect(trade.direction).toBe("SELL");
    expect(trade.exitReason).toBe("STOP_LOSS");
    expect(trade.grossPnlCents).toBe(-200);
    expect(trade.netPnlCents).toBe(-208);
    expect(result.overall.losses).toBe(1);
  });

  it("locks to a single simulated position and blocks overlapping cycles", () => {
    const result = evaluate([
      sliceAt(0, goldSpec, { high: 2001, low: 1999, close: 2000 }),
      sliceAt(1, goldSpec, { high: 2010, low: 1995, close: 2005 }),
      sliceAt(2, goldSpec, { high: 2035, low: 2005, close: 2030 }),
    ]);

    expect(result.cycles[1]?.decision).toBe("BLOCKED");
    expect(result.cycles[1]?.openPositions).toBe(1);
    expect(result.cycles[1]?.tradeOpened).toBe(false);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.entrySliceIndex).toBe(0);
    expect(result.trades[0]?.exitSliceIndex).toBe(2);
    expect(result.trades[0]?.exitReason).toBe("TARGET");
    expect(result.overall.completedTrades).toBe(1);
    expect(result.cycles[1]?.tradeOpened).toBe(false);
    // A new trade may open only after the first one has closed on slice 2.
    expect(result.cycles.filter((cycle) => cycle.tradeOpened)
      .map((cycle) => cycle.sliceIndex)).toEqual([0, 2]);
  });

  it("stops opening trades once the default $20 UTC-day loss ceiling is reached", () => {
    const losingGold: CandidateSpec = { ...goldSpec, plannedRiskCents: 200 };
    const slices: ReplaySlice[] = [];
    for (let index = 0; index <= 11; index += 1) {
      slices.push(sliceAt(index, losingGold, {
        high: 2005,
        low: 1980,
        close: 1985,
      }));
    }
    slices[0] = sliceAt(0, losingGold, { high: 2001, low: 1999, close: 2000 });

    const result = evaluate(slices);

    expect(result.overall.completedTrades).toBe(10);
    expect(result.overall.losses).toBe(10);
    expect(result.overall.wins).toBe(0);
    expect(result.overall.netPnlCents).toBe(-2000);
    expect(result.overall.maxDrawdownCents).toBe(2000);
    expect(result.dayLossLockouts).toBe(1);
    expect(result.trades.every((trade) => trade.exitReason === "STOP_LOSS")).toBe(true);

    const lockoutCycle = result.cycles.find(
      (cycle) => cycle.skipReason === "DAILY_LOSS_LIMIT",
    );
    expect(lockoutCycle).toBeDefined();
    expect(lockoutCycle?.tradeOpened).toBe(false);
    expect(result.cycles[result.cycles.length - 1]?.skipReason).toBe("DAILY_LOSS_LIMIT");
    expect(result.overall.evidenceSufficient).toBe(false);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
  });

  it("reports in-sample and out-of-sample walk-forward segments with a sample-size verdict", () => {
    const result = evaluate([
      sliceAt(0, goldSpec, { high: 2001, low: 1999, close: 2000 }),
      sliceAt(1, goldSpec, { high: 2035, low: 2010, close: 2030 }),
      sliceAt(2, goldSpec, { high: 2035, low: 2010, close: 2030 }),
      sliceAt(3, goldSpec, { high: 2035, low: 2010, close: 2030 }),
    ], {
      walkForwardSplitIndex: 2,
      minSampleSize: 5,
    });

    expect(result.inSample).not.toBeNull();
    expect(result.outOfSample).not.toBeNull();

    expect(result.overall.totalCycles).toBe(4);
    expect(result.overall.completedTrades).toBe(3);
    expect(result.overall.netPnlCents).toBe(900);
    expect(result.overall.evidenceSufficient).toBe(false);

    expect(result.inSample?.startIndex).toBe(0);
    expect(result.inSample?.endIndex).toBe(2);
    expect(result.inSample?.totalCycles).toBe(2);
    expect(result.inSample?.completedTrades).toBe(2);
    expect(result.inSample?.netPnlCents).toBe(600);
    expect(result.inSample?.evidenceSufficient).toBe(false);

    expect(result.outOfSample?.startIndex).toBe(2);
    expect(result.outOfSample?.endIndex).toBe(4);
    expect(result.outOfSample?.totalCycles).toBe(2);
    expect(result.outOfSample?.completedTrades).toBe(1);
    expect(result.outOfSample?.netPnlCents).toBe(300);
    expect(result.outOfSample?.evidenceSufficient).toBe(false);

    expect(result.inSample?.authorizesExecution).toBe(false);
    expect(result.outOfSample?.authorizesExecution).toBe(false);
  });

  it("fails closed on non-chronological slices without authorizing execution", () => {
    const result = evaluateReplaySeries({
      slices: [
        sliceAt(1, goldSpec, { high: 2001, low: 1999, close: 2000 }),
        sliceAt(0, goldSpec, { high: 2001, low: 1999, close: 2000 }),
      ],
      conflictTolerancePolicy: passingPolicy,
    });

    expect(result.inputValid).toBe(false);
    expect(result.validationErrors.join(" ")).toMatch(/strictly increasing/);
    expect(result.trades).toHaveLength(0);
    expect(result.cycles).toHaveLength(0);
    expect(result.overall.totalCycles).toBe(0);
    expect(result.overall.evidenceSufficient).toBe(false);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
  });
});
