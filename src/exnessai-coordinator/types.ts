/**
 * Phase 3.1 Trusted Host Coordinator vocabulary.
 *
 * This module is declarative only. It defines no verifier, broker adapter,
 * risk engine, policy authority, authorization artifact, persistence layer, or
 * execution path. A `DeclaredAccountObservation` is a claim supplied by a
 * caller; no module in Phase 3.1 can establish that the claim is true.
 *
 * `COORDINATOR_TRUST` documents absent capabilities. It is not a switch and no
 * code reads it to grant authority.
 */

export const OBSERVATION_CONSISTENCIES = Object.freeze([
  "CONSISTENT",
  "STALE",
  "CONFLICTING",
  "UNKNOWN",
  "UNAVAILABLE",
] as const);
export type ObservationConsistency = (typeof OBSERVATION_CONSISTENCIES)[number];

export const ACCOUNT_ENVIRONMENTS = Object.freeze([
  "DEMO",
  "LIVE",
  "UNKNOWN",
] as const);
export type AccountEnvironment = (typeof ACCOUNT_ENVIRONMENTS)[number];

export const ACCOUNT_BLOCK_REASONS = Object.freeze([
  "ACCOUNT_OBSERVATION_INVALID",
  "ACCOUNT_EVIDENCE_STALE",
  "ACCOUNT_EVIDENCE_CONFLICTING",
  "ACCOUNT_EVIDENCE_UNKNOWN",
  "ACCOUNT_EVIDENCE_UNAVAILABLE",
  "ACCOUNT_ENVIRONMENT_NOT_AUTHORIZED",
  "ACCOUNT_ENVIRONMENT_UNVERIFIED",
  "POSITION_STATE_UNKNOWN",
  "POSITION_LIMIT_REACHED",
  "PENDING_ENTRY_STATE_UNKNOWN",
  "PENDING_ENTRY_ORDER_PRESENT",
  "DAILY_LOSS_LEDGER_UNAVAILABLE",
] as const);
export type AccountBlockReason = (typeof ACCOUNT_BLOCK_REASONS)[number];

export const COORDINATOR_LIMITATIONS = Object.freeze([
  "ACCOUNT_VERIFICATION_NOT_ESTABLISHED",
  "MONETARY_RISK_NOT_VERIFIED",
  "POLICY_NOT_AUTHENTICATED",
  "EXECUTION_NOT_AUTHORIZED",
] as const);
export type CoordinatorLimitation = (typeof COORDINATOR_LIMITATIONS)[number];

export const CANDIDATE_DECISION_KINDS = Object.freeze([
  "BLOCKED",
  "NO_SELECTION",
  "REVIEW_ONLY",
] as const);
export type CandidateDecisionKind = (typeof CANDIDATE_DECISION_KINDS)[number];

export const CANDIDATE_REVIEW_STATUSES = Object.freeze([
  "RECOMMEND_REVIEW",
  "NO_TRADE",
  "NOT_EVALUATED",
] as const);
export type CandidateReviewStatus = (typeof CANDIDATE_REVIEW_STATUSES)[number];

export type DecisionReason =
  | AccountBlockReason
  | "CANDIDATE_NOT_RECOMMENDED"
  | "CANDIDATE_REQUEST_INVALID";

export type DailyLossLimitStatus = "INACTIVE_NOT_ENFORCED" | "ACTIVE_UNSUPPORTED";

/**
 * A declared account observation. This is untrusted caller input, not broker
 * evidence. It contains counts only; there are no position, order, ticket,
 * credential, or execution records in Phase 3.1.
 */
export interface DeclaredAccountObservation {
  readonly consistency: ObservationConsistency;
  readonly environment: AccountEnvironment;
  readonly openPositions: number | null;
  readonly pendingEntryOrders: number | null;
}

/**
 * The deterministic result of evaluating a declared observation. An empty
 * `blocking` array means only that no declared blocking condition was present.
 * It never means the account is broker-verified or safe for execution.
 */
export interface AccountSafety {
  readonly evaluatedFrom: "DECLARED_OBSERVATION";
  readonly declaredConsistency: ObservationConsistency;
  readonly declaredEnvironment: AccountEnvironment;
  readonly openPositions: number | null;
  readonly pendingEntryOrders: number | null;
  readonly dailyLossLimit: DailyLossLimitStatus;
  readonly accountVerification: "NOT_ESTABLISHED";
  readonly blocking: readonly AccountBlockReason[];
  readonly authorizesExecution: false;
}

/**
 * A non-authorizing candidate decision. `REVIEW_ONLY` is a human-review label,
 * not permission to trade. `candidateId` and `declaredReviewStatus` are
 * caller-supplied reporting data, not proof of authenticity.
 */
export interface CandidateDecision {
  readonly candidateId: string;
  readonly declaredReviewStatus: CandidateReviewStatus;
  readonly decision: CandidateDecisionKind;
  readonly reasons: readonly DecisionReason[];
  readonly limitations: readonly CoordinatorLimitation[];
  readonly accountSafety: AccountSafety;
  readonly authorizesExecution: false;
  readonly authorization: "NOT_ISSUED";
  readonly requiresHumanApproval: true;
  readonly monetaryRiskVerified: false;
  readonly policyAuthenticated: false;
}

/**
 * Explicit declaration of absent capabilities. Every flag is false and must
 * remain false in Phase 3.1. No code branches on these values; flipping one
 * would change no behavior and would not create authority.
 */
export const COORDINATOR_TRUST = Object.freeze({
  brokerReconciliation: false,
  monetaryRiskCalculation: false,
  policyAuthentication: false,
  authorizationIssuance: false,
  persistence: false,
  concurrencyControl: false,
  evidenceChain: false,
  executionGateway: false,
  authorizesExecution: false,
} as const);
