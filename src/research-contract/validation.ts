import type { RiskReasonCode } from "../risk-policy/policy.js";
import {
  ACTIONABLE_SCORE_THRESHOLD,
  DEFAULT_SYMBOL_BY_INSTRUMENT,
  INSTRUMENT_ORDER,
  INSTRUMENT_SYMBOLS,
  MANDATORY_GATE_IDS,
  MAX_PLANNED_RISK_CENTS,
  MIN_REWARD_RISK,
  PLANNED_RISK_VERIFICATION_AVAILABLE,
  RESEARCH_ROLE_ID_PATTERN,
  RESEARCH_ROLE_IDS,
  RESEARCH_RISK_REASON_BRIDGE,
  SCORE_SUBSCORE_MAX,
  SCORE_SUBSCORE_MIN,
  SCORE_WEIGHTS,
  TRUSTED_BROKER_RECONCILIATION_AVAILABLE,
  assessConflictTolerance as assessInjectedConflictTolerance,
  isConflictToleranceValue,
  type CandidateRunResult,
  type ConflictToleranceDecision,
  type ConflictTolerancePolicy,
  type ConflictToleranceValue,
  type EvidenceJournalRecord,
  type GateState,
  type InstrumentSelection,
  type MandatoryGateResults,
  type PortfolioVerification,
  type ResearchCandidateInput,
  type ResearchInstrumentId,
  type ResearchRejectionCode,
  type ResearchRoleId,
  type ResearchScorecard,
  type ScoredCandidate,
} from "./contract.js";
import { compareCandidates, computeTotalScore, isActionableScore } from "./scoring.js";

export const MAX_JSON_PAYLOAD_BYTES = 64 * 1024;
export const MAX_JSON_NESTING_DEPTH = 8;
export const MAX_JSON_COLLECTION_SIZE = 100;
export const MAX_JSON_STRING_LENGTH = 2_000;

export type ValidationResult<T> =
  | Readonly<{ valid: true; value: T }>
  | Readonly<{ valid: false; reasonCode: ResearchRejectionCode }>;

const fail = <T>(reasonCode: ResearchRejectionCode): ValidationResult<T> => Object.freeze({ valid: false, reasonCode });
const pass = <T>(value: T): ValidationResult<T> => Object.freeze({ valid: true, value });
const INSTRUMENT_IDS = new Set<string>(INSTRUMENT_ORDER);
const ROLE_IDS = new Set<string>(RESEARCH_ROLE_IDS);

/**
 * Bounds a JSON-shaped JavaScript value. This is deliberately not a parsed-
 * bytes trust boundary; see the Phase 3.0 contract freeze and 3.7-R §15.
 */
export function isBoundedJsonShape(value: unknown): boolean {
  try {
    let bytes = 0;
    const add = (count: number): boolean => {
      bytes += count;
      return bytes <= MAX_JSON_PAYLOAD_BYTES;
    };
    const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;
    const visit = (item: unknown, depth: number): boolean => {
      if (depth > MAX_JSON_NESTING_DEPTH) return false;
      if (item === null) return add(4);
      if (typeof item === "boolean") return add(item ? 4 : 5);
      if (typeof item === "number") {
        if (!Number.isFinite(item)) return false;
        const encoded = JSON.stringify(item);
        return typeof encoded === "string" && add(byteLength(encoded));
      }
      if (typeof item === "string") {
        if (item.length > MAX_JSON_STRING_LENGTH) return false;
        const encoded = JSON.stringify(item);
        return typeof encoded === "string" && add(byteLength(encoded));
      }
      if (Array.isArray(item)) {
        const keys = Reflect.ownKeys(item);
        if (keys.some((key) => typeof key !== "string" || (key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)))) return false;
        const values = Object.keys(item);
        if (item.length > MAX_JSON_COLLECTION_SIZE || values.length !== item.length) return false;
        if (!add(2 + Math.max(0, item.length - 1))) return false;
        for (let index = 0; index < item.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) return false;
        }
        return true;
      }
      if (typeof item !== "object") return false;
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) return false;
      const keys = Reflect.ownKeys(item);
      if (keys.length > MAX_JSON_COLLECTION_SIZE || keys.some((key) => typeof key !== "string")) return false;
      if (!add(2 + Math.max(0, keys.length - 1) + keys.length)) return false; // braces, commas, colons
      for (const key of keys as string[]) {
        if (key.length > MAX_JSON_STRING_LENGTH) return false;
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return false;
        const encodedKey = JSON.stringify(key);
        if (typeof encodedKey !== "string" || !add(byteLength(encodedKey)) || !visit(descriptor.value, depth + 1)) return false;
      }
      return true;
    };
    return visit(value, 0);
  } catch {
    // Proxies and exotic objects are outside the trusted ingress contract.
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === required.length && required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isShortString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_JSON_STRING_LENGTH;
}

