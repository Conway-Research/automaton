/**
 * Read-only Python scanner -> TypeScript research bridge.
 *
 * `mt5_skill_bridge.py` emits plain JSON from `scan()` / `run_cycle()`. This
 * module parses that untrusted payload, validates the approved universe,
 * numeric fields, spread, data quality, and freshness, then maps each survivor
 * into a `ResearchCandidateInput`. It performs no I/O, opens no broker
 * connection, and grants no execution authority.
 *
 * The scanner's single `score` is deliberately NOT mapped onto the research
 * scorecard: the two scales are unrelated. The mapped scorecard and gates stay
 * at their fail-closed defaults so this bridge cannot fabricate an actionable
 * research candidate.
 */

import {
  APPROVED_MARKET_SYMBOLS,
  MARKET_INSTRUMENTS,
  normalizeFreshnessPolicy,
  type MarketDataFreshnessPolicy,
} from "../market-data/contract.js";
import type { CandidateReviewStatus } from "../exnessai-coordinator/types.js";
import type {
  MandatoryGateResults,
  ResearchBrokerSymbol,
  ResearchCandidateInput,
  ResearchInstrumentId,
  ResearchScorecard,
} from "./contract.js";

export type ScannerBridgeRejectionCode =
  | "SCANNER_PAYLOAD_INVALID"
  | "SCANNER_FRESHNESS_POLICY_INVALID"
  | "SCANNER_CLOCK_INVALID"
  | "SCANNER_STATUS_NOT_CANDIDATES"
  | "SCANNER_NO_CANDIDATES"
  | "SCANNER_NO_VALID_CANDIDATES"
  | "SCANNER_STRATEGY_VERSION_INVALID"
  | "SCANNER_STRATEGY_VERSION_MISMATCH"
  | "SCANNER_CANDIDATE_INVALID"
  | "SCANNER_INSTRUMENT_NOT_APPROVED"
  | "SCANNER_SYMBOL_NOT_APPROVED"
  | "SCANNER_INSTRUMENT_SYMBOL_MISMATCH"
  | "SCANNER_DIRECTION_INVALID"
  | "SCANNER_QUALITY_NOT_VALID"
  | "SCANNER_NUMBER_NOT_FINITE"
  | "SCANNER_PRICE_INVALID"
  | "SCANNER_SPREAD_INVALID"
  | "SCANNER_SPREAD_LIMIT_EXCEEDED"
  | "SCANNER_TIMESTAMP_INVALID"
  | "SCANNER_TIMESTAMP_STALE"
  | "SCANNER_REASON_CODES_INVALID"
  | "SCANNER_DUPLICATE_CANDIDATE";

/** Validated scanner facts, preserved for audit without becoming research score. */
export interface ScannerCandidateFacts {
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly score: number;
  readonly bid: number;
  readonly ask: number;
  readonly spread: number;
  readonly configuredSpreadLimit: number;
  readonly tickTimestampUtc: string;
  readonly candleTimestampUtc: string;
  readonly dataQualityStatus: "valid";
  readonly strategyVersion: string;
  readonly reasonCodes: readonly string[];
}

/**
 * Advisory report envelope for a specialist agent. Every authority-bearing
 * field is fixed to its non-authorizing value.
 */
export interface SpecialistAgentReport {
  readonly agentId: "READ_ONLY_MARKET_SCANNER";
  readonly advisoryOnly: true;
  readonly authorizesExecution: false;
  readonly executionPermitted: false;
  readonly strategyVersion: string;
  readonly candidateId: string;
  readonly researchCandidate: ResearchCandidateInput;
  readonly scannerEvidence: ScannerCandidateFacts;
}

export interface ScannerBridgeCandidate {
  readonly candidate: ResearchCandidateInput;
  readonly facts: ScannerCandidateFacts;
  readonly report: SpecialistAgentReport;
}

export interface ScannerBridgeRejection {
  readonly index: number | null;
  readonly instrumentId: string | null;
  readonly brokerSymbol: string | null;
  readonly reasonCode: ScannerBridgeRejectionCode;
  readonly detail: string;
}

