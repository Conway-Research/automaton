/**
 * Phase 3.0 research contract. This module defines data and policy vocabulary
 * only; it does not register runtime roles or authorize execution.
 */
import {
  APPROVED_MARKET_SYMBOLS,
  MARKET_INSTRUMENTS,
  type ApprovedInstrumentId,
  type ApprovedMarketSymbol,
} from "../market-data/contract.js";
import { MAX_PLANNED_RISK_USD, MIN_REWARD_RISK } from "../risk-policy/limits.js";
import type { RiskReasonCode } from "../risk-policy/policy.js";

export const RESEARCH_CONTRACT_VERSION = 1 as const;

/**
 * Instrument identity and broker-symbol vocabulary are derived directly from
 * the authoritative `src/market-data/contract.ts`. This module keeps no
 * independent copy of the universe, symbol lists, defaults, or aliases, so a
 * symbol added, removed, or renamed in the authoritative contract cannot drift
 * silently into a second research-contract authority.
 */
export type ResearchInstrumentId = ApprovedInstrumentId;
export type ResearchBrokerSymbol = ApprovedMarketSymbol;

/**
 * Canonical research order is the authoritative declaration order:
 * GOLD, SILVER, EURUSD. It is derived rather than restated.
 */
export const INSTRUMENT_ORDER: readonly ResearchInstrumentId[] = Object.freeze(
  Object.values(MARKET_INSTRUMENTS).map((instrument) => instrument.instrumentId),
);

type MarketInstrumentDefinition =
  (typeof MARKET_INSTRUMENTS)[keyof typeof MARKET_INSTRUMENTS];

/**
 * `Object.fromEntries` erases the authoritative literal keys into a string
 * index signature, so it cannot prove that every required instrument identity
 * is present. This predicate is the completeness proof used by
 * `deriveByInstrument`: the same runtime object is derived, and an incomplete
 * map fails closed instead of being cast into the required record shape.
 */
function hasEveryInstrument<Value>(
  candidate: Partial<Record<ApprovedInstrumentId, Value>>,
): candidate is Record<ApprovedInstrumentId, Value> {
  return INSTRUMENT_ORDER.every((instrumentId) => Object.hasOwn(candidate, instrumentId));
}

function deriveByInstrument<Value>(
  select: (instrument: MarketInstrumentDefinition) => Value,
): Readonly<Record<ApprovedInstrumentId, Value>> {
  const derived: Partial<Record<ApprovedInstrumentId, Value>> = {};
  for (const instrument of Object.values(MARKET_INSTRUMENTS)) {
    derived[instrument.instrumentId] = select(instrument);
  }
  if (!hasEveryInstrument(derived)) {
    throw new Error("RESEARCH_INSTRUMENT_DERIVATION_INCOMPLETE");
  }
  return Object.freeze(derived);
}

export const INSTRUMENT_SYMBOLS: Readonly<
  Record<ResearchInstrumentId, readonly ResearchBrokerSymbol[]>
> = deriveByInstrument((instrument) => Object.freeze([...instrument.brokerSymbols]));

export const DEFAULT_SYMBOL_BY_INSTRUMENT: Readonly<
  Record<ResearchInstrumentId, ResearchBrokerSymbol>
> = deriveByInstrument((instrument) => instrument.defaultBrokerSymbol);

type ApprovedExnessInstrumentId = "GOLD" | "SILVER" | "EURUSD";
type ApprovedExnessBrokerSymbol = "XAUUSD" | "XAGUSD" | "EURUSD";

type ExactUnion<Left, Right> = [Left] extends [Right]
  ? ([Right] extends [Left] ? true : never)
  : never;

/**
 * Compile-time fixed-universe boundary. If the authoritative instrument or
 * broker-symbol union expands, shrinks, or changes, these initializers stop
 * type-checking. No cast is used to suppress a mismatch.
 */
const INSTRUMENT_UNION_WITHIN_APPROVED_BOUNDARY:
  ExactUnion<ApprovedInstrumentId, ApprovedExnessInstrumentId> = true;
const SYMBOL_UNION_WITHIN_APPROVED_BOUNDARY:
  ExactUnion<ApprovedMarketSymbol, ApprovedExnessBrokerSymbol> = true;

