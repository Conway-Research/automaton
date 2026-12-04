import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateE9OrderEconomics, type E9EvaluationInput } from "../risk-policy/e9-fixed-point.js";
import { validateResearchCandidate } from "../research-contract/validation.js";
import type { ResearchCandidateInput, ResearchScorecard } from "../research-contract/contract.js";
import {
  evaluateResearchCandidateRisk,
  type ResearchRiskAdapterInput,
  type ResearchRiskAdapterResult,
} from "../risk-policy/research-risk-adapter.js";

/**
 * Synthetic fixtures only. Every number here is a test-only value. None of it is
 * broker-verified, and nothing in this file demonstrates a tradable instrument
 * specification.
 */
const scorecard: ResearchScorecard = {
  structure: 4,
  strategy: 4,
  confirmation: 4,
  entry: 4,
  stopAndRR: 4,
  eventRisk: 4,
  dataQuality: 4,
};

const allPass = {
  structure: "PASS",
  strategy: "PASS",
  confirmation: "PASS",
  entry: "PASS",
  stopAndRR: "PASS",
  eventRisk: "PASS",
  dataQuality: "PASS",
  conflictTolerance: "PASS",
} as const;

const testTolerance = Object.freeze({
  dimension: "test_fixture",
  unit: "test_fixture",
  value: 1,
});

function rawCandidate(
  overrides: Partial<ResearchCandidateInput> = {},
): ResearchCandidateInput {
  return {
    candidateId: "candidate-1",
    instrumentId: "GOLD",
    brokerSymbol: "XAUUSD",
    explicitlySelected: false,
    direction: "BUY",
    entryPrice: 2650,
    stopLoss: 2649,
    targetPrice: 2652,
    rewardRisk: 2,
    plannedRiskCents: 100,
    scorecard,
    gates: allPass,
    conflictTolerance: testTolerance,
    conflictObservation: { source: "synthetic-test" },
    portfolioVerification: "UNKNOWN",
    evidenceIds: ["evidence-1"],
    ...overrides,
  };
}

function validatedCandidate(
  overrides: Partial<ResearchCandidateInput> = {},
): ResearchCandidateInput {
  const result = validateResearchCandidate({ ...rawCandidate(), ...overrides });
  if (!result.valid) {
    throw new Error(`synthetic fixture failed validation: ${result.reasonCode}`);
  }
  return result.value;
}

function craftedCandidate(overrides: Record<string, unknown>): unknown {
  return { ...rawCandidate(), ...overrides };
}

interface EconomicsOverrides {
  readonly bidDecimal?: string;
  readonly askDecimal?: string;
  readonly quoteTimestampMs?: number;
  readonly nowMs?: number;
  readonly volumeLotsDecimal?: string;
  readonly contractSizeDecimal?: string;
  readonly tickSizeDecimal?: string;
  readonly tickValueUsdDecimal?: string;
  readonly volumeMinDecimal?: string;
  readonly volumeStepDecimal?: string;
  readonly roundTurnCommissionUsdDecimal?: string;
  readonly slippageAllowanceUsdDecimal?: string;
  readonly swapUsdDecimal?: string;
  readonly fxConversion?: unknown;
}

/** Explicit XAUUSD-shaped synthetic economics. */
const xauEconomics: Required<EconomicsOverrides> = {
  bidDecimal: "2649.90",
  askDecimal: "2650.00",
  quoteTimestampMs: 1_000_000,
  nowMs: 1_001_000,
  volumeLotsDecimal: "0.01",
  contractSizeDecimal: "100",
  tickSizeDecimal: "0.01",
  tickValueUsdDecimal: "1.000000",
  volumeMinDecimal: "0.01",
  volumeStepDecimal: "0.01",
  roundTurnCommissionUsdDecimal: "0.070000",
  slippageAllowanceUsdDecimal: "0.030000",
  swapUsdDecimal: "0.000000",
  fxConversion: { kind: "IDENTITY" },
};

