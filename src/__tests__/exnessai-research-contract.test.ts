import { describe, expect, it } from "vitest";
import {
  APPROVED_MARKET_SYMBOLS,
  MARKET_INSTRUMENTS,
  instrumentIdForSymbol,
  isApprovedSymbol,
} from "../market-data/contract.js";
import {
  ACTIONABLE_SCORE_THRESHOLD,
  BTCUSD_ENABLED_BY_DEFAULT,
  DEFAULT_SYMBOL_BY_INSTRUMENT,
  INSTRUMENT_ORDER,
  INSTRUMENT_SYMBOLS,
  MAX_PLANNED_RISK_CENTS,
  MAX_TOTAL_SCORE,
  MANDATORY_GATE_IDS,
  MIN_REWARD_RISK,
  PLANNED_RISK_VERIFICATION_AVAILABLE,
  RESEARCH_ROLE_DEFINITIONS,
  RESEARCH_ROLE_IDS,
  RESEARCH_ROLE_ID_PATTERN,
  RESEARCH_RISK_REASON_BRIDGE,
  SCORE_WEIGHTS,
  TRUSTED_BROKER_RECONCILIATION_AVAILABLE,
  type ResearchRejectionCode,
  type ResearchScorecard,
  validateApprovedResearchUniverse,
} from "../research-contract/contract.js";
import { computeTotalScore, isActionableScore } from "../research-contract/scoring.js";
import { MAX_PLANNED_RISK_USD } from "../risk-policy/policy.js";
import { riskReasonForRejection, validateEvidenceJournalRecord, validateInstrumentSelections, validateResearchRoleIds } from "../research-contract/validation.js";

const authoritativeInstruments = Object.values(MARKET_INSTRUMENTS);
const authoritativeIds = authoritativeInstruments.map((instrument) => instrument.instrumentId);

interface MutableUniverseView {
  order: string[];
  symbolsByInstrument: Record<string, string[]>;
  defaultByInstrument: Record<string, string>;
  approvedSymbols: string[];
}

/** Fresh mutable copy so a test cannot mutate the frozen production constants. */
function universeView(): MutableUniverseView {
  return {
    order: [...INSTRUMENT_ORDER],
    symbolsByInstrument: Object.fromEntries(
      Object.entries(INSTRUMENT_SYMBOLS).map(([instrumentId, symbols]) => [instrumentId, [...symbols]] as const),
    ),
    defaultByInstrument: { ...DEFAULT_SYMBOL_BY_INSTRUMENT },
    approvedSymbols: [...APPROVED_MARKET_SYMBOLS],
  };
}

const fullScore: ResearchScorecard = {
  structure: 4, strategy: 4, confirmation: 4, entry: 4,
  stopAndRR: 4, eventRisk: 4, dataQuality: 4,
};