function isGateState(value: unknown): value is GateState {
  return value === "PASS" || value === "FAIL" || value === "UNKNOWN";
}

function isInstrumentId(value: unknown): value is ResearchInstrumentId {
  return typeof value === "string" && INSTRUMENT_IDS.has(value);
}

function readData(record: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneJsonValue(item)));
  }
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw new TypeError("R_INVALID_SHAPE");
    copy[key] = cloneJsonValue(descriptor.value);
  }
  return Object.freeze(copy);
}

export function validateInstrumentSelections(value: unknown): ValidationResult<readonly InstrumentSelection[]> {
  if (!isBoundedJsonShape(value) || !Array.isArray(value) || value.length > INSTRUMENT_ORDER.length) {
    return fail("R_INVALID_SHAPE");
  }
  const seen = new Set<string>();
  const selections: InstrumentSelection[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || !hasExactKeys(raw, ["instrumentId", "brokerSymbol", "explicitlySelected"])) return fail("R_INVALID_SHAPE");
    const instrumentId = readData(raw, "instrumentId");
    const brokerSymbol = readData(raw, "brokerSymbol");
    const explicitlySelected = readData(raw, "explicitlySelected");
    if (!isInstrumentId(instrumentId) || typeof brokerSymbol !== "string" || typeof explicitlySelected !== "boolean") {
      return fail("R_INSTRUMENT_NOT_ALLOWED");
    }
    if (seen.has(instrumentId)) return fail("R_INSTRUMENT_NOT_ALLOWED");
    const allowed = INSTRUMENT_SYMBOLS[instrumentId] as readonly string[];
    if (!allowed.includes(brokerSymbol)) return fail("R_INSTRUMENT_NOT_ALLOWED");
    if (brokerSymbol !== DEFAULT_SYMBOL_BY_INSTRUMENT[instrumentId]) return fail("R_INSTRUMENT_NOT_ALLOWED");
    seen.add(instrumentId);
    selections.push(Object.freeze({ instrumentId, brokerSymbol: brokerSymbol as InstrumentSelection["brokerSymbol"], explicitlySelected }));
  }
  return pass(Object.freeze(selections));
}

export function validateResearchRoleIds(value: unknown): ValidationResult<readonly ResearchRoleId[]> {
  if (!isBoundedJsonShape(value) || !Array.isArray(value) || value.length !== RESEARCH_ROLE_IDS.length) return fail("R_ROLE_SET_INVALID");
  const roles: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !RESEARCH_ROLE_ID_PATTERN.test(raw) || !ROLE_IDS.has(raw)) return fail("R_ROLE_INVALID");
    roles.push(raw);
  }
  if (new Set(roles).size !== RESEARCH_ROLE_IDS.length) return fail("R_ROLE_SET_INVALID");
  return pass(Object.freeze(roles as ResearchRoleId[]));
}

function validateScorecard(value: unknown): value is ResearchScorecard {
  if (!isRecord(value) || !hasExactKeys(value, Object.keys(SCORE_WEIGHTS))) return false;
  return Object.keys(SCORE_WEIGHTS).every((key) => {
    const score = readData(value, key);
    return typeof score === "number" && Number.isInteger(score)
      && score >= SCORE_SUBSCORE_MIN && score <= SCORE_SUBSCORE_MAX;
  });
}