export interface ScannerBridgeOptions {
  /** Caller-supplied evaluation clock in epoch milliseconds. */
  readonly nowMs: number;
  /** Raw or normalised freshness policy; validated by the market-data contract. */
  readonly freshness: unknown;
  /** When present, every candidate must carry this exact strategy version. */
  readonly expectedStrategyVersion?: string;
  /** Deterministic candidate-id prefix. Defaults to `scanner`. */
  readonly candidateIdPrefix?: string;
}

export interface ScannerBridgeSuccess {
  readonly ok: true;
  readonly status: "CANDIDATES";
  readonly strategyVersion: string;
  readonly candidates: readonly ScannerBridgeCandidate[];
  readonly rejected: readonly ScannerBridgeRejection[];
  readonly diagnostics: readonly unknown[];
  readonly reasonCodes: readonly string[];
}

export interface ScannerBridgeFailure {
  readonly ok: false;
  readonly status: string | null;
  readonly strategyVersion: string | null;
  readonly reasonCode: ScannerBridgeRejectionCode;
  readonly detail: string;
  readonly candidates: readonly [];
  readonly rejected: readonly ScannerBridgeRejection[];
  readonly diagnostics: readonly unknown[];
  readonly reasonCodes: readonly string[];
}

export type ScannerBridgeResult = ScannerBridgeSuccess | ScannerBridgeFailure;

const CANDIDATE_KEYS = Object.freeze([
  "instrument_id",
  "broker_symbol",
  "direction",
  "score",
  "tick_timestamp_utc",
  "candle_timestamp_utc",
  "bid",
  "ask",
  "spread",
  "configured_spread_limit",
  "data_quality_status",
  "strategy_version",
  "reason_codes",
] as const);

const FAIL_CLOSED_SCORECARD: ResearchScorecard = Object.freeze({
  structure: 0,
  strategy: 0,
  confirmation: 0,
  entry: 0,
  stopAndRR: 0,
  eventRisk: 0,
  dataQuality: 0,
});

const FAIL_CLOSED_GATES: MandatoryGateResults = Object.freeze({
  structure: "UNKNOWN",
  strategy: "UNKNOWN",
  confirmation: "UNKNOWN",
  entry: "UNKNOWN",
  stopAndRR: "UNKNOWN",
  eventRisk: "UNKNOWN",
  dataQuality: "UNKNOWN",
  conflictTolerance: "UNKNOWN",
});

type MarketInstrumentDefinition =
  (typeof MARKET_INSTRUMENTS)[keyof typeof MARKET_INSTRUMENTS];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function instrumentDefinition(value: unknown): MarketInstrumentDefinition | null {
  if (typeof value !== "string") return null;
  const definitions = MARKET_INSTRUMENTS as Readonly<Record<string, MarketInstrumentDefinition>>;
  return Object.hasOwn(definitions, value) ? definitions[value]! : null;
}

function isApprovedSymbol(value: unknown): value is ResearchBrokerSymbol {
  return typeof value === "string"
    && APPROVED_MARKET_SYMBOLS.some((symbol) => symbol === value);
}

