import { describe, expect, it, vi } from "vitest";
import {
  APPROVED_MARKET_SYMBOLS,
  MARKET_INSTRUMENTS,
  instrumentIdForSymbol,
  isApprovedSymbol,
  parseMarketDataRequest,
} from "../market-data/contract.js";
import {
  MAX_JSON_COLLECTION_SIZE,
  MAX_JSON_NESTING_DEPTH,
  MAX_JSON_PAYLOAD_BYTES,
  MAX_JSON_STRING_LENGTH,
  assessConflictTolerance,
  evaluateCandidateRun,
  isBoundedJsonShape,
  validateInstrumentSelections,
  validateResearchCandidate,
  validateResearchRoleIds,
} from "../research-contract/validation.js";
import {
  DEFAULT_SYMBOL_BY_INSTRUMENT,
  INSTRUMENT_ORDER,
  INSTRUMENT_SYMBOLS,
  type ResearchCandidateInput,
  type ResearchScorecard,
} from "../research-contract/contract.js";

const allPass = {
  structure: "PASS", strategy: "PASS", confirmation: "PASS", entry: "PASS",
  stopAndRR: "PASS", eventRisk: "PASS", dataQuality: "PASS", conflictTolerance: "PASS",
} as const;
const scorecard: ResearchScorecard = {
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
    candidateId: "candidate-1", instrumentId: "GOLD", brokerSymbol: "XAUUSD",
    explicitlySelected: false, direction: "BUY", entryPrice: 100, stopLoss: 99,
    targetPrice: 102, rewardRisk: 2, plannedRiskCents: 100, scorecard,
    gates: allPass, conflictTolerance: testTolerance, conflictObservation: { source: "test" },
    portfolioVerification: "UNKNOWN", evidenceIds: ["evidence-1"],
    ...overrides,
  };
}