function validateGates(value: unknown): value is MandatoryGateResults {
  if (!isRecord(value) || !hasExactKeys(value, MANDATORY_GATE_IDS)) return false;
  return MANDATORY_GATE_IDS.every((key) => isGateState(readData(value, key)));
}

function isNullablePositiveFinite(value: unknown): value is number | null {
  return value === null || isPositiveFinite(value);
}

function validSelectedSymbol(record: Record<string, unknown>): boolean {
  const id = readData(record, "instrumentId");
  const symbol = readData(record, "brokerSymbol");
  const explicit = readData(record, "explicitlySelected");
  if (!isInstrumentId(id) || typeof symbol !== "string" || typeof explicit !== "boolean") return false;
  if (!(INSTRUMENT_SYMBOLS[id] as readonly string[]).includes(symbol)) return false;
  return symbol === DEFAULT_SYMBOL_BY_INSTRUMENT[id];
}

const CANDIDATE_KEYS = Object.freeze([
  "candidateId", "instrumentId", "brokerSymbol", "explicitlySelected", "direction",
  "entryPrice", "stopLoss", "targetPrice", "rewardRisk", "plannedRiskCents",
  "scorecard", "gates", "conflictTolerance", "conflictObservation", "portfolioVerification", "evidenceIds",
]);

export function validateResearchCandidate(value: unknown): ValidationResult<ResearchCandidateInput> {
  // Preserve the approved target bridge for malformed scalar targets before
  // the general JSON-shaped-value guard classifies non-finite values.
  try {
    if (isRecord(value) && Object.hasOwn(value, "targetPrice")) {
      const target = readData(value, "targetPrice");
      if (target !== null && !isPositiveFinite(target)) return fail("R_TARGET_INVALID");
    }
  } catch {
    return fail("R_INVALID_SHAPE");
  }
  if (!isBoundedJsonShape(value) || !isRecord(value) || !hasExactKeys(value, CANDIDATE_KEYS)) return fail("R_INVALID_SHAPE");
  if (!validSelectedSymbol(value)) return fail("R_INSTRUMENT_NOT_ALLOWED");
  const id = readData(value, "candidateId");
  const direction = readData(value, "direction");
  const entry = readData(value, "entryPrice");
  const stop = readData(value, "stopLoss");
  const target = readData(value, "targetPrice");
  const rr = readData(value, "rewardRisk");
  const risk = readData(value, "plannedRiskCents");
  const scorecard = readData(value, "scorecard");
  const gates = readData(value, "gates");
  const conflictTolerance = readData(value, "conflictTolerance");
  const conflictObservation = readData(value, "conflictObservation");
  const portfolio = readData(value, "portfolioVerification");
  const evidence = readData(value, "evidenceIds");
  if (target !== null && !isPositiveFinite(target)) return fail("R_TARGET_INVALID");
  if (stop !== null && !isPositiveFinite(stop)) return fail("R_STOP_INVALID");
  if (rr !== null && (!isFiniteNumber(rr) || rr < 0)) return fail("R_REWARD_RISK_TOO_LOW");
  if (!Number.isSafeInteger(risk) || (risk as number) < 0) return fail("R_PLANNED_RISK_INVALID");
  if ((risk as number) > MAX_PLANNED_RISK_CENTS) return fail("R_PLANNED_RISK_LIMIT");
  // A malformed or absent tolerance cannot be repaired into a value; it is
  // either explicitly null (UNKNOWN at gate time) or structurally valid.
  if (conflictTolerance !== null && !isConflictToleranceValue(conflictTolerance)) return fail("R_CONFLICT_UNKNOWN");
  if (!validateScorecard(scorecard)) return fail("R_SCORE_INVALID");
  if (!isShortString(id) || (direction !== "BUY" && direction !== "SELL") || !isPositiveFinite(entry)
      || !validateGates(gates)
      || (portfolio !== "BROKER_VERIFIED" && portfolio !== "OPERATOR_DECLARED" && portfolio !== "UNKNOWN")
      || !Array.isArray(evidence) || evidence.some((item) => !isShortString(item))) return fail("R_INVALID_SHAPE");
  const candidate: ResearchCandidateInput = Object.freeze({
    candidateId: id,
    instrumentId: readData(value, "instrumentId") as ResearchInstrumentId,
    brokerSymbol: readData(value, "brokerSymbol") as ResearchCandidateInput["brokerSymbol"],
    explicitlySelected: readData(value, "explicitlySelected") as boolean,
    direction,
    entryPrice: entry,
    stopLoss: stop,
    targetPrice: target,
    rewardRisk: rr,
    plannedRiskCents: risk as number,
    scorecard: Object.freeze(Object.fromEntries(Object.keys(SCORE_WEIGHTS).map((key) => [key, readData(scorecard, key)])) as ResearchScorecard),
    gates: Object.freeze(Object.fromEntries(MANDATORY_GATE_IDS.map((key) => [key, readData(gates, key)])) as MandatoryGateResults),
    conflictTolerance: conflictTolerance === null ? null : Object.freeze({
      dimension: (conflictTolerance as ConflictToleranceValue).dimension,
      unit: (conflictTolerance as ConflictToleranceValue).unit,
      value: (conflictTolerance as ConflictToleranceValue).value,
    }),
    conflictObservation: cloneJsonValue(conflictObservation),
    portfolioVerification: portfolio as PortfolioVerification,
    evidenceIds: Object.freeze([...evidence as string[]]),
  });
  return pass(candidate);
}

