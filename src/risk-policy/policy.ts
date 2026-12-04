/**
 * Deterministic, side-effect-free ExnessAI risk policy.
 *
 * This module evaluates research candidates and state snapshots. It has no
 * broker client, no network access, no order function, and no ability to
 * authorize or execute a trade. A successful evaluation is only a request for
 * explicit human approval.
 */
import {
  MARKET_INSTRUMENTS,
  instrumentIdForSymbol,
  isApprovedSymbol,
  type ApprovedInstrumentId,
  type ApprovedMarketSymbol,
} from "../market-data/contract.js";
import { MAX_PLANNED_RISK_USD, MIN_REWARD_RISK } from "./limits.js";

/**
 * `MAX_PLANNED_RISK_USD` was previously defined and exported here. It is now
 * defined once in `./limits.ts` and re-exported for compatibility, so existing
 * importers keep working without a second definition.
 */
export { MAX_PLANNED_RISK_USD };

/** Fixed design limits; these are constants, not permissive configuration. */
export const MAX_OPEN_POSITIONS = 1;
export const DEFAULT_DAILY_LOSS_LIMIT_USD = 20;
export const DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT = false;

/**
 * Explicit trust limitations of the current module. These are not capabilities:
 * every `false` means the corresponding production control does not exist.
 * Do not present this policy as a trusted gateway.
 */
export const RISK_POLICY_TRUST = Object.freeze({
  advisoryOnly: true,
  brokerPositionReconciliation: false,
  verifiedMonetaryRisk: false,
  durableDailyLedger: false,
  authenticatedHumanApproval: false,
  productionExecutionGateway: false,
  demoAccountVerification: false,
  executionPermitted: false,
} as const);

export const RISK_POLICY = Object.freeze({
  approvedInstrumentCount: Object.keys(MARKET_INSTRUMENTS).length,
  maxPlannedRiskUsd: MAX_PLANNED_RISK_USD,
  defaultDailyLossLimitUsd: DEFAULT_DAILY_LOSS_LIMIT_USD,
  dailyLossLimitActiveByDefault: DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
  maxOpenPositions: MAX_OPEN_POSITIONS,
  stopLossRequired: true,
  humanApprovalRequired: true,
  demoOnly: true,
  liveTradingPermitted: false,
  trust: RISK_POLICY_TRUST,
});

export type RiskReasonCode =
  | "CONFIG_INVALID"
  | "SYMBOL_NOT_APPROVED"
  | "DIRECTION_INVALID"
  | "PRICE_INVALID"
  | "STOP_INVALID"
  | "TAKE_PROFIT_INVALID"
  | "REWARD_RISK_TOO_LOW"
  | "RISK_INVALID"
  | "RISK_LIMIT_EXCEEDED"
  | "POSITION_STATE_UNKNOWN"
  | "POSITION_LIMIT_REACHED"
  | "DAILY_PNL_UNKNOWN"
  | "DAILY_LOSS_LIMIT_REACHED";

/**
 * Advisory, agent-supplied input snapshot. Every monetary and position value
 * in this record is a claim made by the strategy or agent that produced it and
 * is not independently verified against a broker.
 *
 * - `plannedRiskUsd` is a caller estimate, not a broker-calculated loss.
 * - `openPositions` is a caller snapshot, not authoritative broker state.
 *
 * Daily-loss policy state deliberately does **not** appear here. It is supplied
 * separately by the host (see `HostDailyLossPolicy`), so an agent cannot
 * disable the control or assert that it is satisfied.
 */
export interface RiskEvaluationInput {
  readonly candidate: {
    readonly symbol: unknown;
    readonly direction: unknown;
    readonly entryPrice: unknown;
    readonly stopLoss: unknown;
    readonly takeProfit?: unknown;
    readonly plannedRiskUsd: unknown;
  };
  readonly portfolio: {
    readonly openPositions: unknown;
  };
}

/**
 * Host-owned daily-loss policy, passed on a second parameter by the
 * composition root — never merged into `RiskEvaluationInput`.
 *
 * This is a structural separation, not a cryptographic one: code inside the
 * same process can construct this record. It exists so that ordinary agent
 * payloads cannot carry an activation switch, and so that a malformed or
 * agent-shaped host record fails closed instead of permitting a trade.
 *
 * `dailyPnlUsd` is a host-supplied figure. No durable ledger exists yet, so a
 * value supplied here is unverified and must not be presented as proof of
 * account-wide daily loss.
 */