function adapterInput(
  candidate: unknown,
  overrides: EconomicsOverrides = {},
): ResearchRiskAdapterInput {
  return {
    candidate,
    ...xauEconomics,
    ...overrides,
  } as unknown as ResearchRiskAdapterInput;
}

function expectRejected(
  result: ResearchRiskAdapterResult,
  reasonCode: string,
): asserts result is Extract<ResearchRiskAdapterResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected a rejection");
  expect(result.reasonCode).toBe(reasonCode);
}

describe("Research-to-E-9 adapter mapping", () => {
  it("maps an XAUUSD BUY candidate to explicit E-9 input and evaluates it", () => {
    const candidate = validatedCandidate();
    const input = Object.freeze(adapterInput(candidate));
    const result = evaluateResearchCandidateRisk(input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.e9Input).toEqual({
      symbol: "XAUUSD",
      direction: "BUY",
      volumeLotsDecimal: "0.01",
      volumeMinDecimal: "0.01",
      volumeStepDecimal: "0.01",
      entryPriceDecimal: "2650",
      stopLossDecimal: "2649",
      takeProfitDecimal: "2652",
      bidDecimal: "2649.90",
      askDecimal: "2650.00",
      tickSizeDecimal: "0.01",
      tickValueUsdDecimal: "1.000000",
      contractSizeDecimal: "100",
      roundTurnCommissionUsdDecimal: "0.070000",
      slippageAllowanceUsdDecimal: "0.030000",
      swapUsdDecimal: "0.000000",
      quoteTimestampMs: 1_000_000,
      nowMs: 1_001_000,
      fxConversion: { kind: "IDENTITY" },
    });
    expect(result.evaluation.netRiskFormatted).toBe("1.100000");
    expect(result.evaluation.netRewardFormatted).toBe("1.930000");
    expect(result.evaluation.ok).toBe(true);
    // The input is not mutated by mapping.
    expect(candidate.entryPrice).toBe(2650);
  });

  it("delegates every economic calculation to evaluateE9OrderEconomics", () => {
    const result = evaluateResearchCandidateRisk(adapterInput(validatedCandidate()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const direct = evaluateE9OrderEconomics(result.e9Input as E9EvaluationInput);
    expect(direct).toEqual(result.evaluation);
    expect(direct.ok).toBe(true);
    expect(Object.keys(result).sort()).toEqual(["e9Input", "evaluation", "ok"]);
  });

  it("maps XAGUSD and EURUSD candidates without inventing broker values", () => {
    const silver = evaluateResearchCandidateRisk(
      adapterInput(
        validatedCandidate({
          instrumentId: "SILVER",
          brokerSymbol: "XAGUSD",
          entryPrice: 30,
          stopLoss: 29.98,
          targetPrice: 30.04,
        }),
        {
          bidDecimal: "29.990",
          askDecimal: "30.000",
          contractSizeDecimal: "5000",
          tickSizeDecimal: "0.001",
          tickValueUsdDecimal: "5.000000",
          roundTurnCommissionUsdDecimal: "0.050000",
          slippageAllowanceUsdDecimal: "0.020000",
        },
      ),
    );
    expect(silver.ok).toBe(true);
    if (!silver.ok) return;
    expect(silver.e9Input.symbol).toBe("XAGUSD");
    expect(silver.evaluation.netRiskFormatted).toBe("1.070000");

    const euro = evaluateResearchCandidateRisk(
      adapterInput(
        validatedCandidate({
          instrumentId: "EURUSD",
          brokerSymbol: "EURUSD",
          entryPrice: 1.1,
          stopLoss: 1.099,
          targetPrice: 1.102,
        }),
        {
          bidDecimal: "1.09990",
          askDecimal: "1.10000",
          contractSizeDecimal: "100000",
          tickSizeDecimal: "0.00001",
          tickValueUsdDecimal: "1.000000",
          roundTurnCommissionUsdDecimal: "0.050000",
          slippageAllowanceUsdDecimal: "0.020000",
        },
      ),
    );
    expect(euro.ok).toBe(true);
    if (!euro.ok) return;
    expect(euro.e9Input.symbol).toBe("EURUSD");
    expect(euro.evaluation.netRiskFormatted).toBe("1.070000");
  });

  it("is deterministic and free of observable side effects", () => {
    const candidate = validatedCandidate();
    const input = Object.freeze(adapterInput(candidate));
    const first = evaluateResearchCandidateRisk(input);
    const second = evaluateResearchCandidateRisk(input);
    expect(first).toEqual(second);
    expect(candidate.entryPrice).toBe(2650);
    expect(candidate.stopLoss).toBe(2649);
    expect(candidate.targetPrice).toBe(2652);
  });

  it("contains no gateway import or submission path", () => {
    const source = readFileSync(
      new URL("../risk-policy/research-risk-adapter.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["'][^"']*gateway/i);
    expect(source).not.toMatch(/submitProtectedOrder/);
    expect(source).not.toMatch(/orderSend/);
  });
});

describe("Research-to-E-9 adapter symbol and instrument policy", () => {
  it("rejects symbols outside the approved E-9 universe at the runtime validation boundary", () => {
    for (const symbol of ["BTCUSD", "NAS100", "USTEC", "NASDAQ100", "xauusd", "XAUUSD.x", "GOLD"]) {
      const result = evaluateResearchCandidateRisk(
        adapterInput(craftedCandidate({ brokerSymbol: symbol })),
      );
      expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
    }
  });

  it("rejects a broker symbol whose instrument identity disagrees at the runtime validation boundary", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(craftedCandidate({ brokerSymbol: "XAUUSD", instrumentId: "SILVER" })),
    );
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
  });

  it("rejects a missing or non-object candidate", () => {
    for (const candidate of [null, undefined, [], "candidate", 7]) {
      const result = evaluateResearchCandidateRisk(adapterInput(candidate));
      expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
    }
  });

  it("rejects an object candidate that carries no approved symbol", () => {
    for (const candidate of [{}, { candidateId: "candidate-without-symbol" }]) {
      const result = evaluateResearchCandidateRisk(adapterInput(candidate));
      expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
    }
  });

  it("rejects an invalid direction before delegating", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(craftedCandidate({ direction: "HOLD" })),
    );
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
  });
});