export function validateEvidenceJournalRecord(value: unknown): ValidationResult<EvidenceJournalRecord> {
  const keys = ["seq", "recordId", "runId", "kind", "actor", "payload", "prevHash", "recordHash"];
  if (!isBoundedJsonShape(value) || !isRecord(value) || !hasExactKeys(value, keys)) return fail("R_INVALID_SHAPE");
  const seq = readData(value, "seq");
  const recordId = readData(value, "recordId");
  const runId = readData(value, "runId");
  const kind = readData(value, "kind");
  const actor = readData(value, "actor");
  const payload = readData(value, "payload");
  const prevHash = readData(value, "prevHash");
  const recordHash = readData(value, "recordHash");
  if (!Number.isSafeInteger(seq) || (seq as number) < 1 || !isShortString(recordId)
      || !isShortString(runId) || !isShortString(kind) || !isShortString(actor)
      || !isShortString(prevHash) || !isShortString(recordHash) || !isBoundedJsonShape(payload)) return fail("R_INVALID_SHAPE");
  try {
    return pass(Object.freeze({ seq: seq as number, recordId, runId, kind, actor, payload: cloneJsonValue(payload), prevHash, recordHash }));
  } catch {
    return fail("R_INVALID_SHAPE");
  }
}

/**
 * Test seam only. Policy injection exists to exercise fail-closed tolerance
 * behavior; an arbitrary injected implementation is not trusted production
 * policy and cannot be authenticated by ordinary TypeScript. Trusted host
 * policy construction and invocation remain deferred to a separately approved
 * phase. Missing, malformed, throwing, or unapproved evaluation stays UNKNOWN.
 */
export function assessConflictTolerance(
  policy: ConflictTolerancePolicy | null | undefined,
  tolerance: unknown,
  observation: unknown,
): ConflictToleranceDecision {
  return assessInjectedConflictTolerance(policy, tolerance, observation);
}

/**
 * Own-property lookup only. Inherited members such as `constructor`,
 * `toString`, and `__proto__` are not rejection-code mappings and return null.
 */
export function riskReasonForRejection(code: ResearchRejectionCode): RiskReasonCode | null {
  if (!Object.hasOwn(RESEARCH_RISK_REASON_BRIDGE, code)) return null;
  return RESEARCH_RISK_REASON_BRIDGE[code] ?? null;
}