export interface HostDailyLossPolicy {
  readonly dailyLossLimitUsd: number;
  readonly dailyLossLimitActive: boolean;
  readonly dailyPnlUsd?: number | null;
}

/**
 * Default host policy: the $20 limit is the design reference and stays
 * inactive until demo performance is reviewed. Because this record is created
 * here, no caller can weaken it by supplying an alternative default.
 */
export const DEFAULT_HOST_DAILY_LOSS_POLICY: HostDailyLossPolicy = Object.freeze({
  dailyLossLimitUsd: DEFAULT_DAILY_LOSS_LIMIT_USD,
  dailyLossLimitActive: DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
});

/**
 * How the daily-loss control was satisfied for an approval request.
 *
 * - `INACTIVE_BY_HOST_POLICY` — the host has not activated the control.
 * - `HOST_STATE_WITHIN_LIMIT` — the host activated it and supplied a PnL
 *   figure inside the limit. That figure is host-asserted, not ledger-verified.
 */
export type DailyLossState = "INACTIVE_BY_HOST_POLICY" | "HOST_STATE_WITHIN_LIMIT";

/**
 * Advisory human-approval request. `PENDING_HUMAN_APPROVAL` is not an
 * authorization, approval record, credential, or execution instruction.
 */
export interface RiskApprovalRequest {
  readonly decision: "PENDING_HUMAN_APPROVAL";
  readonly executionPermitted: false;
  readonly authorization: "NOT_GRANTED";
  readonly requiresHumanApproval: true;
  readonly advisoryOnly: true;
  readonly approvalIsAuthorization: false;
  readonly brokerVerifiedState: false;
  readonly verifiedMonetaryRisk: false;
  readonly durableDailyLedger: false;
  readonly instrumentId: ApprovedInstrumentId;
  readonly symbol: ApprovedMarketSymbol;
  readonly direction: "BUY" | "SELL";
  readonly plannedRiskUsd: number;
  readonly maxPlannedRiskUsd: number;
  /** Reward-to-risk computed from the validated prices, not from the caller. */
  readonly rewardRisk: number;
  /**
   * The ratio above is a gross price-only metric. Net reward-to-risk is not
   * implemented: no spread, commission, fee, swap, financing, slippage or
   * account-currency conversion is included. A passing `rewardRisk` does not
   * satisfy the approved minimum net R:R requirement.
   */
  readonly rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS";
  /**
   * F-02 is deferred: `plannedRiskUsd` is a claim, not a computed loss. This
   * marker exists so a consumer cannot mistake the value for verified risk.
   */
  readonly plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED";
  readonly dailyLossLimitActive: boolean;
  readonly dailyLossState: DailyLossState;
}

export interface RiskRejection {
  readonly decision: "REJECT";
  readonly executionPermitted: false;
  readonly reasonCode: RiskReasonCode;
}

export type RiskDecision = RiskApprovalRequest | RiskRejection;

/**
 * Evaluate the fixed risk policy in a deterministic order and fail closed at
 * the first failed check. Missing or malformed values reject; nothing is
 * coerced, defaulted permissively, or retried.
 *
 * `hostDailyLoss` is host-owned state. It is deliberately a separate parameter
 * so an agent payload cannot carry an activation switch. When the host has not
 * activated the control, no daily-loss figure is required or consulted. When
 * it has, a trusted figure must be present; a missing figure rejects rather
 * than being treated as zero.
 */
