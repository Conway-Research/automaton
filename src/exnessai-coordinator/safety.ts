/**
 * Phase 3.1 pure account-safety evaluator.
 *
 * The input is a declared observation, not broker evidence. This module
 * applies approved account-wide blocking rules and returns deterministic
 * reasons. It does not verify, reconcile, calculate monetary risk, enforce a
 * daily-loss threshold, persist state, or authorize execution.
 */
import {
  DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
  MAX_OPEN_POSITIONS,
} from "../risk-policy/policy.js";
import {
  ACCOUNT_ENVIRONMENTS,
  OBSERVATION_CONSISTENCIES,
  type AccountBlockReason,
  type AccountEnvironment,
  type AccountSafety,
  type DailyLossLimitStatus,
  type ObservationConsistency,
} from "./types.js";

const OBSERVATION_KEYS = Object.freeze([
  "consistency",
  "environment",
  "openPositions",
  "pendingEntryOrders",
] as const);

/**
 * Reads an exact-shape plain data record. Own accessors, extra keys, arrays,
 * class instances, non-data descriptors, and non-enumerable properties are
 * rejected. Ordinary accessor getters are never invoked.
 *
 * Proxies cannot be identified reliably in general. Proxies may present a
 * plain, exact data shape; traps still run during inspection. This function
 * reads validated values from their own property descriptors instead of using
 * ordinary property access, so a Proxy `get` trap is not consulted. Any
 * exception raised by reflection or a trap during inspection is caught and the
 * input is rejected. This is safe handling, not a guarantee that every Proxy
 * can be detected.
 */
function readExactRecordValues(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (value === null || typeof value !== "object") return null;
  try {
    if (Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== keys.length) return null;
    if (ownKeys.some((key) => typeof key !== "string" || !keys.includes(key))) return null;
    const values: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null;
      values[key] = descriptor.value;
    }
    return values;
  } catch {
    return null;
  }
}

function isObservationConsistency(value: unknown): value is ObservationConsistency {
  return typeof value === "string"
    && OBSERVATION_CONSISTENCIES.some((candidate) => candidate === value);
}

function isAccountEnvironment(value: unknown): value is AccountEnvironment {
  return typeof value === "string"
    && ACCOUNT_ENVIRONMENTS.some((candidate) => candidate === value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface RawObservation {
  readonly consistency: ObservationConsistency;
  readonly environment: AccountEnvironment;
  readonly openPositions: unknown;
  readonly pendingEntryOrders: unknown;
}

function readDeclaredObservation(value: unknown): RawObservation | null {
  const values = readExactRecordValues(value, OBSERVATION_KEYS);
  if (!values) return null;
  const consistency = values.consistency;
  const environment = values.environment;
  if (!isObservationConsistency(consistency) || !isAccountEnvironment(environment)) return null;
  return {
    consistency,
    environment,
    openPositions: values.openPositions,
    pendingEntryOrders: values.pendingEntryOrders,
  };
}

/**
 * Daily-loss enforcement is inactive in Phase 3.1. No PnL is accepted and no
 * threshold is applied. If the authoritative policy constant ever indicates
 * active enforcement, the evaluator fails closed because no trusted ledger
 * exists.
 */
function applyDailyLossStatus(reasons: AccountBlockReason[]): DailyLossLimitStatus {
  if (DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT) {
    reasons.push("DAILY_LOSS_LEDGER_UNAVAILABLE");
    return "ACTIVE_UNSUPPORTED";
  }
  return "INACTIVE_NOT_ENFORCED";
}

function invalidSafety(): AccountSafety {
  const reasons: AccountBlockReason[] = ["ACCOUNT_OBSERVATION_INVALID"];
  const dailyLossLimit = applyDailyLossStatus(reasons);
  return Object.freeze({
    evaluatedFrom: "DECLARED_OBSERVATION",
    declaredConsistency: "UNKNOWN",
    declaredEnvironment: "UNKNOWN",
    openPositions: null,
    pendingEntryOrders: null,
    dailyLossLimit,
    accountVerification: "NOT_ESTABLISHED",
    blocking: Object.freeze(reasons),
    authorizesExecution: false,
  });
}

/**
 * Evaluate a declared account observation. Returns blocking reasons in a
 * fixed order. Malformed or hostile input produces a fail-closed result:
 * inspection exceptions are caught and the input is rejected. This does not
 * guarantee that every Proxy is detected.
 */
export function evaluateAccountSafety(observation: unknown): AccountSafety {
  const declared = readDeclaredObservation(observation);
  if (!declared) return invalidSafety();

  const reasons: AccountBlockReason[] = [];

  switch (declared.consistency) {
    case "STALE":
      reasons.push("ACCOUNT_EVIDENCE_STALE");
      break;
    case "CONFLICTING":
      reasons.push("ACCOUNT_EVIDENCE_CONFLICTING");
      break;
    case "UNKNOWN":
      reasons.push("ACCOUNT_EVIDENCE_UNKNOWN");
      break;
    case "UNAVAILABLE":
      reasons.push("ACCOUNT_EVIDENCE_UNAVAILABLE");
      break;
    case "CONSISTENT":
      break;
  }

  if (declared.environment === "LIVE") {
    reasons.push("ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED");
  } else if (declared.environment === "UNKNOWN") {
    reasons.push("ACCOUNT_ENVIRONMENT_UNVERIFIED");
  }

  const openPositions = isNonNegativeSafeInteger(declared.openPositions)
    ? declared.openPositions
    : null;
  if (openPositions === null) {
    reasons.push("POSITION_STATE_UNKNOWN");
  } else if (openPositions >= MAX_OPEN_POSITIONS) {
    reasons.push("POSITION_LIMIT_REACHED");
  }

  const pendingEntryOrders = isNonNegativeSafeInteger(declared.pendingEntryOrders)
    ? declared.pendingEntryOrders
    : null;
  if (pendingEntryOrders === null) {
    reasons.push("PENDING_ENTRY_STATE_UNKNOWN");
  } else if (pendingEntryOrders > 0) {
    reasons.push("PENDING_ENTRY_ORDER_PRESENT");
  }

  const dailyLossLimit = applyDailyLossStatus(reasons);

  return Object.freeze({
    evaluatedFrom: "DECLARED_OBSERVATION",
    declaredConsistency: declared.consistency,
    declaredEnvironment: declared.environment,
    openPositions,
    pendingEntryOrders,
    dailyLossLimit,
    accountVerification: "NOT_ESTABLISHED",
    blocking: Object.freeze(reasons),
    authorizesExecution: false,
  });
}
