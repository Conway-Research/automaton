import { describe, expect, it } from "vitest";
import { evaluateCandidateDecision } from "../exnessai-coordinator/decision.js";
import {
  bridgeScannerOutput,
  toCandidateDecisionRequest,
  type ScannerBridgeOptions,
} from "../research-contract/scanner-bridge.js";

const NOW_MS = Date.parse("2026-01-01T12:00:00.000Z");
const FRESHNESS = Object.freeze({ quoteMaxAgeMs: 30_000, candleMaxAgeMs: 900_000 });
const OPTIONS: ScannerBridgeOptions = Object.freeze({
  nowMs: NOW_MS,
  freshness: FRESHNESS,
});

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instrument_id: "GOLD",
    broker_symbol: "XAUUSD",
    direction: "BUY",
    score: 72,
    tick_timestamp_utc: "2026-01-01T11:59:50.000Z",
    candle_timestamp_utc: "2026-01-01T11:55:00.000Z",
    bid: 2650.0,
    ask: 2650.5,
    spread: 0.5,
    configured_spread_limit: 1.0,
    data_quality_status: "valid",
    strategy_version: "scanner-v1",
    reason_codes: [],
    ...overrides,
  };
}

function payload(candidates: readonly unknown[], overrides: Record<string, unknown> = {}) {
  return {
    status: "CANDIDATES",
    strategy_version: "scanner-v1",
    candidates,
    diagnostics: [],
    reason_codes: [],
    ...overrides,
  };
}