describe("Research-to-E-9 adapter mandatory financial inputs", () => {
  const requiredFields = [
    "bidDecimal",
    "askDecimal",
    "volumeLotsDecimal",
    "contractSizeDecimal",
    "tickSizeDecimal",
    "tickValueUsdDecimal",
    "volumeMinDecimal",
    "volumeStepDecimal",
    "roundTurnCommissionUsdDecimal",
    "slippageAllowanceUsdDecimal",
    "swapUsdDecimal",
  ] as const;

  it("rejects every omitted or blank financial input instead of defaulting it", () => {
    for (const field of requiredFields) {
      for (const value of [undefined, "", "   "]) {
        const result = evaluateResearchCandidateRisk(
          adapterInput(validatedCandidate(), { [field]: value } as EconomicsOverrides),
        );
        expectRejected(result, "ADAPTER_REQUIRED_INPUT_MISSING");
      }
    }
  });

  it("rejects a missing quote or evaluation clock", () => {
    for (const field of ["quoteTimestampMs", "nowMs"] as const) {
      for (const value of [undefined, 1.5, Number.NaN, Infinity]) {
        const result = evaluateResearchCandidateRisk(
          adapterInput(validatedCandidate(), { [field]: value } as EconomicsOverrides),
        );
        expectRejected(result, "ADAPTER_REQUIRED_INPUT_MISSING");
      }
    }
  });

  it("rejects a missing or null FX conversion rather than assuming identity", () => {
    for (const fxConversion of [undefined, null]) {
      const result = evaluateResearchCandidateRisk(
        adapterInput(validatedCandidate(), { fxConversion }),
      );
      expectRejected(result, "REJECT_CURRENCY_CONVERSION_UNAVAILABLE");
    }
  });

  it("does not accept an explicit but invalid contract size as a default", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate(), { contractSizeDecimal: "0" }),
    );
    expectRejected(result, "REJECT_CONTRACT_INVALID");
  });
});