export function evaluateRiskPolicy(
  input: RiskEvaluationInput,
  hostDailyLoss: HostDailyLossPolicy = DEFAULT_HOST_DAILY_LOSS_POLICY,
): RiskDecision {
  if (suppliesUntrustedDailyLossField(input)) return reject("CONFIG_INVALID");
  const host = readHostDailyLoss(hostDailyLoss);
  if (!host.ok) return reject(host.reasonCode);
  if (!isPositiveFinite(MAX_PLANNED_RISK_USD)) return reject("CONFIG_INVALID");

  const candidate = input?.candidate;
  if (!isRecord(candidate)) return reject("SYMBOL_NOT_APPROVED");
  if (!isApprovedSymbol(candidate.symbol)) return reject("SYMBOL_NOT_APPROVED");
  let instrumentId: ApprovedInstrumentId;
  try {
    instrumentId = instrumentIdForSymbol(candidate.symbol);
  } catch {
    // A missing or inconsistent approved-symbol mapping must not escape as an
    // exception or produce an approval request.
    return reject("SYMBOL_NOT_APPROVED");
  }

  const direction = candidate.direction;
  if (direction !== "BUY" && direction !== "SELL") return reject("DIRECTION_INVALID");

  const entryPrice = candidate.entryPrice;
  const stopLoss = candidate.stopLoss;
  if (!isPositiveFinite(entryPrice) || !isPositiveFinite(stopLoss)) return reject("PRICE_INVALID");
  if (direction === "BUY" ? stopLoss >= entryPrice : stopLoss <= entryPrice) {
    return reject("STOP_INVALID");
  }

  const takeProfit = candidate.takeProfit;
  if (!isPositiveFinite(takeProfit)) return reject("TAKE_PROFIT_INVALID");
  if (direction === "BUY" ? takeProfit <= entryPrice : takeProfit >= entryPrice) {
    return reject("TAKE_PROFIT_INVALID");
  }

  // Directional distances. The side checks above already guarantee both are
  // strictly positive; the guards below catch overflow to a non-finite value.
  const riskDistance = direction === "BUY" ? entryPrice - stopLoss : stopLoss - entryPrice;
  const rewardDistance = direction === "BUY" ? takeProfit - entryPrice : entryPrice - takeProfit;
  if (!isPositiveFinite(riskDistance) || !isPositiveFinite(rewardDistance)) {
    return reject("PRICE_INVALID");
  }
  const rewardRisk = rewardDistance / riskDistance;
  if (!Number.isFinite(rewardRisk)) return reject("PRICE_INVALID");
  if (rewardRisk < MIN_REWARD_RISK) return reject("REWARD_RISK_TOO_LOW");

  const plannedRiskUsd = candidate.plannedRiskUsd;
  if (!isPositiveFinite(plannedRiskUsd)) return reject("RISK_INVALID");
  if (plannedRiskUsd > MAX_PLANNED_RISK_USD) return reject("RISK_LIMIT_EXCEEDED");

  const portfolio = input?.portfolio;
  if (!isRecord(portfolio)) return reject("POSITION_STATE_UNKNOWN");
  const openPositions = portfolio.openPositions;
  if (typeof openPositions !== "number" || !Number.isInteger(openPositions) || openPositions < 0) {
    return reject("POSITION_STATE_UNKNOWN");
  }
  if (openPositions >= MAX_OPEN_POSITIONS) return reject("POSITION_LIMIT_REACHED");

  if (host.active && host.pnlUsd <= -host.limitUsd) {
    return reject("DAILY_LOSS_LIMIT_REACHED");
  }

  return Object.freeze({
    decision: "PENDING_HUMAN_APPROVAL",
    executionPermitted: false,
    authorization: "NOT_GRANTED",
    requiresHumanApproval: true,
    advisoryOnly: true,
    approvalIsAuthorization: false,
    brokerVerifiedState: false,
    verifiedMonetaryRisk: false,
    durableDailyLedger: false,
    instrumentId,
    symbol: candidate.symbol,
    direction,
    plannedRiskUsd,
    maxPlannedRiskUsd: MAX_PLANNED_RISK_USD,
    rewardRisk,
    rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS",
    plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED",
    dailyLossLimitActive: host.active,
    dailyLossState: host.active ? "HOST_STATE_WITHIN_LIMIT" : "INACTIVE_BY_HOST_POLICY",
  });
}

export const EMERGENCY_ACTIONS = Object.freeze([
  "BLOCK_NEW_ENTRIES",
  "LOCK_EXECUTION_GATEWAY",
  "PRESERVE_EVIDENCE",
  "ALERT_OPERATOR",
  "REQUIRE_HUMAN_AUTHORIZATION_BEFORE_CLOSE",
  "NEVER_AUTO_RETRY_AMBIGUOUS",
] as const);

export type EmergencyAction = (typeof EMERGENCY_ACTIONS)[number];
export type EmergencyTrigger =
  | "EXCESSIVE_RISK"
  | "MISSING_OR_INCORRECT_STOP"
  | "UNCERTAIN_EXECUTION";