describe("ExnessAI Phase 3.0 frozen research contract", () => {
  it("defines strictly the three approved identities and rejects NASDAQ100/BTCUSD", () => {
    expect(INSTRUMENT_ORDER).toEqual(["GOLD", "SILVER", "EURUSD"]);
    expect(INSTRUMENT_SYMBOLS).toEqual({
      GOLD: ["XAUUSD"],
      SILVER: ["XAGUSD"],
      EURUSD: ["EURUSD"],
    });
    expect(DEFAULT_SYMBOL_BY_INSTRUMENT).toEqual({
      GOLD: "XAUUSD",
      SILVER: "XAGUSD",
      EURUSD: "EURUSD",
    });
    expect(BTCUSD_ENABLED_BY_DEFAULT).toBe(false);
    expect(validateInstrumentSelections([
      { instrumentId: "GOLD", brokerSymbol: "XAUUSD", explicitlySelected: false },
      { instrumentId: "SILVER", brokerSymbol: "XAGUSD", explicitlySelected: false },
      { instrumentId: "EURUSD", brokerSymbol: "EURUSD", explicitlySelected: false },
    ]).valid).toBe(true);
    for (const invalid of [
      [{ instrumentId: "NASDAQ100", brokerSymbol: "USTEC", explicitlySelected: false }],
      [{ instrumentId: "NASDAQ100", brokerSymbol: "NAS100", explicitlySelected: true }],
      [{ instrumentId: "GOLD", brokerSymbol: "XAUUSDm", explicitlySelected: true }],
      [{ instrumentId: "BTCUSD", brokerSymbol: "BTCUSD", explicitlySelected: true }],
    ]) expect(validateInstrumentSelections(invalid).valid).toBe(false);
  });

  it("derives the instrument universe, symbols, and defaults from market-data", () => {
    expect([...INSTRUMENT_ORDER].sort()).toEqual([...authoritativeIds].sort());
    expect(INSTRUMENT_ORDER).toEqual(authoritativeIds);
    expect(INSTRUMENT_ORDER).toEqual(["GOLD", "SILVER", "EURUSD"]);
    expect(new Set(INSTRUMENT_ORDER).size).toBe(INSTRUMENT_ORDER.length);

    expect(Object.keys(INSTRUMENT_SYMBOLS).sort()).toEqual([...authoritativeIds].sort());
    expect(Object.keys(DEFAULT_SYMBOL_BY_INSTRUMENT).sort()).toEqual([...authoritativeIds].sort());

    for (const instrument of authoritativeInstruments) {
      expect(INSTRUMENT_SYMBOLS[instrument.instrumentId]).toEqual([...instrument.brokerSymbols]);
      expect(DEFAULT_SYMBOL_BY_INSTRUMENT[instrument.instrumentId]).toBe(instrument.defaultBrokerSymbol);
      expect(isApprovedSymbol(DEFAULT_SYMBOL_BY_INSTRUMENT[instrument.instrumentId])).toBe(true);
      for (const symbol of instrument.brokerSymbols) {
        expect(isApprovedSymbol(symbol)).toBe(true);
        expect(instrumentIdForSymbol(symbol)).toBe(instrument.instrumentId);
      }
    }

    const derivedSymbols = Object.values(INSTRUMENT_SYMBOLS).flat();
    expect([...derivedSymbols].sort()).toEqual([...APPROVED_MARKET_SYMBOLS].sort());
    expect(new Set(derivedSymbols).size).toBe(derivedSymbols.length);
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("BTCUSD");
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("USTEC");
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("NAS100");
  });

  it("rejects NASDAQ100/USTEC/NAS100 spellings even with explicit selection", () => {
    expect(validateInstrumentSelections([
      { instrumentId: "NASDAQ100", brokerSymbol: "USTEC", explicitlySelected: true },
    ]).valid).toBe(false);
    expect(validateInstrumentSelections([
      { instrumentId: "NASDAQ100", brokerSymbol: "NAS100", explicitlySelected: true },
    ]).valid).toBe(false);
  });

  it("enforces strictly three identities and three symbols at the fixed boundary", () => {
    const view = universeView();
    expect(validateApprovedResearchUniverse(view)).toBeNull();

    expect(INSTRUMENT_ORDER).toEqual(["GOLD", "SILVER", "EURUSD"]);
    expect(INSTRUMENT_ORDER).toHaveLength(3);
    expect(new Set(INSTRUMENT_ORDER).size).toBe(3);

    const symbols = Object.values(INSTRUMENT_SYMBOLS).flat();
    expect(symbols).toHaveLength(3);
    expect(new Set(symbols).size).toBe(3);
    expect([...symbols].sort()).toEqual(["EURUSD", "XAGUSD", "XAUUSD"]);
    expect(APPROVED_MARKET_SYMBOLS).toHaveLength(3);
    expect(new Set(APPROVED_MARKET_SYMBOLS).size).toBe(3);

    expect(INSTRUMENT_SYMBOLS).toEqual({
      GOLD: ["XAUUSD"],
      SILVER: ["XAGUSD"],
      EURUSD: ["EURUSD"],
    });
    expect(DEFAULT_SYMBOL_BY_INSTRUMENT).toEqual({
      GOLD: "XAUUSD", SILVER: "XAGUSD", EURUSD: "EURUSD",
    });

    expect(INSTRUMENT_ORDER).toEqual(view.order);
  });

  it("rejects missing, unexpected, duplicated, remapped, and reordered universe entries", () => {
    expect(validateApprovedResearchUniverse(universeView())).toBeNull();

    const missingIdentity = universeView();
    Reflect.deleteProperty(missingIdentity.symbolsByInstrument, "GOLD");
    expect(validateApprovedResearchUniverse(missingIdentity)).toBe("UNIVERSE_IDENTITY_SET_MISMATCH");

    const unexpectedIdentity = universeView();
    unexpectedIdentity.symbolsByInstrument.NASDAQ100 = ["USTEC"];
    unexpectedIdentity.defaultByInstrument.NASDAQ100 = "USTEC";
    expect(validateApprovedResearchUniverse(unexpectedIdentity)).toBe("UNIVERSE_IDENTITY_SET_MISMATCH");

    const missingDefault = universeView();
    Reflect.deleteProperty(missingDefault.defaultByInstrument, "EURUSD");
    expect(validateApprovedResearchUniverse(missingDefault)).toBe("UNIVERSE_DEFAULT_SET_MISMATCH");

    const missingSymbol = universeView();
    missingSymbol.symbolsByInstrument.GOLD = [];
    expect(validateApprovedResearchUniverse(missingSymbol)).toBe("UNIVERSE_SYMBOL_MAPPING_MISMATCH");

    const unexpectedSymbol = universeView();
    unexpectedSymbol.symbolsByInstrument.GOLD.push("XAUUSDm");
    expect(validateApprovedResearchUniverse(unexpectedSymbol)).toBe("UNIVERSE_SYMBOL_MAPPING_MISMATCH");

    const unexpectedApprovedSymbol = universeView();
    unexpectedApprovedSymbol.approvedSymbols.push("USTEC");
    expect(validateApprovedResearchUniverse(unexpectedApprovedSymbol)).toBe("UNIVERSE_SYMBOL_SET_MISMATCH");

    const missingApprovedSymbol = universeView();
    missingApprovedSymbol.approvedSymbols = missingApprovedSymbol.approvedSymbols.filter((symbol) => symbol !== "EURUSD");
    expect(validateApprovedResearchUniverse(missingApprovedSymbol)).toBe("UNIVERSE_SYMBOL_SET_MISMATCH");

    const changedMapping = universeView();
    [changedMapping.symbolsByInstrument.GOLD, changedMapping.symbolsByInstrument.SILVER] =
      [changedMapping.symbolsByInstrument.SILVER, changedMapping.symbolsByInstrument.GOLD];
    expect(validateApprovedResearchUniverse(changedMapping)).toBe("UNIVERSE_SYMBOL_MAPPING_MISMATCH");

    const changedDefault = universeView();
    changedDefault.defaultByInstrument.GOLD = "XAGUSD";
    expect(validateApprovedResearchUniverse(changedDefault)).toBe("UNIVERSE_DEFAULT_MISMATCH");

    const duplicatedInInstrument = universeView();
    duplicatedInInstrument.symbolsByInstrument.GOLD = ["XAUUSD", "XAUUSD"];
    expect(validateApprovedResearchUniverse(duplicatedInInstrument)).toBe("UNIVERSE_SYMBOL_MAPPING_MISMATCH");

    const duplicatedOwnership = universeView();
    duplicatedOwnership.symbolsByInstrument.SILVER.push("XAUUSD");
    expect(validateApprovedResearchUniverse(duplicatedOwnership)).toBe("UNIVERSE_SYMBOL_MAPPING_MISMATCH");

    const reordered = universeView();
    [reordered.order[0], reordered.order[1]] = [reordered.order[1], reordered.order[0]];
    expect(validateApprovedResearchUniverse(reordered)).toBe("UNIVERSE_ORDER_MISMATCH");

    const duplicatedOrder = universeView();
    duplicatedOrder.order = ["GOLD", "GOLD", "EURUSD"];
    expect(validateApprovedResearchUniverse(duplicatedOrder)).toBe("UNIVERSE_ORDER_MISMATCH");

    expect(validateApprovedResearchUniverse(universeView())).toBeNull();
    expect(INSTRUMENT_ORDER).toEqual(["GOLD", "SILVER", "EURUSD"]);
  });

  it("freezes score weights, integer score range, and inclusive threshold", () => {
    expect(SCORE_WEIGHTS).toEqual({ structure: 20, strategy: 15, confirmation: 20, entry: 15, stopAndRR: 15, eventRisk: 10, dataQuality: 5 });
    expect(Object.values(SCORE_WEIGHTS).reduce((sum, weight) => sum + weight, 0)).toBe(100);
    expect(computeTotalScore(fullScore)).toBe(MAX_TOTAL_SCORE);
    expect(computeTotalScore({ structure: 3, strategy: 3, confirmation: 3, entry: 3, stopAndRR: 3, eventRisk: 3, dataQuality: 3 })).toBe(300);
    expect(ACTIONABLE_SCORE_THRESHOLD).toBe(240);
    expect(isActionableScore(240)).toBe(true);
    expect(isActionableScore(239)).toBe(false);
    for (const bad of [239.5, Number.NaN, Number.POSITIVE_INFINITY, -1, MAX_TOTAL_SCORE + 1, "240"]) {
      expect(isActionableScore(bad)).toBe(false);
    }
    expect(MIN_REWARD_RISK).toBe(1.5);
    expect(MAX_PLANNED_RISK_CENTS).toBe(200);
    // The research cap is derived from the authoritative risk-policy constant.
    expect(MAX_PLANNED_RISK_CENTS).toBe(MAX_PLANNED_RISK_USD * 100);
    // No independently trusted broker reconciliation or host-side monetary-risk
    // verification exists, so ACTIONABLE cannot be produced from caller input.
    expect(TRUSTED_BROKER_RECONCILIATION_AVAILABLE).toBe(false);
    expect(PLANNED_RISK_VERIFICATION_AVAILABLE).toBe(false);
    for (const invalid of [
      { ...fullScore, entry: 1.5 },
      { ...fullScore, entry: 5 },
      { ...fullScore, extra: 1 },
    ]) expect(() => computeTotalScore(invalid as unknown as ResearchScorecard)).toThrow("R_SCORE_INVALID");
  });

  it("defines exactly six unique role IDs without adding runtime registrations", () => {
    expect(RESEARCH_ROLE_IDS).toHaveLength(6);
    expect(new Set(RESEARCH_ROLE_IDS).size).toBe(6);
    expect(RESEARCH_ROLE_IDS).toEqual([
      "research.market_scanner", "research.news_macro", "research.strategy",
      "research.timing", "research.risk_portfolio", "research.master_synth",
    ]);
    expect(RESEARCH_ROLE_IDS.every((role) => RESEARCH_ROLE_ID_PATTERN.test(role))).toBe(true);
    expect(validateResearchRoleIds([...RESEARCH_ROLE_IDS]).valid).toBe(true);
    expect(validateResearchRoleIds([...RESEARCH_ROLE_IDS.slice(1), RESEARCH_ROLE_IDS[0]]).valid).toBe(true);
    expect(validateResearchRoleIds([...RESEARCH_ROLE_IDS.slice(1), RESEARCH_ROLE_IDS[0], RESEARCH_ROLE_IDS[0]]).valid).toBe(false);
    expect(RESEARCH_ROLE_DEFINITIONS.find((role) => role.id === "research.master_synth")?.purpose).toContain("Phase 3.6");
    expect(RESEARCH_ROLE_DEFINITIONS.find((role) => role.id === "research.risk_portfolio")?.purpose).toContain("host-computed");
  });

  it("bridges only approved rejection codes to existing risk reasons", () => {
    expect(RESEARCH_RISK_REASON_BRIDGE.R_TARGET_INVALID).toBe("TAKE_PROFIT_INVALID");
    expect(riskReasonForRejection("R_TARGET_REQUIRED")).toBe("TAKE_PROFIT_INVALID");
    expect(riskReasonForRejection("R_LOW_SCORE")).toBeNull();
  });

  it("does not return inherited object properties as rejection-code bridges", () => {
    for (const inherited of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(riskReasonForRejection(inherited as unknown as ResearchRejectionCode)).toBeNull();
    }
    expect(riskReasonForRejection("R_TARGET_INVALID")).toBe("TAKE_PROFIT_INVALID");
  });

  it("validates the journal shape while leaving hash strings opaque", () => {
    const payload = { note: "candidate" };
    const valid = validateEvidenceJournalRecord({
      seq: 1, recordId: "record-1", runId: "run-1", kind: "CANDIDATE_REVIEW",
      actor: "research.market_scanner", payload,
      prevHash: "opaque previous value", recordHash: "opaque record value",
    });
    expect(valid.valid).toBe(true);
    if (valid.valid) {
      expect(valid.value.recordHash).toBe("opaque record value");
      expect(valid.value.payload).not.toBe(payload);
    }
    expect(validateEvidenceJournalRecord({
      seq: 1, recordId: "r", runId: "r", kind: "k", actor: "a", payload: null,
      prevHash: "", recordHash: "", extra: true,
    }).valid).toBe(false);
  });
});

