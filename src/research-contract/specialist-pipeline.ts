/**
 * Phase 3B pure specialist-report assembler and multi-candidate coordinator.
 *
 * Six structured research roles contribute evidence for one candidate:
 *
 *   research.market_scanner  instrument, direction, entry, data quality
 *   research.timing          structure, confirmation, entry
 *   research.strategy        strategy
 *   research.news_macro      event risk / news blackout
 *   research.risk_portfolio  stop, target, reward/risk, planned risk, veto
 *   research.master_synth    synthesis confirmation
 *
 * The module performs no I/O, opens no broker connection, and issues no
 * authorization. It assembles each bundle into a `ResearchCandidateInput`,
 * scores and ranks survivors with `evaluateCandidateRun`, and binds the
 * highest-ranked eligible candidate to `evaluateCandidateDecision`.
 *
 * Fail-closed rules:
 *  - a missing, malformed, unbounded, or identity-conflicting report marks its
 *    owned gates `UNKNOWN` and its owned subscores `0`;
 *  - a missing/unconfirmed master-synth report fails the whole bundle closed;
 *  - any `FAIL`/`UNKNOWN` mandatory gate, risk-portfolio veto, or news
 *    blackout prevents the candidate from being selected;
 *  - the authoritative research contract still returns `NO_TRADE` while the
 *    provenance switches remain false. The pipeline may still recommend the
 *    top research-eligible survivor for human review (`REVIEW_ONLY`), but it
 *    never claims broker verification and never authorizes execution.
 */

import { canonicalDigest } from "../exnessai-runtime/canonical.js";
import {
  evaluateCandidateDecision,
} from "../exnessai-coordinator/decision.js";
import type {
  CandidateDecision,
  CandidateDecisionKind,
  CandidateReviewStatus,
} from "../exnessai-coordinator/types.js";
import {
  ACTIONABLE_SCORE_THRESHOLD,
  INSTRUMENT_SYMBOLS,
  MANDATORY_GATE_IDS,
  MAX_PLANNED_RISK_CENTS,
  MIN_REWARD_RISK,
  RESEARCH_ROLE_IDS,
  SCORE_SUBSCORE_MAX,
  SCORE_SUBSCORE_MIN,
  isConflictToleranceValue,
  type CandidateRunResult,
  type ConflictTolerancePolicy,
  type ConflictToleranceValue,
  type EvidenceJournalRecord,
  type GateState,
  type MandatoryGateResults,
  type PortfolioVerification,
  type ResearchBrokerSymbol,
  type ResearchCandidateInput,
  type ResearchInstrumentId,
  type ResearchRoleId,
  type ResearchScorecard,
  type ScoredCandidate,
} from "./contract.js";
import {
  MAX_JSON_STRING_LENGTH,
  evaluateCandidateRun,
  isBoundedJsonShape,
} from "./validation.js";

/** Stable, non-authorizing reason codes for assembly and selection. */
export type SpecialistAssemblyReasonCode =
  | "SPECIALIST_ROLE_MISSING"
  | "SPECIALIST_ROLE_MALFORMED"
  | "SPECIALIST_ROLE_UNBOUNDED"
  | "SPECIALIST_IDENTITY_CONFLICT"
  | "SPECIALIST_INSTRUMENT_NOT_APPROVED"
  | "SPECIALIST_SYMBOL_NOT_APPROVED"
  | "SPECIALIST_DIRECTION_INVALID"
  | "SPECIALIST_RISK_VETO"
  | "SPECIALIST_SYNTHESIS_NOT_CONFIRMED";

export interface MarketScannerSpecialistReport {
  readonly role: "research.market_scanner";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly entryPrice: number;
  readonly dataQualityGate: GateState;
  readonly dataQualityScore: number;
  readonly evidenceIds: readonly string[];
}

export interface TimingSpecialistReport {
  readonly role: "research.timing";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly structureGate: GateState;
  readonly structureScore: number;
  readonly confirmationGate: GateState;
  readonly confirmationScore: number;
  readonly entryGate: GateState;
  readonly entryScore: number;
  readonly evidenceIds: readonly string[];
}

export interface StrategySpecialistReport {
  readonly role: "research.strategy";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly strategyGate: GateState;
  readonly strategyScore: number;
  readonly evidenceIds: readonly string[];
}

export interface NewsMacroSpecialistReport {
  readonly role: "research.news_macro";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly eventRiskGate: GateState;
  readonly eventRiskScore: number;
  readonly evidenceIds: readonly string[];
}

