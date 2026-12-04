/**
 * Phase 3.1 pure candidate-decision binder.
 *
 * This module combines an untrusted candidate reference and a caller-supplied
 * Phase 3.0 review label with the account-safety result. It issues no
 * authorization, token, nonce, MAC, signature, or execution instruction.
 * `REVIEW_ONLY` is a human-review label only.
 */
import { MAX_JSON_STRING_LENGTH } from "../research-contract/validation.js";
import { evaluateAccountSafety } from "./safety.js";
import {
  CANDIDATE_REVIEW_STATUSES,
  COORDINATOR_LIMITATIONS,
  type AccountSafety,
  type CandidateDecision,
  type CandidateDecisionKind,
  type CandidateReviewStatus,
  type DecisionReason,
} from "./types.js";

const REQUEST_KEYS = Object.freeze([
  "candidateId",
  "reviewStatus",
  "observation",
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

function isCandidateReviewStatus(value: unknown): value is CandidateReviewStatus {
  return typeof value === "string"
    && CANDIDATE_REVIEW_STATUSES.some((candidate) => candidate === value);
}

function isCandidateReference(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_JSON_STRING_LENGTH;
}

function buildDecision(
  candidateId: string,
  declaredReviewStatus: CandidateReviewStatus,
  decision: CandidateDecisionKind,
  reasons: readonly DecisionReason[],
  accountSafety: AccountSafety,
): CandidateDecision {
  return Object.freeze({
    candidateId,
    declaredReviewStatus,
    decision,
    reasons: Object.freeze([...reasons]),
    limitations: COORDINATOR_LIMITATIONS,
    accountSafety,
    authorizesExecution: false,
    authorization: "NOT_ISSUED",
    requiresHumanApproval: true,
    monetaryRiskVerified: false,
    policyAuthenticated: false,
  });
}

/**
 * Evaluate an untrusted decision request. Account-wide blocking always takes
 * precedence over the candidate review label. Malformed input fails closed:
 * inspection exceptions are caught and rejected. This does not guarantee that
 * every Proxy is detected.
 */
export function evaluateCandidateDecision(request: unknown): CandidateDecision {
  const values = readExactRecordValues(request, REQUEST_KEYS);
  if (!values) {
    const safety = evaluateAccountSafety(undefined);
    return buildDecision(
      "unknown",
      "NOT_EVALUATED",
      "BLOCKED",
      ["CANDIDATE_REQUEST_INVALID", ...safety.blocking],
      safety,
    );
  }

  const candidateId = values.candidateId;
  const reviewStatus = values.reviewStatus;
  const observation = values.observation;
  if (!isCandidateReference(candidateId) || !isCandidateReviewStatus(reviewStatus)) {
    const safety = evaluateAccountSafety(observation);
    return buildDecision(
      "unknown",
      "NOT_EVALUATED",
      "BLOCKED",
      ["CANDIDATE_REQUEST_INVALID", ...safety.blocking],
      safety,
    );
  }

  const safety = evaluateAccountSafety(observation);
  if (safety.blocking.length > 0) {
    return buildDecision(candidateId, reviewStatus, "BLOCKED", safety.blocking, safety);
  }
  if (reviewStatus !== "RECOMMEND_REVIEW") {
    return buildDecision(
      candidateId,
      reviewStatus,
      "NO_SELECTION",
      ["CANDIDATE_NOT_RECOMMENDED"],
      safety,
    );
  }
  return buildDecision(candidateId, reviewStatus, "REVIEW_ONLY", [], safety);
}