describe("ExnessAI Phase 3.0 bounded shape validation", () => {
  it("enforces payload, nesting, collection, and string bounds", () => {
    expect(isBoundedJsonShape({ ok: true })).toBe(true);
    expect(isBoundedJsonShape("x".repeat(MAX_JSON_STRING_LENGTH))).toBe(true);
    expect(isBoundedJsonShape("x".repeat(MAX_JSON_STRING_LENGTH + 1))).toBe(false);
    expect(isBoundedJsonShape(Array.from({ length: MAX_JSON_COLLECTION_SIZE }, () => null))).toBe(true);
    expect(isBoundedJsonShape(Array.from({ length: MAX_JSON_COLLECTION_SIZE + 1 }, () => null))).toBe(false);
    let atLimit: unknown = null;
    for (let i = 0; i < MAX_JSON_NESTING_DEPTH; i += 1) atLimit = [atLimit];
    expect(isBoundedJsonShape(atLimit)).toBe(true);
    expect(isBoundedJsonShape([atLimit])).toBe(false);
    const payload = Array.from({ length: 34 }, () => "x".repeat(MAX_JSON_STRING_LENGTH));
    expect(isBoundedJsonShape(payload)).toBe(false);
    expect(MAX_JSON_PAYLOAD_BYTES).toBe(64 * 1024);
  });

  it("rejects non-JSON values, accessors, and exotic objects", () => {
    expect(isBoundedJsonShape(Number.NaN)).toBe(false);
    expect(isBoundedJsonShape(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isBoundedJsonShape({ value: undefined })).toBe(false);
    expect(isBoundedJsonShape({ get value() { return "invoked"; } })).toBe(false);
    expect(isBoundedJsonShape(new Date())).toBe(false);
    const proxy = new Proxy({}, { ownKeys() { throw new Error("trap"); } });
    expect(isBoundedJsonShape(proxy)).toBe(false);
  });

  it("requires exact candidate keys and strict candidate field types", () => {
    const base = candidate();
    expect(validateResearchCandidate(base).valid).toBe(true);
    expect(validateResearchCandidate({ ...base, extra: "denied" }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, plannedRiskCents: true }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, scorecard: { ...scorecard, entry: 2.5 } }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, brokerSymbol: "NAS100" }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, instrumentId: "BTCUSD" }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, gates: { ...allPass, extra: "PASS" } }).valid).toBe(false);
    expect(validateResearchCandidate({ ...base, plannedRiskCents: 201 })).toMatchObject({ valid: false, reasonCode: "R_PLANNED_RISK_LIMIT" });
    expect(validateResearchCandidate({ ...base, targetPrice: 0 })).toMatchObject({ valid: false, reasonCode: "R_TARGET_INVALID" });
    expect(validateResearchCandidate({ ...base, targetPrice: Number.NaN })).toMatchObject({ valid: false, reasonCode: "R_TARGET_INVALID" });
  });

  it("matches the authoritative market-data instrument and symbol allowlist exactly", () => {
    const authoritativeInstruments = Object.values(MARKET_INSTRUMENTS);
    const authoritativeIds = authoritativeInstruments.map((instrument) => instrument.instrumentId);

    // Both directions: no missing identity and no research-only identity.
    expect([...INSTRUMENT_ORDER].sort()).toEqual([...authoritativeIds].sort());
    expect(INSTRUMENT_ORDER).toEqual(authoritativeIds);

    // Both directions: no missing symbol and no research-only symbol.
    const researchSymbols = Object.values(INSTRUMENT_SYMBOLS).flat();
    expect([...researchSymbols].sort()).toEqual([...APPROVED_MARKET_SYMBOLS].sort());
    expect(new Set(researchSymbols).size).toBe(researchSymbols.length);
    expect(INSTRUMENT_ORDER).toHaveLength(3);
    expect(new Set(INSTRUMENT_ORDER).size).toBe(3);
    expect(APPROVED_MARKET_SYMBOLS).toHaveLength(3);
    expect(new Set(APPROVED_MARKET_SYMBOLS).size).toBe(3);
    expect(researchSymbols).toHaveLength(3);

    expect(INSTRUMENT_SYMBOLS).toEqual({
      GOLD: ["XAUUSD"],
      SILVER: ["XAGUSD"],
      EURUSD: ["EURUSD"],
    });
    expect(DEFAULT_SYMBOL_BY_INSTRUMENT).toEqual({
      GOLD: "XAUUSD", SILVER: "XAGUSD", EURUSD: "EURUSD",
    });

    for (const instrumentId of INSTRUMENT_ORDER) {
      const authoritative = MARKET_INSTRUMENTS[instrumentId];
      expect(authoritative.instrumentId).toBe(instrumentId);
      expect(INSTRUMENT_SYMBOLS[instrumentId]).toEqual([...authoritative.brokerSymbols]);
      expect(DEFAULT_SYMBOL_BY_INSTRUMENT[instrumentId]).toBe(authoritative.defaultBrokerSymbol);
    }

    // Research and market-data accept strictly the three approved symbols.
    for (const symbol of APPROVED_MARKET_SYMBOLS) {
      const instrumentId = instrumentIdForSymbol(symbol);
      const research = validateInstrumentSelections([{ instrumentId, brokerSymbol: symbol, explicitlySelected: false }]);
      const marketData = parseMarketDataRequest({ schemaVersion: 1, requestId: "diff", operation: "quote", symbol });
      expect(research.valid).toBe(true);
      expect(marketData).not.toBeNull();
      expect(research.valid).toBe(marketData !== null);
    }

    for (const symbol of ["USTEC", "NAS100", "BTCUSD", "US100", "USTECm", "XAUUSDm", "DXY", "NAS100m"]) {
      expect(isApprovedSymbol(symbol)).toBe(false);
      expect(validateInstrumentSelections([{ instrumentId: "GOLD", brokerSymbol: symbol, explicitlySelected: true }]).valid).toBe(false);
      expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "diff", operation: "quote", symbol })).toBeNull();
    }

    // Both modules reject non-finite numeric payload values; their shape
    // policies are separately bounded and are intentionally not consolidated.
    expect(isBoundedJsonShape({ price: Number.NaN })).toBe(false);
    expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "diff", operation: "quote", symbol: "EURUSD", price: Number.NaN })).toBeNull();
  });

  it("rejects every instrument and symbol outside the fixed ExnessAI universe", () => {
    expect(INSTRUMENT_ORDER).toEqual(["GOLD", "SILVER", "EURUSD"]);
    expect(INSTRUMENT_ORDER).toHaveLength(3);

    const symbols = Object.values(INSTRUMENT_SYMBOLS).flat();
    expect([...symbols].sort()).toEqual(["EURUSD", "XAGUSD", "XAUUSD"]);
    expect(symbols).toHaveLength(3);

    // An extra identity is never accepted, even with explicit selection.
    expect(validateInstrumentSelections([
      { instrumentId: "BTCUSD", brokerSymbol: "BTCUSD", explicitlySelected: true },
    ]).valid).toBe(false);
    for (const symbol of ["USTEC", "NAS100", "BTCUSD", "US100", "USTECm", "XAUUSDm", "DXY"]) {
      expect(validateInstrumentSelections([
        { instrumentId: "NASDAQ100", brokerSymbol: symbol, explicitlySelected: true },
      ]).valid).toBe(false);
    }
  });

  it("rejects NASDAQ100/USTEC/NAS100 candidates fail-closed", () => {
    const result = evaluateCandidateRun([
      candidate({ candidateId: "ustec", instrumentId: "NASDAQ100", brokerSymbol: "USTEC" }),
      candidate({ candidateId: "nas100", instrumentId: "NASDAQ100", brokerSymbol: "NAS100", explicitlySelected: true }),
    ], passingPolicy);
    expect(result.candidates).toHaveLength(0);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected.every((item) => item.reasonCode === "R_INSTRUMENT_NOT_ALLOWED")).toBe(true);
  });

  it("requires exactly six approved, unique role IDs with the approved syntax", () => {
    expect(validateResearchRoleIds(["research.market_scanner"]).valid).toBe(false);
    expect(validateResearchRoleIds(Array(6).fill("research.market_scanner")).valid).toBe(false);
    expect(validateResearchRoleIds([
      "research.market_scanner", "research.news_macro", "research.strategy",
      "research.timing", "research.risk_portfolio", "research.master_synth",
    ]).valid).toBe(true);
    expect(validateResearchRoleIds([
      "research.market_scanner", "research.news_macro", "research.strategy",
      "research.timing", "research.risk_portfolio", "research.trade_supervisor",
    ]).valid).toBe(false);
  });

  it("requires an explicit tolerance value that the injected policy validates", () => {
    expect(assessConflictTolerance(undefined, testTolerance, {})).toEqual({ state: "UNKNOWN" });
    expect(assessConflictTolerance(passingPolicy, null, {})).toEqual({ state: "UNKNOWN" });
    expect(assessConflictTolerance(passingPolicy, undefined, {})).toEqual({ state: "UNKNOWN" });
    for (const malformed of [
      {},
      { dimension: "", unit: "unit", value: 1 },
      { dimension: "dimension", unit: "", value: 1 },
      { dimension: "dimension", unit: "unit", value: Number.NaN },
      { dimension: "dimension", unit: "unit", value: Number.POSITIVE_INFINITY },
      { dimension: "dimension", unit: "unit", value: -1 },
      { dimension: "dimension", unit: "unit", value: 1, extra: true },
    ]) expect(assessConflictTolerance(passingPolicy, malformed, {})).toEqual({ state: "UNKNOWN" });

    const invalidStatuses = ["MISSING", "INVALID", "UNAVAILABLE", "UNAPPROVED"];
    for (const toleranceStatus of invalidStatuses) {
      expect(assessConflictTolerance({
        evaluate: () => ({ toleranceStatus, state: "PASS", toleranceValue: testTolerance }),
      }, testTolerance, {}).state).toBe("UNKNOWN");
    }
    // A status-only assertion, a mismatched validated value, an unknown state,
    // or any extra field is rejected rather than converted into a pass.
    expect(assessConflictTolerance({ evaluate: () => ({ toleranceStatus: "VALID", state: "PASS" }) }, testTolerance, {}).state).toBe("UNKNOWN");
    expect(assessConflictTolerance({
      evaluate: () => ({ toleranceStatus: "VALID", state: "PASS", toleranceValue: { ...testTolerance, value: 2 } }),
    }, testTolerance, {}).state).toBe("UNKNOWN");
    expect(assessConflictTolerance({
      evaluate: () => ({ toleranceStatus: "VALID", state: "UNKNOWN", toleranceValue: testTolerance }),
    }, testTolerance, {}).state).toBe("UNKNOWN");
    expect(assessConflictTolerance({
      evaluate: () => ({ toleranceStatus: "VALID", state: "PASS", toleranceValue: testTolerance, extra: true }),
    }, testTolerance, {}).state).toBe("UNKNOWN");
    expect(assessConflictTolerance({ evaluate: () => { throw new Error("unavailable"); } }, testTolerance, {}).state).toBe("UNKNOWN");
    expect(assessConflictTolerance(passingPolicy, testTolerance, {}).state).toBe("PASS");
  });

  it("passes the exact candidate tolerance and observation to the injected test policy", () => {
    const calls: Array<{ tolerance: unknown; observation: unknown }> = [];
    const spyPolicy = {
      evaluate: (tolerance: unknown, observation: unknown) => {
        calls.push({ tolerance, observation });
        return { toleranceStatus: "VALID", state: "PASS", toleranceValue: tolerance };
      },
    };
    const run = evaluateCandidateRun([candidate()], spyPolicy);
    expect(run.rejected).toEqual([]);
    expect(run.candidates).toHaveLength(1);
    expect(calls).toHaveLength(1);
    // Injected evaluation is a test seam only; it must still see exactly the
    // candidate's tolerance value and observation.
    expect(calls[0]?.tolerance).toEqual(testTolerance);
    expect(calls[0]?.observation).toEqual({ source: "test" });
  });

  it("fails closed when a candidate has no valid tolerance value", () => {
    expect(validateResearchCandidate({ ...candidate(), conflictTolerance: null }).valid).toBe(true);
    expect(validateResearchCandidate({
      ...candidate(),
      conflictTolerance: { dimension: "d", unit: "u" } as unknown as ResearchCandidateInput["conflictTolerance"],
    })).toMatchObject({ valid: false, reasonCode: "R_CONFLICT_UNKNOWN" });

    const run = evaluateCandidateRun([candidate({ conflictTolerance: null })], passingPolicy);
    expect(run.decision).toBe("NO_TRADE");
    expect(run.rejected[0]?.reasonCode).toBe("R_CONFLICT_UNKNOWN");

    const mismatched = evaluateCandidateRun([candidate()], {
      evaluate: () => ({ toleranceStatus: "VALID", state: "PASS", toleranceValue: { ...testTolerance, value: 2 } }),
    });
    expect(mismatched.decision).toBe("NO_TRADE");
    expect(mismatched.rejected[0]?.reasonCode).toBe("R_CONFLICT_UNKNOWN");
  });

  it("keeps below-threshold gate survivors on the watchlist and scopes R_LOW_SCORE to the run", () => {
    const low = candidate({
      scorecard: { structure: 2, strategy: 2, confirmation: 2, entry: 2, stopAndRR: 2, eventRisk: 2, dataQuality: 2 },
      portfolioVerification: "BROKER_VERIFIED",
    });
    const result = evaluateCandidateRun([low], passingPolicy);
    expect(result.decision).toBe("NO_TRADE");
    expect(result.reasonCodes).toEqual(["R_LOW_SCORE"]);
    expect(result.candidates[0]?.tier).toBe("WATCHLIST");
    expect(result.rejected).toEqual([]);
    expect(result.rejected.some((item) => item.reasonCode === "R_LOW_SCORE")).toBe(false);

    const lowRanksFirst = candidate({
      candidateId: "low-first",
      scorecard: { structure: 2, strategy: 2, confirmation: 2, entry: 2, stopAndRR: 4, eventRisk: 2, dataQuality: 2 },
      portfolioVerification: "BROKER_VERIFIED",
    });
    const highRanksSecond = candidate({
      candidateId: "high-second", portfolioVerification: "UNKNOWN",
      scorecard: { ...scorecard, stopAndRR: 3 },
    });
    const mixed = evaluateCandidateRun([lowRanksFirst, highRanksSecond], passingPolicy);
    expect(mixed.decision).toBe("NO_TRADE");
    expect(mixed.reasonCodes).not.toContain("R_LOW_SCORE");
    expect(mixed.reasonCodes).toEqual(["R_NOT_FIRST_RANK"]);
  });
});