/**
 * Assertion-only product-safety constraints for the fixed ExnessAI universe:
 * three instrument identities (`GOLD`, `SILVER`, `EURUSD`) and three exact
 * broker symbols (`XAUUSD`, `XAGUSD`, `EURUSD`). `NASDAQ100`/`USTEC`/`NAS100`
 * and `BTCUSD` remain excluded.
 */
const APPROVED_UNIVERSE_ORDER: readonly ApprovedExnessInstrumentId[] = Object.freeze([
  "GOLD", "SILVER", "EURUSD",
]);

const APPROVED_UNIVERSE_SYMBOLS: readonly ApprovedExnessBrokerSymbol[] = Object.freeze([
  "XAUUSD", "XAGUSD", "EURUSD",
]);

const APPROVED_SYMBOLS_BY_INSTRUMENT: Readonly<
  Record<ApprovedExnessInstrumentId, readonly ApprovedExnessBrokerSymbol[]>
> = Object.freeze({
  GOLD: Object.freeze(["XAUUSD"] as const),
  SILVER: Object.freeze(["XAGUSD"] as const),
  EURUSD: Object.freeze(["EURUSD"] as const),
});

const APPROVED_DEFAULT_BY_INSTRUMENT: Readonly<
  Record<ApprovedExnessInstrumentId, ApprovedExnessBrokerSymbol>
> = Object.freeze({
  GOLD: "XAUUSD", SILVER: "XAGUSD", EURUSD: "EURUSD",
});

/** Structural input to the pure fixed-universe boundary check. */
export interface ResearchUniverseView {
  readonly order: readonly string[];
  readonly symbolsByInstrument: Readonly<Record<string, readonly string[]>>;
  readonly defaultByInstrument: Readonly<Record<string, string>>;
  readonly approvedSymbols: readonly string[];
}

function sameSymbolSet(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length
    && new Set(actual).size === actual.length
    && actual.every((value) => expected.includes(value));
}

/**
 * Pure fixed-universe check. Returns `null` only when the candidate exactly
 * matches the approved ExnessAI universe; otherwise returns a stable failure
 * code. It does not mutate its input, and it cannot grant eligibility to an
 * unapproved identity or symbol. The module invokes it once at load on the
 * derived definitions and refuses to initialize on any failure.
 *
 * Exported for behavioral tests only. The module-load assertion remains the
 * production boundary; this helper does not alter module state.
 */
export function validateApprovedResearchUniverse(view: ResearchUniverseView): string | null {
  if (view.order.length !== APPROVED_UNIVERSE_ORDER.length
      || view.order.some((instrumentId, index) => instrumentId !== APPROVED_UNIVERSE_ORDER[index])) {
    return "UNIVERSE_ORDER_MISMATCH";
  }
  if (!sameSymbolSet(Object.keys(view.symbolsByInstrument), APPROVED_UNIVERSE_ORDER)) {
    return "UNIVERSE_IDENTITY_SET_MISMATCH";
  }
  if (!sameSymbolSet(Object.keys(view.defaultByInstrument), APPROVED_UNIVERSE_ORDER)) {
    return "UNIVERSE_DEFAULT_SET_MISMATCH";
  }
  if (!sameSymbolSet(view.approvedSymbols, APPROVED_UNIVERSE_SYMBOLS)) {
    return "UNIVERSE_SYMBOL_SET_MISMATCH";
  }

  const seenSymbols = new Set<string>();
  for (const instrumentId of APPROVED_UNIVERSE_ORDER) {
    const symbols = view.symbolsByInstrument[instrumentId];
    if (!Array.isArray(symbols)
        || !sameSymbolSet(symbols, APPROVED_SYMBOLS_BY_INSTRUMENT[instrumentId])) {
      return "UNIVERSE_SYMBOL_MAPPING_MISMATCH";
    }
    for (const symbol of symbols) {
      if (seenSymbols.has(symbol)) return "UNIVERSE_DUPLICATE_SYMBOL_MAPPING";
      seenSymbols.add(symbol);
    }

    const defaultSymbol = view.defaultByInstrument[instrumentId];
    if (defaultSymbol !== APPROVED_DEFAULT_BY_INSTRUMENT[instrumentId]) {
      return "UNIVERSE_DEFAULT_MISMATCH";
    }
    if (!symbols.includes(defaultSymbol)) return "UNIVERSE_DEFAULT_NOT_ALLOWED";
  }

  if (!sameSymbolSet([...seenSymbols], APPROVED_UNIVERSE_SYMBOLS)) {
    return "UNIVERSE_SYMBOL_SET_MISMATCH";
  }
  return null;
}