describe("read-only scanner bridge", () => {
  it("maps approved GOLD/XAUUSD, SILVER/XAGUSD, and EURUSD candidates", () => {
    const result = bridgeScannerOutput(
      payload([
        candidate(),
        candidate({ instrument_id: "SILVER", broker_symbol: "XAGUSD", bid: 30.0, ask: 30.05, spread: 0.05 }),
        candidate({ instrument_id: "EURUSD", broker_symbol: "EURUSD", bid: 1.1, ask: 1.1001, spread: 0.0001 }),
      ]),
      OPTIONS,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candidates).toHaveLength(3);
    expect(result.candidates.map((entry) => entry.facts.brokerSymbol)).toEqual([
      "XAUUSD",
      "XAGUSD",
      "EURUSD",
    ]);
    expect(result.candidates[0]!.candidate).toMatchObject({
      instrumentId: "GOLD",
      brokerSymbol: "XAUUSD",
      direction: "BUY",
      entryPrice: 2650.5,
      stopLoss: null,
      targetPrice: null,
      rewardRisk: null,
      portfolioVerification: "UNKNOWN",
    });
    expect(result.candidates[0]!.candidate.gates.structure).toBe("UNKNOWN");
    expect(result.candidates[0]!.report).toMatchObject({
      agentId: "READ_ONLY_MARKET_SCANNER",
      advisoryOnly: true,
      authorizesExecution: false,
      executionPermitted: false,
    });
    expect(result.rejected).toEqual([]);
  });

  it("accepts raw JSON text from the Python bridge", () => {
    const result = bridgeScannerOutput(JSON.stringify(payload([candidate()])), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candidates).toHaveLength(1);
  });

  it("rejects NO_TRADE and CONFIG_ERROR payloads", () => {
    for (const status of ["NO_TRADE", "CONFIG_ERROR"] as const) {
      const result = bridgeScannerOutput(
        { status, candidates: [], diagnostics: [], reason_codes: ["NO_SETUP"] },
        OPTIONS,
      );
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.reasonCode).toBe("SCANNER_STATUS_NOT_CANDIDATES");
      expect(result.status).toBe(status);
      expect(result.reasonCodes).toEqual(["NO_SETUP"]);
    }
  });

  it("rejects NAS100, BTCUSD, and unknown instruments", () => {
    const cases = [
      { instrument_id: "NASDAQ100", broker_symbol: "NAS100" },
      { instrument_id: "BTCUSD", broker_symbol: "BTCUSD" },
      { instrument_id: "GOLD", broker_symbol: "NAS100" },
      { instrument_id: "UNKNOWN", broker_symbol: "XAUUSD" },
    ];

    for (const overrides of cases) {
      const result = bridgeScannerOutput(payload([candidate(overrides)]), OPTIONS);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.rejected).toHaveLength(1);
      expect([
        "SCANNER_INSTRUMENT_NOT_APPROVED",
        "SCANNER_SYMBOL_NOT_APPROVED",
      ]).toContain(result.rejected[0]!.reasonCode);
    }
  });

  it("rejects an instrument/symbol mismatch", () => {
    const result = bridgeScannerOutput(
      payload([candidate({ instrument_id: "GOLD", broker_symbol: "XAGUSD" })]),
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejected[0]!.reasonCode).toBe("SCANNER_INSTRUMENT_SYMBOL_MISMATCH");
  });

  it("rejects non-valid quality, non-finite numbers, and crossed prices", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ data_quality_status: "stale" }, "SCANNER_QUALITY_NOT_VALID"],
      [{ bid: Number.NaN }, "SCANNER_NUMBER_NOT_FINITE"],
      [{ spread: Number.POSITIVE_INFINITY }, "SCANNER_NUMBER_NOT_FINITE"],
      [{ ask: 2649.0 }, "SCANNER_PRICE_INVALID"],
    ];

    for (const [overrides, reasonCode] of cases) {
      const result = bridgeScannerOutput(payload([candidate(overrides)]), OPTIONS);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.rejected[0]!.reasonCode).toBe(reasonCode);
    }
  });

  it("rejects a spread above the configured limit", () => {
    const result = bridgeScannerOutput(
      payload([candidate({ bid: 2650.0, ask: 2651.5, spread: 1.5, configured_spread_limit: 1.0 })]),
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejected[0]!.reasonCode).toBe("SCANNER_SPREAD_LIMIT_EXCEEDED");
  });

  it("rejects stale tick and candle timestamps against the freshness policy", () => {
    const staleTick = bridgeScannerOutput(
      payload([candidate({ tick_timestamp_utc: "2026-01-01T11:59:00.000Z" })]),
      OPTIONS,
    );
    expect(staleTick.ok).toBe(false);
    if (!staleTick.ok) {
      expect(staleTick.rejected[0]!.reasonCode).toBe("SCANNER_TIMESTAMP_STALE");
    }

    const staleCandle = bridgeScannerOutput(
      payload([candidate({ candle_timestamp_utc: "2026-01-01T11:40:00.000Z" })]),
      OPTIONS,
    );
    expect(staleCandle.ok).toBe(false);
    if (!staleCandle.ok) {
      expect(staleCandle.rejected[0]!.reasonCode).toBe("SCANNER_TIMESTAMP_STALE");
    }
  });

  it("rejects malformed timestamps and strategy-version mismatches", () => {
    const badTimestamp = bridgeScannerOutput(
      payload([candidate({ tick_timestamp_utc: "not-a-timestamp" })]),
      OPTIONS,
    );
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.rejected[0]!.reasonCode).toBe("SCANNER_TIMESTAMP_INVALID");
    }

    const mismatch = bridgeScannerOutput(
      payload([candidate({ strategy_version: "scanner-v0" })]),
      OPTIONS,
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.rejected[0]!.reasonCode).toBe("SCANNER_STRATEGY_VERSION_MISMATCH");
    }
  });

  it("keeps valid candidates and reports invalid siblings", () => {
    const result = bridgeScannerOutput(
      payload([candidate(), candidate({ instrument_id: "BTCUSD", broker_symbol: "BTCUSD" })]),
      OPTIONS,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candidates).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.reasonCode).toBe("SCANNER_INSTRUMENT_NOT_APPROVED");
  });

  it("evaluates a mapped candidate end-to-end through evaluateCandidateDecision", () => {
    const result = bridgeScannerOutput(payload([candidate()]), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const request = toCandidateDecisionRequest(result.candidates[0]!, {
      consistency: "CONSISTENT",
      environment: "DEMO",
      openPositions: 0,
      pendingEntryOrders: 0,
    });
    const decision = evaluateCandidateDecision(request);

    expect(decision).toMatchObject({
      candidateId: result.candidates[0]!.candidate.candidateId,
      declaredReviewStatus: "RECOMMEND_REVIEW",
      decision: "REVIEW_ONLY",
      reasons: [],
      authorizesExecution: false,
      authorization: "NOT_ISSUED",
      requiresHumanApproval: true,
      monetaryRiskVerified: false,
      policyAuthenticated: false,
    });
  });

  it("still blocks end-to-end when the declared account observation is unsafe", () => {
    const result = bridgeScannerOutput(payload([candidate()]), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const request = toCandidateDecisionRequest(result.candidates[0]!, {
      consistency: "STALE",
      environment: "LIVE",
      openPositions: 1,
      pendingEntryOrders: 1,
    });
    const decision = evaluateCandidateDecision(request);

    expect(decision.decision).toBe("BLOCKED");
    expect(decision.authorizesExecution).toBe(false);
    expect(decision.reasons).toContain("ACCOUNT_EVIDENCE_STALE");
    expect(decision.reasons).toContain("ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED");
  });
});