function parseRawPayload(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function rejection(
  index: number | null,
  raw: unknown,
  reasonCode: ScannerBridgeRejectionCode,
  detail: string,
): ScannerBridgeRejection {
  const record = isRecord(raw) ? raw : null;
  const instrumentId = typeof record?.instrument_id === "string" ? record.instrument_id : null;
  const brokerSymbol = typeof record?.broker_symbol === "string" ? record.broker_symbol : null;
  return Object.freeze({ index, instrumentId, brokerSymbol, reasonCode, detail });
}

function failure(
  status: string | null,
  strategyVersion: string | null,
  reasonCode: ScannerBridgeRejectionCode,
  detail: string,
  rejected: readonly ScannerBridgeRejection[] = [],
  diagnostics: readonly unknown[] = [],
  reasonCodes: readonly string[] = [],
): ScannerBridgeFailure {
  return Object.freeze({
    ok: false,
    status,
    strategyVersion,
    reasonCode,
    detail,
    candidates: Object.freeze([]) as readonly [],
    rejected: Object.freeze([...rejected]),
    diagnostics: Object.freeze([...diagnostics]),
    reasonCodes: Object.freeze([...reasonCodes]),
  });
}

function timestampMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function validateCandidate(
  raw: unknown,
  index: number,
  strategyVersion: string,
  freshness: Readonly<MarketDataFreshnessPolicy>,
  nowMs: number,
): ScannerBridgeCandidate | ScannerBridgeRejection {
  if (!isRecord(raw)) {
    return rejection(index, raw, "SCANNER_CANDIDATE_INVALID", "candidate must be an object");
  }
  const missing = CANDIDATE_KEYS.filter((key) => !Object.hasOwn(raw, key));
  if (missing.length > 0) {
    return rejection(
      index,
      raw,
      "SCANNER_CANDIDATE_INVALID",
      `candidate is missing keys: ${missing.join(", ")}`,
    );
  }

  const definition = instrumentDefinition(raw.instrument_id);
  if (!definition) {
    return rejection(
      index,
      raw,
      "SCANNER_INSTRUMENT_NOT_APPROVED",
      `instrument_id ${String(raw.instrument_id)} is not an approved research instrument`,
    );
  }
  if (!isApprovedSymbol(raw.broker_symbol)) {
    return rejection(
      index,
      raw,
      "SCANNER_SYMBOL_NOT_APPROVED",
      `broker_symbol ${String(raw.broker_symbol)} is not an approved market symbol`,
    );
  }
  if (!definition.brokerSymbols.some((symbol) => symbol === raw.broker_symbol)) {
    return rejection(
      index,
      raw,
      "SCANNER_INSTRUMENT_SYMBOL_MISMATCH",
      `broker_symbol ${raw.broker_symbol} does not belong to instrument ${definition.instrumentId}`,
    );
  }
  if (raw.direction !== "BUY" && raw.direction !== "SELL") {
    return rejection(
      index,
      raw,
      "SCANNER_DIRECTION_INVALID",
      `direction ${String(raw.direction)} is not BUY or SELL`,
    );
  }
  if (raw.data_quality_status !== "valid") {
    return rejection(
      index,
      raw,
      "SCANNER_QUALITY_NOT_VALID",
      `data_quality_status ${String(raw.data_quality_status)} is not "valid"`,
    );
  }

  const numericKeys = ["score", "bid", "ask", "spread", "configured_spread_limit"] as const;
  for (const key of numericKeys) {
    if (!isFiniteNumber(raw[key])) {
      return rejection(
        index,
        raw,
        "SCANNER_NUMBER_NOT_FINITE",
        `${key} must be a finite number`,
      );
    }
  }
  const score = raw.score as number;
  const bid = raw.bid as number;
  const ask = raw.ask as number;
  const spread = raw.spread as number;
  const configuredSpreadLimit = raw.configured_spread_limit as number;

  if (score < 0) {
    return rejection(index, raw, "SCANNER_NUMBER_NOT_FINITE", "score must be non-negative");
  }
  if (bid <= 0 || ask <= 0 || ask < bid) {
    return rejection(index, raw, "SCANNER_PRICE_INVALID", "bid/ask must be positive and uncrossed");
  }
  if (spread < 0 || configuredSpreadLimit < 0) {
    return rejection(
      index,
      raw,
      "SCANNER_SPREAD_INVALID",
      "spread and configured_spread_limit must be non-negative",
    );
  }
  if (spread > configuredSpreadLimit) {
    return rejection(
      index,
      raw,
      "SCANNER_SPREAD_LIMIT_EXCEEDED",
      `spread ${spread} exceeds configured limit ${configuredSpreadLimit}`,
    );
  }

  const tickMs = timestampMs(raw.tick_timestamp_utc);
  const candleMs = timestampMs(raw.candle_timestamp_utc);
  if (tickMs === null || candleMs === null) {
    return rejection(
      index,
      raw,
      "SCANNER_TIMESTAMP_INVALID",
      "tick_timestamp_utc and candle_timestamp_utc must be parseable timestamps",
    );
  }
  const tickAgeMs = nowMs - tickMs;
  const candleAgeMs = nowMs - candleMs;
  if (tickAgeMs < 0 || tickAgeMs > freshness.quoteMaxAgeMs) {
    return rejection(
      index,
      raw,
      "SCANNER_TIMESTAMP_STALE",
      `tick timestamp is outside the quote freshness policy (${tickAgeMs}ms)`,
    );
  }
  if (candleAgeMs < 0 || candleAgeMs > freshness.candleMaxAgeMs) {
    return rejection(
      index,
      raw,
      "SCANNER_TIMESTAMP_STALE",
      `candle timestamp is outside the candle freshness policy (${candleAgeMs}ms)`,
    );
  }

  if (raw.strategy_version !== strategyVersion) {
    return rejection(
      index,
      raw,
      "SCANNER_STRATEGY_VERSION_MISMATCH",
      `candidate strategy_version ${String(raw.strategy_version)} does not match payload ${strategyVersion}`,
    );
  }
  if (!isStringArray(raw.reason_codes)) {
    return rejection(
      index,
      raw,
      "SCANNER_REASON_CODES_INVALID",
      "reason_codes must be an array of strings",
    );
  }

  const facts: ScannerCandidateFacts = Object.freeze({
    instrumentId: definition.instrumentId,
    brokerSymbol: raw.broker_symbol,
    direction: raw.direction,
    score,
    bid,
    ask,
    spread,
    configuredSpreadLimit,
    tickTimestampUtc: raw.tick_timestamp_utc as string,
    candleTimestampUtc: raw.candle_timestamp_utc as string,
    dataQualityStatus: "valid" as const,
    strategyVersion,
    reasonCodes: Object.freeze([...(raw.reason_codes as readonly string[])]),
  });

  const candidateId = `${definition.instrumentId}:${raw.broker_symbol}:${raw.direction}:${facts.tickTimestampUtc}`;
  const candidate: ResearchCandidateInput = Object.freeze({
    candidateId,
    instrumentId: definition.instrumentId,
    brokerSymbol: raw.broker_symbol,
    explicitlySelected: false,
    direction: raw.direction,
    entryPrice: raw.direction === "BUY" ? ask : bid,
    stopLoss: null,
    targetPrice: null,
    rewardRisk: null,
    plannedRiskCents: 0,
    scorecard: FAIL_CLOSED_SCORECARD,
    gates: FAIL_CLOSED_GATES,
    conflictTolerance: null,
    conflictObservation: null,
    portfolioVerification: "UNKNOWN",
    evidenceIds: Object.freeze([]),
  });

  const report: SpecialistAgentReport = Object.freeze({
    agentId: "READ_ONLY_MARKET_SCANNER",
    advisoryOnly: true,
    authorizesExecution: false,
    executionPermitted: false,
    strategyVersion,
    candidateId,
    researchCandidate: candidate,
    scannerEvidence: facts,
  });

  return Object.freeze({ candidate, facts, report });
}

function isScannerBridgeCandidate(
  value: ScannerBridgeCandidate | ScannerBridgeRejection,
): value is ScannerBridgeCandidate {
  return "candidate" in value;
}

/**
 * Parse and validate raw `scan()` / `run_cycle()` output.
 *
 * Invalid individual candidates are reported in `rejected`; the result is
 * `ok: true` only when at least one candidate survives every check.
 */
export function bridgeScannerOutput(
  raw: unknown,
  options: ScannerBridgeOptions,
): ScannerBridgeResult {
  if (!Number.isSafeInteger(options.nowMs) || options.nowMs < 0) {
    return failure(null, null, "SCANNER_CLOCK_INVALID", "nowMs must be a non-negative safe integer");
  }
  const freshness = normalizeFreshnessPolicy(options.freshness);
  if (!freshness) {
    return failure(
      null,
      null,
      "SCANNER_FRESHNESS_POLICY_INVALID",
      "freshness must be a bounded { quoteMaxAgeMs, candleMaxAgeMs } policy",
    );
  }

  const parsed = parseRawPayload(raw);
  if (!isRecord(parsed)) {
    return failure(null, null, "SCANNER_PAYLOAD_INVALID", "scanner payload must be a JSON object");
  }

  const status = typeof parsed.status === "string" ? parsed.status : null;
  const payloadStrategyVersion =
    typeof parsed.strategy_version === "string" && parsed.strategy_version.length > 0
      ? parsed.strategy_version
      : null;

  if (status !== "CANDIDATES") {
    const payloadReasonCodes = isStringArray(parsed.reason_codes) ? parsed.reason_codes : [];
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_STATUS_NOT_CANDIDATES",
      `scanner status ${String(parsed.status)} is not CANDIDATES`,
      [],
      [],
      payloadReasonCodes,
    );
  }
  if (payloadStrategyVersion === null) {
    return failure(
      status,
      null,
      "SCANNER_STRATEGY_VERSION_INVALID",
      "CANDIDATES payload must carry a non-empty strategy_version",
    );
  }
  if (
    options.expectedStrategyVersion !== undefined
    && payloadStrategyVersion !== options.expectedStrategyVersion
  ) {
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_STRATEGY_VERSION_MISMATCH",
      `payload strategy_version ${payloadStrategyVersion} does not match expected ${options.expectedStrategyVersion}`,
    );
  }
  if (!Array.isArray(parsed.candidates)) {
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_CANDIDATE_INVALID",
      "candidates must be an array",
    );
  }
  if (parsed.candidates.length === 0) {
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_NO_CANDIDATES",
      "CANDIDATES payload contains no candidates",
    );
  }
  if (parsed.diagnostics !== undefined && !Array.isArray(parsed.diagnostics)) {
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_PAYLOAD_INVALID",
      "diagnostics must be an array when present",
    );
  }
  if (parsed.reason_codes !== undefined && !isStringArray(parsed.reason_codes)) {
    return failure(
      status,
      payloadStrategyVersion,
      "SCANNER_REASON_CODES_INVALID",
      "reason_codes must be an array of strings when present",
    );
  }

  const diagnostics = Object.freeze([...((parsed.diagnostics as unknown[] | undefined) ?? [])]);
  const reasonCodes = Object.freeze([...((parsed.reason_codes as readonly string[] | undefined) ?? [])]);
  const rejected: ScannerBridgeRejection[] = [];
  const accepted: ScannerBridgeCandidate[] = [];
  const seenIds = new Set<string>();

  parsed.candidates.forEach((entry, index) => {
    const outcome = validateCandidate(
      entry,
      index,
      payloadStrategyVersion,
      freshness,
      options.nowMs,
    );
    if (!isScannerBridgeCandidate(outcome)) {
      rejected.push(outcome);
      return;
    }
    if (seenIds.has(outcome.candidate.candidateId)) {
      rejected.push(
        rejection(index, entry, "SCANNER_DUPLICATE_CANDIDATE", "duplicate candidate identity"),
      );
      return;
    }
    seenIds.add(outcome.candidate.candidateId);
    accepted.push(outcome);
  });

  if (accepted.length === 0) {
    return failure(
      status,
      payloadStrategyVersion,
      rejected.length > 0 ? "SCANNER_NO_VALID_CANDIDATES" : "SCANNER_NO_CANDIDATES",
      "no candidate survived validation",
      rejected,
      diagnostics,
      reasonCodes,
    );
  }

  return Object.freeze({
    ok: true,
    status: "CANDIDATES" as const,
    strategyVersion: payloadStrategyVersion,
    candidates: Object.freeze([...accepted]),
    rejected: Object.freeze([...rejected]),
    diagnostics,
    reasonCodes,
  });
}

/**
 * Build the exact request shape consumed by `evaluateCandidateDecision`.
 * The review label defaults to `RECOMMEND_REVIEW`, which still yields only
 * `REVIEW_ONLY`; this function issues no authorization.
 */
export function toCandidateDecisionRequest(
  candidate: ScannerBridgeCandidate,
  observation: unknown,
  reviewStatus: CandidateReviewStatus = "RECOMMEND_REVIEW",
): Readonly<{
  candidateId: string;
  reviewStatus: CandidateReviewStatus;
  observation: unknown;
}> {
  return Object.freeze({
    candidateId: candidate.candidate.candidateId,
    reviewStatus,
    observation,
  });
}