const RESEARCH_UNIVERSE_FAILURE = validateApprovedResearchUniverse({
  order: INSTRUMENT_ORDER,
  symbolsByInstrument: INSTRUMENT_SYMBOLS,
  defaultByInstrument: DEFAULT_SYMBOL_BY_INSTRUMENT,
  approvedSymbols: APPROVED_MARKET_SYMBOLS,
});
if (RESEARCH_UNIVERSE_FAILURE) throw new Error(RESEARCH_UNIVERSE_FAILURE);

export const BTCUSD_ENABLED_BY_DEFAULT = false as const;

export const RESEARCH_ROLE_IDS = Object.freeze([
  "research.market_scanner",
  "research.news_macro",
  "research.strategy",
  "research.timing",
  "research.risk_portfolio",
  "research.master_synth",
] as const);
export type ResearchRoleId = (typeof RESEARCH_ROLE_IDS)[number];
export const RESEARCH_ROLE_ID_PATTERN = /^research\.[a-z][a-z_]*$/;

/** Definitions only: this list is deliberately not consumed by runtime registries. */
export const RESEARCH_ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({ id: "research.market_scanner", purpose: "Find research candidates from approved market data." }),
  Object.freeze({ id: "research.news_macro", purpose: "Summarize news and macro evidence for research." }),
  Object.freeze({ id: "research.strategy", purpose: "Review candidate strategy evidence." }),
  Object.freeze({ id: "research.timing", purpose: "Review entry timing evidence." }),
  Object.freeze({ id: "research.risk_portfolio", purpose: "Review host-computed risk and portfolio facts; no independent risk research or calculation." }),
  Object.freeze({ id: "research.master_synth", purpose: "Narrate and synthesize research only; no tools or authority; runtime registration deferred to Phase 3.6." }),
] as const);

export const SCORE_WEIGHTS = Object.freeze({
  structure: 20,
  strategy: 15,
  confirmation: 20,
  entry: 15,
  stopAndRR: 15,
  eventRisk: 10,
  dataQuality: 5,
} as const);
export type ScoreDimension = keyof typeof SCORE_WEIGHTS;
export type ResearchScorecard = Readonly<Record<ScoreDimension, number>>;
export const SCORE_SUBSCORE_MIN = 0 as const;
export const SCORE_SUBSCORE_MAX = 4 as const;
export const MAX_TOTAL_SCORE = 400 as const;
export const ACTIONABLE_SCORE_THRESHOLD = 240 as const;

/**
 * The research cap is derived from the authoritative constant in
 * `src/risk-policy/limits.ts` rather than duplicated as an independent value.
 * The assertion keeps the derived representation a positive safe integer in
 * cents; the research contract still treats planned risk as unverified input.
 */
const DERIVED_MAX_PLANNED_RISK_CENTS = MAX_PLANNED_RISK_USD * 100;
if (!Number.isSafeInteger(DERIVED_MAX_PLANNED_RISK_CENTS) || DERIVED_MAX_PLANNED_RISK_CENTS <= 0) {
  throw new RangeError("MAX_PLANNED_RISK_CENTS must be a positive safe integer");
}
export const MAX_PLANNED_RISK_CENTS: number = DERIVED_MAX_PLANNED_RISK_CENTS;

/** Defined once in `risk-policy/limits.ts`; re-exported for contract consumers. */
export { MIN_REWARD_RISK };

/**
 * Provenance switches. Both are deliberately false: the repository has no
 * independently trusted broker reconciliation source and no trusted host-side
 * monetary-risk calculator. Caller-supplied values are research information,
 * not verification, and cannot authorize an actionable candidate.
 */
export const TRUSTED_BROKER_RECONCILIATION_AVAILABLE = false as const;
export const PLANNED_RISK_VERIFICATION_AVAILABLE = false as const;

export const MAX_CONFLICT_TOLERANCE_LABEL_LENGTH = 200;

/** An explicitly supplied tolerance value. This type approves no numeric value. */
export interface ConflictToleranceValue {
  readonly dimension: string;
  readonly unit: string;
  readonly value: number;
}

const CONFLICT_TOLERANCE_KEYS = Object.freeze(["dimension", "unit", "value"] as const);

/**
 * Structural validity for an explicitly supplied tolerance value. This does
 * not approve any numeric value; approval remains an external policy decision.
 */