describe("Research-to-E-9 adapter candidate rejections", () => {
  it("rejects a missing mandatory stop-loss", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate({ stopLoss: null })),
    );
    expectRejected(result, "REJECT_STOP_MISSING_OR_INVALID");
  });

  it("rejects a missing target", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate({ targetPrice: null })),
    );
    expectRejected(result, "REJECT_TARGET_INVALID");
  });

  it("rejects a non-finite or non-numeric candidate price at the runtime validation boundary", () => {
    for (const entryPrice of [Number.NaN, Infinity, "2650", null]) {
      const result = evaluateResearchCandidateRisk(
        adapterInput(craftedCandidate({ entryPrice })),
      );
      expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
    }
  });

  it("rejects an exponential price that has no exact plain-decimal form", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(craftedCandidate({ entryPrice: 1e21 })),
    );
    expectRejected(result, "ADAPTER_PRICE_NOT_EXACT");
  });
});

describe("Research-to-E-9 adapter runtime validation boundary", () => {
  it("rejects a structurally invalid candidate even when its mapped fields look valid", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(craftedCandidate({ scorecard: { ...scorecard, structure: 99 } })),
    );
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
    if (!result.ok) expect(result.detail).toMatch(/R_SCORE_INVALID/);
  });

  it("rejects a candidate mutated after validation", () => {
    const mutated = { ...validatedCandidate() } as Record<string, unknown>;
    mutated.plannedRiskCents = -1;
    const result = evaluateResearchCandidateRisk(adapterInput(mutated));
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
  });

  it("rejects a plain JavaScript-style candidate with an extra key", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput({ ...rawCandidate(), unexpected: true }),
    );
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
  });

  it("rejects a cast candidate that bypasses compile-time types", () => {
    const cast = { ...rawCandidate(), candidateId: 42 } as unknown as ResearchCandidateInput;
    const result = evaluateResearchCandidateRisk(adapterInput(cast));
    expectRejected(result, "ADAPTER_CANDIDATE_INVALID");
  });

  it("never returns an E9 evaluation for an invalid candidate", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(craftedCandidate({ gates: { ...allPass, structure: "MAYBE" } })),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasonCode).toBe("ADAPTER_CANDIDATE_INVALID");
    expect("evaluation" in result).toBe(false);
  });
});

describe("Research-to-E-9 adapter E-9 delegation failures", () => {
  it("propagates a stale quote rejection", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate(), { quoteTimestampMs: 1_000_000, nowMs: 1_004_000 }),
    );
    expectRejected(result, "REJECT_CURRENCY_CONVERSION_STALE");
  });

  it("propagates an off-tick-grid rejection", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(
        craftedCandidate({ entryPrice: 2650.005, stopLoss: 2649.005, targetPrice: 2652.005 }),
      ),
    );
    expectRejected(result, "REJECT_PRICE_OFF_TICK_GRID");
  });

  it("propagates a risk-ceiling rejection", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate(), { volumeLotsDecimal: "1.00" }),
    );
    expectRejected(result, "REJECT_RISK_EXCEEDS_MAX_PLANNED");
  });

  it("propagates a net reward-to-risk rejection", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(
        craftedCandidate({ entryPrice: 2650, stopLoss: 2649.8, targetPrice: 2650.25 }),
        { bidDecimal: "2649.90", askDecimal: "2650.00" },
      ),
    );
    expectRejected(result, "REJECT_REWARD_RISK_SUB_MINIMUM");
  });

  it("propagates a volume-policy rejection", () => {
    const result = evaluateResearchCandidateRisk(
      adapterInput(validatedCandidate(), { volumeLotsDecimal: "0.005" }),
    );
    expectRejected(result, "REJECT_VOLUME_INVALID");
  });
});