export interface RiskPortfolioSpecialistReport {
  readonly role: "research.risk_portfolio";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly stopLoss: number;
  readonly targetPrice: number;
  readonly rewardRisk: number;
  readonly plannedRiskCents: number;
  readonly stopAndRRGate: GateState;
  readonly stopAndRRScore: number;
  readonly conflictTolerance: ConflictToleranceValue | null;
  readonly conflictObservation: unknown;
  readonly portfolioVerification: PortfolioVerification;
  /** Independent risk veto. A `true` value forces `stopAndRR` to `FAIL`. */
  readonly veto: boolean;
  readonly vetoReason: string | null;
  readonly evidenceIds: readonly string[];
}

export interface MasterSynthSpecialistReport {
  readonly role: "research.master_synth";
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly synthesisConfirmed: boolean;
  readonly evidenceIds: readonly string[];
}

/** A bundle keyed by the six authoritative research role identifiers. */
export type SpecialistReportBundle = Readonly<Record<ResearchRoleId, unknown>>;

export interface SpecialistAssembly {
  readonly index: number;
  readonly candidateId: string | null;
  readonly instrumentId: ResearchInstrumentId | null;
  readonly brokerSymbol: ResearchBrokerSymbol | null;
  readonly direction: "BUY" | "SELL" | null;
  readonly candidate: ResearchCandidateInput | null;
  readonly reasonCodes: readonly SpecialistAssemblyReasonCode[];
  readonly evidenceIds: readonly string[];
  readonly failClosed: boolean;
}

export interface SpecialistSelection {
  readonly candidate: ScoredCandidate;
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
  readonly entryPrice: number;
  readonly stopLoss: number;
  readonly targetPrice: number;
  readonly rewardRisk: number;
  readonly plannedRiskCents: number;
  readonly totalScore: number;
  readonly evidenceIds: readonly string[];
  /** True only when the authoritative research contract itself says actionable. */
  readonly contractActionable: boolean;
  /** True when every specialist-owned requirement passes at the research layer. */
  readonly researchEligible: boolean;
}

export interface SpecialistPipelineOptions {
  readonly conflictTolerancePolicy: ConflictTolerancePolicy | null | undefined;
  /** Untrusted declared account observation, validated by the coordinator. */
  readonly observation: unknown;
  /** Deterministic run identifier. Defaults to a candidate-derived value. */
  readonly runId?: string;
}

export interface SpecialistPipelineResult {
  readonly runId: string;
  readonly runResult: CandidateRunResult;
  readonly assemblies: readonly SpecialistAssembly[];
  readonly selected: SpecialistSelection | null;
  readonly reviewStatus: CandidateReviewStatus;
  readonly decision: CandidateDecision;
  readonly reasonCodes: readonly string[];
  readonly rejectionCodes: readonly SpecialistAssemblyReasonCode[];
  readonly evidenceIds: readonly string[];
  readonly authorizesExecution: false;
}

export interface SpecialistDecisionSummary {
  readonly decision: CandidateDecisionKind;
  readonly reviewStatus: CandidateReviewStatus;
  readonly candidateId: string | null;
  readonly brokerSymbol: string | null;
  readonly direction: "BUY" | "SELL" | null;
  readonly entryPrice: number | null;
  readonly stopLoss: number | null;
  readonly targetPrice: number | null;
  readonly rewardRisk: number | null;
  readonly totalScore: number | null;
  readonly evidenceIds: readonly string[];
  readonly reasonCodes: readonly string[];
  readonly rejectionCodes: readonly SpecialistAssemblyReasonCode[];
  readonly authorizesExecution: false;
  readonly authorization: "NOT_ISSUED";
}

export interface SpecialistJournalRecordInput {
  readonly result: SpecialistPipelineResult;
  readonly seq: number;
  readonly prevHash: string;
  readonly clockMs: number;
  readonly kind?: string;
  readonly actor?: string;
}

interface SpecialistIdentity {
  readonly candidateId: string;
  readonly instrumentId: ResearchInstrumentId;
  readonly brokerSymbol: ResearchBrokerSymbol;
  readonly direction: "BUY" | "SELL";
}

type RoleParseResult<Report> =
  | Readonly<{ ok: true; report: Report }>
  | Readonly<{ ok: false; reasonCode: SpecialistAssemblyReasonCode }>;

interface ParsedReports {
  marketScanner: MarketScannerSpecialistReport | null;
  timing: TimingSpecialistReport | null;
  strategy: StrategySpecialistReport | null;
  newsMacro: NewsMacroSpecialistReport | null;
  riskPortfolio: RiskPortfolioSpecialistReport | null;
  masterSynth: MasterSynthSpecialistReport | null;
}

const ROLE_IDS = new Set<string>(RESEARCH_ROLE_IDS);
const APPROVED_SYMBOLS = new Set<string>(
  Object.values(INSTRUMENT_SYMBOLS).flat() as string[],
);

const MARKET_SCANNER_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "entryPrice", "dataQualityGate", "dataQualityScore", "evidenceIds",
] as const);