export function isConflictToleranceValue(value: unknown): value is ConflictToleranceValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== CONFLICT_TOLERANCE_KEYS.length
        || keys.some((key) => typeof key !== "string"
          || !CONFLICT_TOLERANCE_KEYS.includes(key as (typeof CONFLICT_TOLERANCE_KEYS)[number]))) return false;
    for (const key of CONFLICT_TOLERANCE_KEYS) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return false;
    }
    const record = value as Record<string, unknown>;
    return typeof record.dimension === "string"
      && record.dimension.length > 0
      && record.dimension.length <= MAX_CONFLICT_TOLERANCE_LABEL_LENGTH
      && typeof record.unit === "string"
      && record.unit.length > 0
      && record.unit.length <= MAX_CONFLICT_TOLERANCE_LABEL_LENGTH
      && typeof record.value === "number"
      && Number.isFinite(record.value)
      && record.value >= 0;
  } catch {
    return false;
  }
}

export type CandidateTier = "ACTIONABLE_RESEARCH_CANDIDATE" | "WATCHLIST";
export type RunDecision = "RECOMMEND_REVIEW" | "NO_TRADE";
export type GateState = "PASS" | "FAIL" | "UNKNOWN";
export type PortfolioVerification = "BROKER_VERIFIED" | "OPERATOR_DECLARED" | "UNKNOWN";

export const MANDATORY_GATE_IDS = Object.freeze([
  "structure", "strategy", "confirmation", "entry", "stopAndRR",
  "eventRisk", "dataQuality", "conflictTolerance",
] as const);
export type MandatoryGateId = (typeof MANDATORY_GATE_IDS)[number];
export type MandatoryGateResults = Readonly<Record<MandatoryGateId, GateState>>;

export interface InstrumentSelection {
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  /** NAS100 is valid only when the operator explicitly selected it. */
  readonly explicitlySelected: boolean;
}

export interface ResearchCandidateInput {
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly explicitlySelected: boolean;
  readonly direction: "BUY" | "SELL";
  readonly entryPrice: number;
  readonly stopLoss: number | null;
  readonly targetPrice: number | null;
  readonly rewardRisk: number | null;
  readonly plannedRiskCents: number;
  readonly scorecard: ResearchScorecard;
  readonly gates: MandatoryGateResults;
  /** Explicit tolerance supplied for assessment; `null` always yields UNKNOWN. */
  readonly conflictTolerance: ConflictToleranceValue | null;
  readonly conflictObservation: unknown;
  readonly portfolioVerification: PortfolioVerification;
  readonly evidenceIds: readonly string[];
}

/**
 * Scored output. `evaluateCandidateRun` is the only producer of candidate
 * tiers. A structurally crafted object is not authoritative ranking,
 * verification, or provenance evidence.
 */
export interface ScoredCandidate extends ResearchCandidateInput {
  readonly totalScore: number;
  readonly tier: CandidateTier;
}

export type ResearchRejectionCode =
  | "R_INVALID_SHAPE"
  | "R_INSTRUMENT_NOT_ALLOWED"
  | "R_ROLE_INVALID"
  | "R_ROLE_SET_INVALID"
  | "R_SCORE_INVALID"
  | "R_TARGET_REQUIRED"
  | "R_TARGET_INVALID"
  | "R_STOP_REQUIRED"
  | "R_STOP_INVALID"
  | "R_REWARD_RISK_TOO_LOW"
  | "R_PLANNED_RISK_INVALID"
  | "R_PLANNED_RISK_LIMIT"
  | "R_PORTFOLIO_UNVERIFIED"
  | "R_NOT_FIRST_RANK"
  | "R_EVIDENCE_MISSING"
  | "R_CONFLICT_UNKNOWN"
  | "R_GATE_FAILED"
  | "R_NO_GATE_SURVIVORS"
  | "R_LOW_SCORE"
  | "R_ACTIONABLE_GATES_NOT_MET";