function gateRejection(candidate: ResearchCandidateInput): ResearchRejectionCode | null {
  if (candidate.gates.conflictTolerance === "UNKNOWN") return "R_CONFLICT_UNKNOWN";
  return MANDATORY_GATE_IDS.every((key) => candidate.gates[key] === "PASS") ? null : "R_GATE_FAILED";
}

function validTargetAndStop(candidate: ResearchCandidateInput): boolean {
  const entry = candidate.entryPrice;
  const stop = candidate.stopLoss;
  const target = candidate.targetPrice;
  if (stop === null || target === null) return false;
  if (!isPositiveFinite(entry) || !isPositiveFinite(stop) || !isPositiveFinite(target)) return false;
  if (candidate.direction === "BUY") return stop < entry && target > entry;
  if (candidate.direction === "SELL") return stop > entry && target < entry;
  return false;
}

/**
 * Computes reward/risk from validated prices. A non-finite result, including
 * overflow to Infinity, is reported as null so it cannot satisfy a threshold.
 */
function actualRewardRisk(candidate: ResearchCandidateInput): number | null {
  if (!validTargetAndStop(candidate)) return null;
  const stop = candidate.stopLoss;
  const target = candidate.targetPrice;
  if (stop === null || target === null) return null;
  const risk = Math.abs(candidate.entryPrice - stop);
  const reward = Math.abs(target - candidate.entryPrice);
  if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(reward)) return null;
  const ratio = reward / risk;
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * The single actionable-validation predicate. Both the run-level failure
 * collector and the private tier evaluator consume this function, so they
 * cannot disagree about a mandatory requirement. Failures are emitted in a
 * deterministic order and de-duplicated.
 */
function actionabilityFailures(
  candidate: ResearchCandidateInput,
  conflictState: GateState,
): readonly ResearchRejectionCode[] {
  const failures: ResearchRejectionCode[] = [];
  const add = (code: ResearchRejectionCode): void => {
    if (!failures.includes(code)) failures.push(code);
  };

  // 1. Shape, instrument/alias, and price validity.
  if (!isRecord(candidate) || !validSelectedSymbol(candidate as unknown as Record<string, unknown>)) {
    add("R_INSTRUMENT_NOT_ALLOWED");
  }
  if (!isPositiveFinite(candidate.entryPrice)) add("R_INVALID_SHAPE");
  if (candidate.stopLoss !== null && !isPositiveFinite(candidate.stopLoss)) add("R_STOP_INVALID");
  if (candidate.targetPrice !== null && !isPositiveFinite(candidate.targetPrice)) add("R_TARGET_INVALID");

  // 2. Stop and target presence and correct side.
  const entry = candidate.entryPrice;
  const stop = candidate.stopLoss;
  const target = candidate.targetPrice;
  if (stop === null) add("R_STOP_REQUIRED");
  if (target === null) add("R_TARGET_REQUIRED");
  if (candidate.direction !== "BUY" && candidate.direction !== "SELL") add("R_INVALID_SHAPE");
  if (isPositiveFinite(entry) && stop !== null && isPositiveFinite(stop)) {
    if ((candidate.direction === "BUY" && stop >= entry)
        || (candidate.direction === "SELL" && stop <= entry)) add("R_STOP_INVALID");
  }
  if (isPositiveFinite(entry) && target !== null && isPositiveFinite(target)) {
    if ((candidate.direction === "BUY" && target <= entry)
        || (candidate.direction === "SELL" && target >= entry)) add("R_TARGET_INVALID");
  }

  // 3. Reward/risk: declared and computed values must both be finite and >= 1.5.
  const declaredRewardRisk = candidate.rewardRisk;
  const computedRewardRisk = actualRewardRisk(candidate);
  if (declaredRewardRisk === null || !Number.isFinite(declaredRewardRisk)
      || declaredRewardRisk < MIN_REWARD_RISK
      || computedRewardRisk === null || !Number.isFinite(computedRewardRisk)
      || computedRewardRisk < MIN_REWARD_RISK) {
    add("R_REWARD_RISK_TOO_LOW");
  }

  // 4. Planned risk is a positive integer-cent research value, never verified exposure.
  if (!Number.isSafeInteger(candidate.plannedRiskCents) || candidate.plannedRiskCents <= 0) {
    add("R_PLANNED_RISK_INVALID");
  } else if (candidate.plannedRiskCents > MAX_PLANNED_RISK_CENTS) {
    add("R_PLANNED_RISK_LIMIT");
  }

  // 5. Conflict and mandatory gates derived by the run evaluator.
  if (conflictState === "UNKNOWN") add("R_CONFLICT_UNKNOWN");
  const otherGatesPass = MANDATORY_GATE_IDS.every(
    (key) => key === "conflictTolerance" || candidate.gates[key] === "PASS",
  );
  if (conflictState !== "PASS" || !otherGatesPass) add("R_GATE_FAILED");

  // 6. Evidence.
  if (!Array.isArray(candidate.evidenceIds) || candidate.evidenceIds.length === 0
      || candidate.evidenceIds.some((id) => typeof id !== "string" || id.length === 0)) {
    add("R_EVIDENCE_MISSING");
  }

  // 7. Portfolio and provenance. Caller strings and numbers cannot establish
  // trust: both provenance switches remain false in Phase 3.0.
  const provenanceVerified = Boolean(TRUSTED_BROKER_RECONCILIATION_AVAILABLE)
    && Boolean(PLANNED_RISK_VERIFICATION_AVAILABLE);
  if (!provenanceVerified || candidate.portfolioVerification !== "BROKER_VERIFIED") {
    add("R_PORTFOLIO_UNVERIFIED");
  }

  return Object.freeze(failures);
}