const TIMING_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "structureGate", "structureScore", "confirmationGate", "confirmationScore",
  "entryGate", "entryScore", "evidenceIds",
] as const);

const STRATEGY_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "strategyGate", "strategyScore", "evidenceIds",
] as const);

const NEWS_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "eventRiskGate", "eventRiskScore", "evidenceIds",
] as const);

const RISK_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "stopLoss", "targetPrice", "rewardRisk", "plannedRiskCents",
  "stopAndRRGate", "stopAndRRScore", "conflictTolerance", "conflictObservation",
  "portfolioVerification", "veto", "vetoReason", "evidenceIds",
] as const);

const MASTER_SYNTH_KEYS = Object.freeze([
  "role", "candidateId", "instrumentId", "brokerSymbol", "direction",
  "synthesisConfirmed", "evidenceIds",
] as const);

function ok<Report>(report: Report): RoleParseResult<Report> {
  return Object.freeze({ ok: true, report });
}

function malformed<Report>(): RoleParseResult<Report> {
  return Object.freeze({ ok: false, reasonCode: "SPECIALIST_ROLE_MALFORMED" as const });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length
    && keys.every((key) => Object.hasOwn(value, key))
    && own.every((key) => keys.includes(key));
}

function readOwn(value: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function isShortString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_JSON_STRING_LENGTH;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isScore(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= SCORE_SUBSCORE_MIN && value <= SCORE_SUBSCORE_MAX;
}

function isGate(value: unknown): value is GateState {
  return value === "PASS" || value === "FAIL" || value === "UNKNOWN";
}

function isDirection(value: unknown): value is "BUY" | "SELL" {
  return value === "BUY" || value === "SELL";
}

function isInstrumentId(value: unknown): value is ResearchInstrumentId {
  return typeof value === "string" && Object.hasOwn(INSTRUMENT_SYMBOLS, value);
}

function isBrokerSymbol(value: unknown): value is ResearchBrokerSymbol {
  return typeof value === "string" && APPROVED_SYMBOLS.has(value);
}

function isPortfolioVerification(value: unknown): value is PortfolioVerification {
  return value === "BROKER_VERIFIED"
    || value === "OPERATOR_DECLARED"
    || value === "UNKNOWN";
}

function isEvidenceIds(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((id) => isShortString(id));
}

function readIdentity(raw: Record<string, unknown>): RoleParseResult<SpecialistIdentity> {
  const candidateId = readOwn(raw, "candidateId");
  if (!isShortString(candidateId)) return malformed();
  const instrumentId = readOwn(raw, "instrumentId");
  if (!isInstrumentId(instrumentId)) {
    return Object.freeze({ ok: false, reasonCode: "SPECIALIST_INSTRUMENT_NOT_APPROVED" as const });
  }
  const brokerSymbol = readOwn(raw, "brokerSymbol");
  if (!isBrokerSymbol(brokerSymbol)) {
    return Object.freeze({ ok: false, reasonCode: "SPECIALIST_SYMBOL_NOT_APPROVED" as const });
  }
  const allowed = INSTRUMENT_SYMBOLS[instrumentId] as readonly string[];
  if (!allowed.includes(brokerSymbol)) {
    return Object.freeze({ ok: false, reasonCode: "SPECIALIST_SYMBOL_NOT_APPROVED" as const });
  }
  const direction = readOwn(raw, "direction");
  if (!isDirection(direction)) {
    return Object.freeze({ ok: false, reasonCode: "SPECIALIST_DIRECTION_INVALID" as const });
  }
  return ok(Object.freeze({ candidateId, instrumentId, brokerSymbol, direction }));
}

function parseMarketScanner(raw: unknown): RoleParseResult<MarketScannerSpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, MARKET_SCANNER_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.market_scanner") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const entryPrice = readOwn(raw, "entryPrice");
  const gate = readOwn(raw, "dataQualityGate");
  const score = readOwn(raw, "dataQualityScore");
  const evidence = readOwn(raw, "evidenceIds");
  if (!isPositiveFinite(entryPrice) || !isGate(gate) || !isScore(score) || !isEvidenceIds(evidence)) {
    return malformed();
  }
  return ok(Object.freeze({
    role: "research.market_scanner" as const,
    ...identity.report,
    entryPrice,
    dataQualityGate: gate,
    dataQualityScore: score,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function parseTiming(raw: unknown): RoleParseResult<TimingSpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, TIMING_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.timing") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const structureGate = readOwn(raw, "structureGate");
  const structureScore = readOwn(raw, "structureScore");
  const confirmationGate = readOwn(raw, "confirmationGate");
  const confirmationScore = readOwn(raw, "confirmationScore");
  const entryGate = readOwn(raw, "entryGate");
  const entryScore = readOwn(raw, "entryScore");
  const evidence = readOwn(raw, "evidenceIds");
  if (!isGate(structureGate) || !isScore(structureScore)
      || !isGate(confirmationGate) || !isScore(confirmationScore)
      || !isGate(entryGate) || !isScore(entryScore)
      || !isEvidenceIds(evidence)) {
    return malformed();
  }
  return ok(Object.freeze({
    role: "research.timing" as const,
    ...identity.report,
    structureGate,
    structureScore,
    confirmationGate,
    confirmationScore,
    entryGate,
    entryScore,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function parseStrategy(raw: unknown): RoleParseResult<StrategySpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, STRATEGY_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.strategy") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const gate = readOwn(raw, "strategyGate");
  const score = readOwn(raw, "strategyScore");
  const evidence = readOwn(raw, "evidenceIds");
  if (!isGate(gate) || !isScore(score) || !isEvidenceIds(evidence)) return malformed();
  return ok(Object.freeze({
    role: "research.strategy" as const,
    ...identity.report,
    strategyGate: gate,
    strategyScore: score,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function parseNewsMacro(raw: unknown): RoleParseResult<NewsMacroSpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, NEWS_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.news_macro") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const gate = readOwn(raw, "eventRiskGate");
  const score = readOwn(raw, "eventRiskScore");
  const evidence = readOwn(raw, "evidenceIds");
  if (!isGate(gate) || !isScore(score) || !isEvidenceIds(evidence)) return malformed();
  return ok(Object.freeze({
    role: "research.news_macro" as const,
    ...identity.report,
    eventRiskGate: gate,
    eventRiskScore: score,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function parseRiskPortfolio(raw: unknown): RoleParseResult<RiskPortfolioSpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, RISK_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.risk_portfolio") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const stopLoss = readOwn(raw, "stopLoss");
  const targetPrice = readOwn(raw, "targetPrice");
  const rewardRisk = readOwn(raw, "rewardRisk");
  const plannedRiskCents = readOwn(raw, "plannedRiskCents");
  const stopAndRRGate = readOwn(raw, "stopAndRRGate");
  const stopAndRRScore = readOwn(raw, "stopAndRRScore");
  const rawTolerance = readOwn(raw, "conflictTolerance");
  const conflictObservation = readOwn(raw, "conflictObservation");
  const portfolioVerification = readOwn(raw, "portfolioVerification");
  const veto = readOwn(raw, "veto");
  const vetoReason = readOwn(raw, "vetoReason");
  const evidence = readOwn(raw, "evidenceIds");
  if (!isPositiveFinite(stopLoss) || !isPositiveFinite(targetPrice)
      || !isFiniteNumber(rewardRisk) || rewardRisk < 0
      || !Number.isSafeInteger(plannedRiskCents) || (plannedRiskCents as number) < 0
      || !isGate(stopAndRRGate) || !isScore(stopAndRRScore)
      || !isBoundedJsonShape(conflictObservation)
      || !isPortfolioVerification(portfolioVerification)
      || typeof veto !== "boolean"
      || (vetoReason !== null && !isShortString(vetoReason))
      || !isEvidenceIds(evidence)) {
    return malformed();
  }
  let conflictTolerance: ConflictToleranceValue | null = null;
  if (rawTolerance !== null) {
    if (!isConflictToleranceValue(rawTolerance)) return malformed();
    conflictTolerance = Object.freeze({
      dimension: rawTolerance.dimension,
      unit: rawTolerance.unit,
      value: rawTolerance.value,
    });
  }
  return ok(Object.freeze({
    role: "research.risk_portfolio" as const,
    ...identity.report,
    stopLoss,
    targetPrice,
    rewardRisk,
    plannedRiskCents: plannedRiskCents as number,
    stopAndRRGate,
    stopAndRRScore,
    conflictTolerance,
    conflictObservation,
    portfolioVerification,
    veto,
    vetoReason,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function parseMasterSynth(raw: unknown): RoleParseResult<MasterSynthSpecialistReport> {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, MASTER_SYNTH_KEYS)) return malformed();
  if (readOwn(raw, "role") !== "research.master_synth") return malformed();
  const identity = readIdentity(raw);
  if (!identity.ok) return identity;
  const synthesisConfirmed = readOwn(raw, "synthesisConfirmed");
  const evidence = readOwn(raw, "evidenceIds");
  if (typeof synthesisConfirmed !== "boolean" || !isEvidenceIds(evidence)) return malformed();
  return ok(Object.freeze({
    role: "research.master_synth" as const,
    ...identity.report,
    synthesisConfirmed,
    evidenceIds: Object.freeze([...evidence]),
  }));
}

function unique<T extends string>(values: readonly T[]): readonly T[] {
  const seen = new Set<T>();
  const result: T[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return Object.freeze(result);
}

function emptyAssembly(index: number, reasonCodes: readonly SpecialistAssemblyReasonCode[]): SpecialistAssembly {
  return Object.freeze({
    index,
    candidateId: null,
    instrumentId: null,
    brokerSymbol: null,
    direction: null,
    candidate: null,
    reasonCodes: Object.freeze([...reasonCodes]),
    evidenceIds: Object.freeze([]),
    failClosed: true,
  });
}

function collectEvidence(parsed: ParsedReports, failedRoles: ReadonlySet<ResearchRoleId>): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (ids: readonly string[]): void => {
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
  };
  if (parsed.marketScanner && !failedRoles.has("research.market_scanner")) add(parsed.marketScanner.evidenceIds);
  if (parsed.newsMacro && !failedRoles.has("research.news_macro")) add(parsed.newsMacro.evidenceIds);
  if (parsed.strategy && !failedRoles.has("research.strategy")) add(parsed.strategy.evidenceIds);
  if (parsed.timing && !failedRoles.has("research.timing")) add(parsed.timing.evidenceIds);
  if (parsed.riskPortfolio && !failedRoles.has("research.risk_portfolio")) add(parsed.riskPortfolio.evidenceIds);
  if (parsed.masterSynth && !failedRoles.has("research.master_synth")) add(parsed.masterSynth.evidenceIds);
  return Object.freeze(result);
}

/**
 * Assemble one untrusted specialist bundle into a fail-closed candidate.
 * Malformed identities return an empty assembly; valid identities always
 * produce a candidate so `evaluateCandidateRun` can reject it explicitly.
 */
export function assembleSpecialistReport(bundle: unknown, index = 0): SpecialistAssembly {
  const reasons: SpecialistAssemblyReasonCode[] = [];
  const fail = (code: SpecialistAssemblyReasonCode): void => {
    if (!reasons.includes(code)) reasons.push(code);
  };

  if (!isBoundedJsonShape(bundle)) {
    fail("SPECIALIST_ROLE_UNBOUNDED");
    return emptyAssembly(index, reasons);
  }
  if (!isPlainRecord(bundle)) {
    fail("SPECIALIST_ROLE_MALFORMED");
    return emptyAssembly(index, reasons);
  }
  for (const key of Object.keys(bundle)) {
    if (!ROLE_IDS.has(key)) {
      fail("SPECIALIST_ROLE_MALFORMED");
      return emptyAssembly(index, reasons);
    }
  }

  const parsed: ParsedReports = {
    marketScanner: null,
    timing: null,
    strategy: null,
    newsMacro: null,
    riskPortfolio: null,
    masterSynth: null,
  };
  const failedRoles = new Set<ResearchRoleId>();

  for (const role of RESEARCH_ROLE_IDS) {
    const raw = readOwn(bundle, role);
    if (raw === undefined) {
      failedRoles.add(role);
      fail("SPECIALIST_ROLE_MISSING");
      continue;
    }
    switch (role) {
      case "research.market_scanner": {
        const result = parseMarketScanner(raw);
        if (result.ok) parsed.marketScanner = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
      case "research.timing": {
        const result = parseTiming(raw);
        if (result.ok) parsed.timing = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
      case "research.strategy": {
        const result = parseStrategy(raw);
        if (result.ok) parsed.strategy = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
      case "research.news_macro": {
        const result = parseNewsMacro(raw);
        if (result.ok) parsed.newsMacro = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
      case "research.risk_portfolio": {
        const result = parseRiskPortfolio(raw);
        if (result.ok) parsed.riskPortfolio = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
      case "research.master_synth": {
        const result = parseMasterSynth(raw);
        if (result.ok) parsed.masterSynth = result.report;
        else { failedRoles.add(role); fail(result.reasonCode); }
        break;
      }
    }
  }

  const identities: Array<{ role: ResearchRoleId; identity: SpecialistIdentity }> = [];
  if (parsed.marketScanner && !failedRoles.has("research.market_scanner")) identities.push({ role: "research.market_scanner", identity: parsed.marketScanner });
  if (parsed.newsMacro && !failedRoles.has("research.news_macro")) identities.push({ role: "research.news_macro", identity: parsed.newsMacro });
  if (parsed.strategy && !failedRoles.has("research.strategy")) identities.push({ role: "research.strategy", identity: parsed.strategy });
  if (parsed.timing && !failedRoles.has("research.timing")) identities.push({ role: "research.timing", identity: parsed.timing });
  if (parsed.riskPortfolio && !failedRoles.has("research.risk_portfolio")) identities.push({ role: "research.risk_portfolio", identity: parsed.riskPortfolio });
  if (parsed.masterSynth && !failedRoles.has("research.master_synth")) identities.push({ role: "research.master_synth", identity: parsed.masterSynth });

  if (identities.length === 0) return emptyAssembly(index, reasons);

  const chosen = identities[0]!.identity;
  const distinct = new Set(identities.map(({ identity }) =>
    `${identity.candidateId}\u0000${identity.instrumentId}\u0000${identity.brokerSymbol}\u0000${identity.direction}`,
  ));
  if (distinct.size > 1) {
    fail("SPECIALIST_IDENTITY_CONFLICT");
    for (const role of RESEARCH_ROLE_IDS) failedRoles.add(role);
  }

  const masterParsed = parsed.masterSynth !== null && !failedRoles.has("research.master_synth");
  const synthesisConfirmed = masterParsed && parsed.masterSynth!.synthesisConfirmed === true;
  if (!synthesisConfirmed) {
    if (masterParsed) fail("SPECIALIST_SYNTHESIS_NOT_CONFIRMED");
    for (const role of RESEARCH_ROLE_IDS) failedRoles.add(role);
  }

  let riskVeto = false;
  const riskOk = parsed.riskPortfolio !== null && !failedRoles.has("research.risk_portfolio");
  if (riskOk) {
    const risk = parsed.riskPortfolio!;
    if (risk.veto || risk.plannedRiskCents > MAX_PLANNED_RISK_CENTS || risk.stopAndRRGate !== "PASS") {
      riskVeto = true;
      fail("SPECIALIST_RISK_VETO");
    }
  }

  const timingOk = parsed.timing !== null && !failedRoles.has("research.timing");
  const strategyOk = parsed.strategy !== null && !failedRoles.has("research.strategy");
  const newsOk = parsed.newsMacro !== null && !failedRoles.has("research.news_macro");
  const scannerOk = parsed.marketScanner !== null && !failedRoles.has("research.market_scanner");
  const riskRoleOk = parsed.riskPortfolio !== null && !failedRoles.has("research.risk_portfolio");

  const scorecard: ResearchScorecard = Object.freeze({
    structure: timingOk ? parsed.timing!.structureScore : 0,
    strategy: strategyOk ? parsed.strategy!.strategyScore : 0,
    confirmation: timingOk ? parsed.timing!.confirmationScore : 0,
    entry: timingOk ? parsed.timing!.entryScore : 0,
    stopAndRR: riskRoleOk ? parsed.riskPortfolio!.stopAndRRScore : 0,
    eventRisk: newsOk ? parsed.newsMacro!.eventRiskScore : 0,
    dataQuality: scannerOk ? parsed.marketScanner!.dataQualityScore : 0,
  });

  const gates: MandatoryGateResults = Object.freeze({
    structure: timingOk ? parsed.timing!.structureGate : "UNKNOWN",
    strategy: strategyOk ? parsed.strategy!.strategyGate : "UNKNOWN",
    confirmation: timingOk ? parsed.timing!.confirmationGate : "UNKNOWN",
    entry: timingOk ? parsed.timing!.entryGate : "UNKNOWN",
    stopAndRR: riskVeto ? "FAIL" : (riskRoleOk ? parsed.riskPortfolio!.stopAndRRGate : "UNKNOWN"),
    eventRisk: newsOk ? parsed.newsMacro!.eventRiskGate : "UNKNOWN",
    dataQuality: scannerOk ? parsed.marketScanner!.dataQualityGate : "UNKNOWN",
    conflictTolerance: "UNKNOWN",
  });

  const evidenceIds = collectEvidence(parsed, failedRoles);
  const candidate: ResearchCandidateInput = Object.freeze({
    candidateId: chosen.candidateId,
    instrumentId: chosen.instrumentId,
    brokerSymbol: chosen.brokerSymbol,
    explicitlySelected: false,
    direction: chosen.direction,
    entryPrice: scannerOk ? parsed.marketScanner!.entryPrice : 0,
    stopLoss: riskRoleOk ? parsed.riskPortfolio!.stopLoss : null,
    targetPrice: riskRoleOk ? parsed.riskPortfolio!.targetPrice : null,
    rewardRisk: riskRoleOk ? parsed.riskPortfolio!.rewardRisk : null,
    plannedRiskCents: riskRoleOk ? parsed.riskPortfolio!.plannedRiskCents : 0,
    scorecard,
    gates,
    conflictTolerance: riskRoleOk ? parsed.riskPortfolio!.conflictTolerance : null,
    conflictObservation: riskRoleOk ? parsed.riskPortfolio!.conflictObservation : null,
    portfolioVerification: riskRoleOk ? parsed.riskPortfolio!.portfolioVerification : "UNKNOWN",
    evidenceIds,
  });

  return Object.freeze({
    index,
    candidateId: chosen.candidateId,
    instrumentId: chosen.instrumentId,
    brokerSymbol: chosen.brokerSymbol,
    direction: chosen.direction,
    candidate,
    reasonCodes: Object.freeze([...reasons]),
    evidenceIds,
    failClosed: failedRoles.size > 0 || riskVeto,
  });
}

function isResearchEligible(candidate: ScoredCandidate): boolean {
  if (candidate.totalScore < ACTIONABLE_SCORE_THRESHOLD) return false;
  if (candidate.portfolioVerification !== "BROKER_VERIFIED") return false;
  if (!MANDATORY_GATE_IDS.every((id) => candidate.gates[id] === "PASS")) return false;
  const { entryPrice, stopLoss, targetPrice, rewardRisk, plannedRiskCents } = candidate;
  if (!isPositiveFinite(entryPrice)) return false;
  if (stopLoss === null || !isPositiveFinite(stopLoss)) return false;
  if (targetPrice === null || !isPositiveFinite(targetPrice)) return false;
  if (rewardRisk === null || !isFiniteNumber(rewardRisk) || rewardRisk < MIN_REWARD_RISK) return false;
  if (!Number.isSafeInteger(plannedRiskCents) || plannedRiskCents <= 0 || plannedRiskCents > MAX_PLANNED_RISK_CENTS) return false;
  if (!Array.isArray(candidate.evidenceIds) || candidate.evidenceIds.length === 0) return false;
  if (candidate.direction === "BUY") {
    if (!(stopLoss < entryPrice && targetPrice > entryPrice)) return false;
  } else if (candidate.direction === "SELL") {
    if (!(stopLoss > entryPrice && targetPrice < entryPrice)) return false;
  } else {
    return false;
  }
  const risk = Math.abs(entryPrice - stopLoss);
  const reward = Math.abs(targetPrice - entryPrice);
  if (!isFiniteNumber(risk) || risk <= 0 || !isFiniteNumber(reward)) return false;
  const computed = reward / risk;
  return isFiniteNumber(computed) && computed >= MIN_REWARD_RISK;
}

function buildSelection(candidate: ScoredCandidate, contractActionable: boolean): SpecialistSelection {
  const stopLoss = candidate.stopLoss;
  const targetPrice = candidate.targetPrice;
  const rewardRisk = candidate.rewardRisk;
  if (stopLoss === null || targetPrice === null || rewardRisk === null) {
    throw new TypeError("SPECIALIST_SELECTION_INVALID");
  }
  return Object.freeze({
    candidate,
    candidateId: candidate.candidateId,
    instrumentId: candidate.instrumentId,
    brokerSymbol: candidate.brokerSymbol,
    direction: candidate.direction,
    entryPrice: candidate.entryPrice,
    stopLoss,
    targetPrice,
    rewardRisk,
    plannedRiskCents: candidate.plannedRiskCents,
    totalScore: candidate.totalScore,
    evidenceIds: Object.freeze([...candidate.evidenceIds]),
    contractActionable,
    researchEligible: true,
  });
}

/**
 * Assemble every bundle, rank survivors with `evaluateCandidateRun`, select at
 * most one candidate for human review, and bind it to the coordinator.
 *
 * The authoritative research contract returns `NO_TRADE` while the provenance
 * switches are false, so `contractActionable` is normally false. The pipeline
 * still recommends the top research-eligible survivor for `REVIEW_ONLY`; that
 * label is not execution authority and `authorizesExecution` stays false.
 */
export function runSpecialistPipeline(
  bundles: readonly unknown[],
  options: SpecialistPipelineOptions,
): SpecialistPipelineResult {
  const assemblies = Object.freeze(
    bundles.map((bundle, index) => assembleSpecialistReport(bundle, index)),
  );
  const candidates = assemblies
    .map((assembly) => assembly.candidate)
    .filter((candidate): candidate is ResearchCandidateInput => candidate !== null);
  const runResult = evaluateCandidateRun(candidates, options.conflictTolerancePolicy);
  const top = runResult.candidates[0];
  const contractActionable = runResult.decision === "RECOMMEND_REVIEW"
    && top?.tier === "ACTIONABLE_RESEARCH_CANDIDATE";
  const researchEligible = top !== undefined && isResearchEligible(top);
  const selected = top !== undefined && (contractActionable || researchEligible)
    ? buildSelection(top, contractActionable)
    : null;
  const reviewStatus: CandidateReviewStatus = selected !== null
    ? "RECOMMEND_REVIEW"
    : assemblies.length > 0
      ? "NO_TRADE"
      : "NOT_EVALUATED";
  const decisionCandidateId = selected?.candidateId
    ?? top?.candidateId
    ?? assemblies.find((assembly) => assembly.candidateId !== null)?.candidateId
    ?? "unknown";
  const decision = evaluateCandidateDecision({
    candidateId: decisionCandidateId,
    reviewStatus,
    observation: options.observation,
  });
  const rejectionCodes = unique(assemblies.flatMap((assembly) => assembly.reasonCodes));
  const reasonCodes = unique([
    ...runResult.reasonCodes,
    ...decision.reasons,
    ...rejectionCodes,
  ]);
  const runId = options.runId !== undefined && options.runId.length > 0
    ? options.runId
    : `specialist-run:${assemblies.map((assembly) => assembly.candidateId ?? "invalid").join("|")}`;

  return Object.freeze({
    runId,
    runResult,
    assemblies,
    selected,
    reviewStatus,
    decision,
    reasonCodes,
    rejectionCodes,
    evidenceIds: selected !== null ? selected.evidenceIds : Object.freeze([]),
    authorizesExecution: false as const,
  });
}

/** Deterministic, human-readable decision summary. No execution authority. */
export function formatSpecialistDecisionSummary(
  result: SpecialistPipelineResult,
): SpecialistDecisionSummary {
  const selected = result.selected;
  const base = {
    decision: result.decision.decision,
    reviewStatus: result.reviewStatus,
    authorizesExecution: false as const,
    authorization: "NOT_ISSUED" as const,
  };
  if (selected !== null) {
    return Object.freeze({
      ...base,
      candidateId: selected.candidateId,
      brokerSymbol: selected.brokerSymbol,
      direction: selected.direction,
      entryPrice: selected.entryPrice,
      stopLoss: selected.stopLoss,
      targetPrice: selected.targetPrice,
      rewardRisk: selected.rewardRisk,
      totalScore: selected.totalScore,
      evidenceIds: Object.freeze([...selected.evidenceIds]),
      reasonCodes: Object.freeze([...result.reasonCodes]),
      rejectionCodes: Object.freeze([...result.rejectionCodes]),
    });
  }
  return Object.freeze({
    ...base,
    candidateId: null,
    brokerSymbol: null,
    direction: null,
    entryPrice: null,
    stopLoss: null,
    targetPrice: null,
    rewardRisk: null,
    totalScore: null,
    evidenceIds: Object.freeze([]),
    reasonCodes: Object.freeze([...result.reasonCodes]),
    rejectionCodes: Object.freeze([...result.rejectionCodes]),
  });
}

/**
 * Build a deterministic `EvidenceJournalRecord` for the multi-agent run.
 * The caller supplies chain position (`seq`, `prevHash`) and the evaluation
 * clock; this helper performs no persistence and issues no authority.
 */
export function buildSpecialistEvidenceJournalRecord(
  input: SpecialistJournalRecordInput,
): EvidenceJournalRecord {
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) {
    throw new RangeError("seq must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.clockMs) || input.clockMs < 0) {
    throw new RangeError("clockMs must be a non-negative safe integer");
  }
  if (!isShortString(input.prevHash)) {
    throw new TypeError("prevHash must be a non-empty bounded string");
  }
  const kind = input.kind ?? "RESEARCH_SPECIALIST_PIPELINE";
  const actor = input.actor ?? "research.specialist_pipeline";
  if (!isShortString(kind) || !isShortString(actor)) {
    throw new TypeError("kind and actor must be non-empty bounded strings");
  }
  if (!isShortString(input.result.runId)) {
    throw new TypeError("runId must be a non-empty bounded string");
  }

  const selected = input.result.selected;
  const payload = Object.freeze({
    clockMs: input.clockMs,
    decision: input.result.decision.decision,
    reviewStatus: input.result.reviewStatus,
    candidateId: selected?.candidateId ?? null,
    instrumentId: selected?.instrumentId ?? null,
    brokerSymbol: selected?.brokerSymbol ?? null,
    direction: selected?.direction ?? null,
    entryPrice: selected?.entryPrice ?? null,
    stopLoss: selected?.stopLoss ?? null,
    targetPrice: selected?.targetPrice ?? null,
    rewardRisk: selected?.rewardRisk ?? null,
    plannedRiskCents: selected?.plannedRiskCents ?? null,
    totalScore: selected?.totalScore ?? null,
    evidenceIds: Object.freeze(selected !== null ? [...selected.evidenceIds] : []),
    reasonCodes: Object.freeze([...input.result.reasonCodes]),
    rejectionCodes: Object.freeze([...input.result.rejectionCodes]),
    authorizesExecution: false as const,
    authorization: "NOT_ISSUED" as const,
  });

  const runId = input.result.runId;
  const runToken = canonicalDigest({ runId }).slice(0, 16);
  const recordId = `specialist:${runToken}:${input.seq}`;
  const recordHash = canonicalDigest({
    seq: input.seq,
    recordId,
    runId,
    kind,
    actor,
    payload,
    prevHash: input.prevHash,
    clockMs: input.clockMs,
  });

  return Object.freeze({
    seq: input.seq,
    recordId,
    runId,
    kind,
    actor,
    payload,
    prevHash: input.prevHash,
    recordHash,
  });
}