export const EMERGENCY_TRIGGERS = Object.freeze([
  "EXCESSIVE_RISK",
  "MISSING_OR_INCORRECT_STOP",
  "UNCERTAIN_EXECUTION",
] as const);

export interface EmergencyResponse {
  readonly trigger: EmergencyTrigger;
  readonly actions: readonly EmergencyAction[];
  readonly automaticClosePermitted: false;
  readonly automaticRetryPermitted: false;
  readonly requiresHumanAuthorizationToClose: true;
  readonly advisoryOnly: true;
  readonly gatewayImplemented: false;
  readonly executionPermitted: false;
}

/**
 * Return the approved emergency policy. An unrecognized trigger is treated as
 * an uncertain execution and still produces the full fail-closed response.
 */
export function emergencyResponse(trigger: unknown): EmergencyResponse {
  const normalized = EMERGENCY_TRIGGERS.includes(trigger as EmergencyTrigger)
    ? (trigger as EmergencyTrigger)
    : "UNCERTAIN_EXECUTION";
  return Object.freeze({
    trigger: normalized,
    actions: EMERGENCY_ACTIONS,
    automaticClosePermitted: false,
    automaticRetryPermitted: false,
    requiresHumanAuthorizationToClose: true,
    advisoryOnly: true,
    gatewayImplemented: false,
    executionPermitted: false,
  });
}

/** No code path in this module may close a position without a human. */
export function mayCloseWithoutHumanAuthorization(): false {
  return false;
}

/** An ambiguous order outcome must never be retried automatically. */
export function mayRetryAmbiguousOrder(): false {
  return false;
}

type HostDailyLossResult =
  | { readonly ok: true; readonly limitUsd: number; readonly active: false }
  | { readonly ok: true; readonly limitUsd: number; readonly active: true; readonly pnlUsd: number }
  | { readonly ok: false; readonly reasonCode: RiskReasonCode };

/**
 * Validate host daily-loss policy without trusting its provenance.
 *
 * A malformed record rejects as `CONFIG_INVALID`. An activated control with no
 * usable PnL figure rejects as `DAILY_PNL_UNKNOWN`; it is never read as zero.
 */
function readHostDailyLoss(value: unknown): HostDailyLossResult {
  try {
    if (!isRecord(value)) return { ok: false, reasonCode: "CONFIG_INVALID" };
    const limitUsd = value.dailyLossLimitUsd;
    if (!isPositiveFinite(limitUsd)) return { ok: false, reasonCode: "CONFIG_INVALID" };
    const active = value.dailyLossLimitActive;
    if (typeof active !== "boolean") return { ok: false, reasonCode: "CONFIG_INVALID" };
    if (!active) return { ok: true, limitUsd, active: false };
    const pnlUsd = value.dailyPnlUsd;
    if (typeof pnlUsd !== "number" || !Number.isFinite(pnlUsd)) {
      return { ok: false, reasonCode: "DAILY_PNL_UNKNOWN" };
    }
    return { ok: true, limitUsd, active: true, pnlUsd };
  } catch {
    return { ok: false, reasonCode: "CONFIG_INVALID" };
  }
}

/**
 * Detect any attempt to carry daily-loss policy state on agent input.
 *
 * These fields are not read and not silently ignored: supplying them is
 * rejected, so an agent cannot disable the control by passing
 * `dailyLossLimitActive: false`, cannot assert that it is satisfied by passing
 * `true`, and cannot supply a PnL figure that the policy would treat as
 * trustworthy.
 */
function suppliesUntrustedDailyLossField(input: unknown): boolean {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
    const record = input as Record<string, unknown>;
    for (const key of ["config", "dailyLossLimitActive", "dailyLossLimitUsd", "dailyPnlUsd"]) {
      if (Object.hasOwn(record, key)) return true;
    }
    const portfolio = record.portfolio;
    if (portfolio !== null && typeof portfolio === "object" && !Array.isArray(portfolio)) {
      for (const key of ["dailyPnlUsd", "dailyLossLimitActive", "dailyLossLimitUsd"]) {
        if (Object.hasOwn(portfolio, key)) return true;
      }
    }
    return false;
  } catch {
    // A hostile object that throws during inspection is rejected, not trusted.
    return true;
  }
}

function reject(reasonCode: RiskReasonCode): RiskRejection {
  return Object.freeze({ decision: "REJECT", executionPermitted: false, reasonCode });
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