/**
 * Primary compatibility reason, preserving the previous precedence order.
 * Full evidence remains available in `actionableFailures`.
 */
const PRIMARY_ACTIONABLE_FAILURE_ORDER: readonly ResearchRejectionCode[] = Object.freeze([
  "R_INVALID_SHAPE",
  "R_INSTRUMENT_NOT_ALLOWED",
  "R_STOP_REQUIRED",
  "R_TARGET_REQUIRED",
  "R_TARGET_INVALID",
  "R_STOP_INVALID",
  "R_REWARD_RISK_TOO_LOW",
  "R_PLANNED_RISK_INVALID",
  "R_PLANNED_RISK_LIMIT",
  "R_PORTFOLIO_UNVERIFIED",
  "R_EVIDENCE_MISSING",
  "R_CONFLICT_UNKNOWN",
  "R_GATE_FAILED",
  "R_NOT_FIRST_RANK",
  "R_ACTIONABLE_GATES_NOT_MET",
]);

function primaryActionableFailure(failures: readonly ResearchRejectionCode[]): ResearchRejectionCode {
  return PRIMARY_ACTIONABLE_FAILURE_ORDER.find((code) => failures.includes(code)) ?? "R_ACTIONABLE_GATES_NOT_MET";
}

/**
 * Internal tier authority. `evaluateCandidateRun` computes the ranking and is
 * the only caller, so no caller-supplied `isFirstRank` exists. While both
 * provenance switches remain false, the provenance failure keeps this false.
 */
function canBeActionableInternal(candidate: ResearchCandidateInput, isFirstRank: boolean): boolean {
  if (!isFirstRank) return false;
  let score: number;
  try {
    score = computeTotalScore(candidate.scorecard);
  } catch {
    return false;
  }
  if (!isActionableScore(score)) return false;
  return actionabilityFailures(candidate, candidate.gates.conflictTolerance).length === 0;
}

/**
 * Separates candidate tiers from run decisions. Candidates that fail a
 * mandatory gate are removed before ranking and do not reserve rank, so the
 * first eligible survivor may be considered for the single ACTIONABLE tier.
 */