/** Only explicit compatibility bridges are mapped; other research codes stay domain-local. */
export const RESEARCH_RISK_REASON_BRIDGE: Readonly<Partial<Record<ResearchRejectionCode, RiskReasonCode>>> = Object.freeze({
  R_INSTRUMENT_NOT_ALLOWED: "SYMBOL_NOT_APPROVED",
  R_TARGET_REQUIRED: "TAKE_PROFIT_INVALID",
  R_TARGET_INVALID: "TAKE_PROFIT_INVALID",
  R_STOP_REQUIRED: "STOP_INVALID",
  R_STOP_INVALID: "STOP_INVALID",
  R_PLANNED_RISK_INVALID: "RISK_INVALID",
  R_PLANNED_RISK_LIMIT: "RISK_LIMIT_EXCEEDED",
  R_PORTFOLIO_UNVERIFIED: "POSITION_STATE_UNKNOWN",
});

export interface EvidenceJournalRecord {
  readonly seq: number;
  readonly recordId: string;
  readonly runId: string;
  readonly kind: string;
  readonly actor: string;
  readonly payload: unknown;
  /** Opaque strings in Phase 3.0; no hash algorithm or chain operation is defined here. */
  readonly prevHash: string;
  readonly recordHash: string;
}

export interface ConflictTolerancePolicy {
  /**
   * Validate the explicitly supplied tolerance value for the observation. The
   * result must echo the exact value that was validated; a status-only
   * assertion is rejected. This interface supplies no numeric tolerance.
   */
  evaluate(tolerance: ConflictToleranceValue, observation: unknown): unknown;
}
export type ConflictToleranceDecision = Readonly<{ state: GateState }>;

const CONFLICT_RESULT_KEYS = Object.freeze(["state", "toleranceStatus", "toleranceValue"] as const);

function sameToleranceValue(left: ConflictToleranceValue, right: unknown): right is ConflictToleranceValue {
  return isConflictToleranceValue(right)
    && left.dimension === right.dimension
    && left.unit === right.unit
    && left.value === right.value;
}

/**
 * Missing, malformed, invalid, unapproved, or indeterminate tolerance input
 * fails closed as UNKNOWN. A policy result must name the exact value it
 * validated; a bare status assertion cannot pass a gate.
 *
 * Test seam only. In Phase 3.0 this function is used to exercise fail-closed
 * tolerance behavior. An arbitrary injected `evaluate` implementation is not
 * trusted production policy: it cannot be authenticated by ordinary
 * TypeScript, and trusted host policy construction and invocation remain
 * deferred to a separately approved phase.
 */
export function assessConflictTolerance(
  policy: ConflictTolerancePolicy | null | undefined,
  tolerance: unknown,
  observation: unknown,
): ConflictToleranceDecision {
  const unknown: ConflictToleranceDecision = Object.freeze({ state: "UNKNOWN" });
  try {
    if (!policy || typeof policy.evaluate !== "function") return unknown;
    if (!isConflictToleranceValue(tolerance)) return unknown;
    const validatedTolerance: ConflictToleranceValue = tolerance;
    const result = policy.evaluate(validatedTolerance, observation);
    if (result === null || typeof result !== "object" || Array.isArray(result)) return unknown;
    const prototype = Object.getPrototypeOf(result);
    if (prototype !== Object.prototype && prototype !== null) return unknown;
    const keys = Reflect.ownKeys(result);
    if (keys.length !== CONFLICT_RESULT_KEYS.length
        || keys.some((key) => typeof key !== "string"
          || !CONFLICT_RESULT_KEYS.includes(key as (typeof CONFLICT_RESULT_KEYS)[number]))) return unknown;
    for (const key of CONFLICT_RESULT_KEYS) {
      const descriptor = Object.getOwnPropertyDescriptor(result, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return unknown;
    }
    const record = result as Record<string, unknown>;
    if (record.toleranceStatus !== "VALID") return unknown;
    const state = record.state;
    if (state !== "PASS" && state !== "FAIL") return unknown;
    if (!sameToleranceValue(validatedTolerance, record.toleranceValue)) return unknown;
    return Object.freeze({ state });
  } catch {
    return unknown;
  }
}

export interface CandidateRunResult {
  readonly decision: RunDecision;
  readonly reasonCodes: readonly ResearchRejectionCode[];
  /**
   * Additive, deterministic, duplicate-free evidence of every failed
   * actionable requirement for the first-ranked eligible survivor. `reasonCodes`
   * remains the primary compatibility reason. Some failures stay dormant while
   * both provenance switches are false.
   */
  readonly actionableFailures: readonly ResearchRejectionCode[];
  readonly candidates: readonly ScoredCandidate[];
  readonly rejected: readonly Readonly<{ candidateId: string; reasonCode: ResearchRejectionCode }>[];
}