export function evaluateCandidateRun(
  values: readonly unknown[],
  conflictTolerancePolicy: ConflictTolerancePolicy | null | undefined,
): CandidateRunResult {
  if (!Array.isArray(values) || !isBoundedJsonShape(values)) {
    return Object.freeze({
      decision: "NO_TRADE",
      reasonCodes: Object.freeze(["R_NO_GATE_SURVIVORS"] as const),
      actionableFailures: Object.freeze([]),
      candidates: Object.freeze([]),
      rejected: Object.freeze([]),
    });
  }
  const survivors: ResearchCandidateInput[] = [];
  const rejected: Array<Readonly<{ candidateId: string; reasonCode: ResearchRejectionCode }>> = [];
  const parsedCandidates: ResearchCandidateInput[] = [];
  for (const raw of values) {
    const parsed = validateResearchCandidate(raw);
    if (!parsed.valid) {
      rejected.push(Object.freeze({ candidateId: "unknown", reasonCode: parsed.reasonCode }));
      continue;
    }
    parsedCandidates.push(parsed.value);
  }
  const symbolsByInstrument = new Map<ResearchInstrumentId, Set<string>>();
  for (const candidate of parsedCandidates) {
    const symbols = symbolsByInstrument.get(candidate.instrumentId) ?? new Set<string>();
    symbols.add(candidate.brokerSymbol);
    symbolsByInstrument.set(candidate.instrumentId, symbols);
  }
  const conflictingInstruments = new Set<ResearchInstrumentId>(
    [...symbolsByInstrument.entries()].filter(([, symbols]) => symbols.size > 1).map(([id]) => id),
  );
  for (const candidate of parsedCandidates) {
    if (conflictingInstruments.has(candidate.instrumentId)) {
      rejected.push(Object.freeze({ candidateId: candidate.candidateId, reasonCode: "R_INSTRUMENT_NOT_ALLOWED" }));
      continue;
    }
    const conflict = assessConflictTolerance(conflictTolerancePolicy, candidate.conflictTolerance, candidate.conflictObservation);
    const evaluated = Object.freeze({ ...candidate, gates: Object.freeze({ ...candidate.gates, conflictTolerance: conflict.state }) });
    const reason = gateRejection(evaluated);
    if (reason) rejected.push(Object.freeze({ candidateId: evaluated.candidateId, reasonCode: reason }));
    else survivors.push(evaluated);
  }
  survivors.sort(compareCandidates);
  const scored: ScoredCandidate[] = survivors.map((candidate, index) => {
    const totalScore = computeTotalScore(candidate.scorecard);
    const actionable = canBeActionableInternal(candidate, index === 0);
    return Object.freeze({ ...candidate, totalScore, tier: actionable ? "ACTIONABLE_RESEARCH_CANDIDATE" : "WATCHLIST" });
  });
  const hasActionable = scored.some((candidate) => candidate.tier === "ACTIONABLE_RESEARCH_CANDIDATE");
  let reasonCodes: ResearchRejectionCode[] = [];
  let actionableFailures: ResearchRejectionCode[] = [];
  if (!hasActionable) {
    if (survivors.length === 0) reasonCodes = ["R_NO_GATE_SURVIVORS"];
    else if (survivors.every((candidate) => computeTotalScore(candidate.scorecard) < ACTIONABLE_SCORE_THRESHOLD)) reasonCodes = ["R_LOW_SCORE"];
    else {
      const thresholdSurvivor = survivors.find((candidate) => computeTotalScore(candidate.scorecard) >= ACTIONABLE_SCORE_THRESHOLD);
      if (!thresholdSurvivor) reasonCodes = ["R_ACTIONABLE_GATES_NOT_MET"];
      else if (thresholdSurvivor !== survivors[0]) {
        reasonCodes = ["R_NOT_FIRST_RANK"];
        actionableFailures = ["R_NOT_FIRST_RANK"];
      } else {
        const failures = actionabilityFailures(thresholdSurvivor, thresholdSurvivor.gates.conflictTolerance);
        reasonCodes = [primaryActionableFailure(failures)];
        actionableFailures = [...failures];
      }
    }
  }
  return Object.freeze({
    decision: hasActionable ? "RECOMMEND_REVIEW" : "NO_TRADE",
    reasonCodes: Object.freeze(reasonCodes),
    actionableFailures: Object.freeze(actionableFailures),
    candidates: Object.freeze(scored),
    rejected: Object.freeze(rejected),
  });
}

