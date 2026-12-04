import { describe, expect, it } from "vitest";
import {
  ACCOUNT_BLOCK_REASONS,
  ACCOUNT_ENVIRONMENTS,
  CANDIDATE_DECISION_KINDS,
  CANDIDATE_REVIEW_STATUSES,
  COORDINATOR_LIMITATIONS,
  COORDINATOR_TRUST,
  OBSERVATION_CONSISTENCIES,
} from "../exnessai-coordinator/types.js";

describe("Phase 3.1 coordinator vocabulary", () => {
  it("declares the exact observation consistency states without a verified claim", () => {
    expect(OBSERVATION_CONSISTENCIES).toEqual([
      "CONSISTENT",
      "STALE",
      "CONFLICTING",
      "UNKNOWN",
      "UNAVAILABLE",
    ]);
    expect(Object.isFrozen(OBSERVATION_CONSISTENCIES)).toBe(true);
    expect(new Set(OBSERVATION_CONSISTENCIES).size).toBe(OBSERVATION_CONSISTENCIES.length);
    expect(OBSERVATION_CONSISTENCIES).not.toContain("VERIFIED");
  });

  it("declares the exact account environment states", () => {
    expect(ACCOUNT_ENVIRONMENTS).toEqual(["DEMO", "LIVE", "UNKNOWN"]);
    expect(Object.isFrozen(ACCOUNT_ENVIRONMENTS)).toBe(true);
    expect(new Set(ACCOUNT_ENVIRONMENTS).size).toBe(ACCOUNT_ENVIRONMENTS.length);
  });

  it("declares unique, frozen account block reasons in deterministic order", () => {
    expect(ACCOUNT_BLOCK_REASONS).toEqual([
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
    ]);
    expect(Object.isFrozen(ACCOUNT_BLOCK_REASONS)).toBe(true);
    expect(new Set(ACCOUNT_BLOCK_REASONS).size).toBe(ACCOUNT_BLOCK_REASONS.length);
  });

  it("declares the four non-authorizing limitations in deterministic order", () => {
    expect(COORDINATOR_LIMITATIONS).toEqual([
      "ACCOUNT_VERIFICATION_NOT_ESTABLISHED",
      "MONETARY_RISK_NOT_VERIFIED",
      "POLICY_NOT_AUTHENTICATED",
      "EXECUTION_NOT_AUTHORIZED",
    ]);
    expect(Object.isFrozen(COORDINATOR_LIMITATIONS)).toBe(true);
    expect(new Set(COORDINATOR_LIMITATIONS).size).toBe(COORDINATOR_LIMITATIONS.length);
  });

  it("declares only non-authorizing decision kinds and review statuses", () => {
    expect(CANDIDATE_DECISION_KINDS).toEqual(["BLOCKED", "NO_SELECTION", "REVIEW_ONLY"]);
    expect(CANDIDATE_REVIEW_STATUSES).toEqual([
      "RECOMMEND_REVIEW",
      "NO_TRADE",
      "NOT_EVALUATED",
    ]);
    expect(Object.isFrozen(CANDIDATE_DECISION_KINDS)).toBe(true);
    expect(Object.isFrozen(CANDIDATE_REVIEW_STATUSES)).toBe(true);
    expect(CANDIDATE_DECISION_KINDS).not.toContain("ACTIONABLE_RESEARCH_CANDIDATE");
    expect(CANDIDATE_REVIEW_STATUSES).not.toContain("ACTIONABLE_RESEARCH_CANDIDATE");
    expect(JSON.stringify(CANDIDATE_DECISION_KINDS)).not.toContain("ACTIONABLE");
  });

  it("declares every absent capability as false and frozen", () => {
    expect(Object.isFrozen(COORDINATOR_TRUST)).toBe(true);
    expect(Object.values(COORDINATOR_TRUST).every((value) => value === false)).toBe(true);
    expect(JSON.stringify(COORDINATOR_TRUST)).not.toContain("true");
    expect(COORDINATOR_TRUST.authorizesExecution).toBe(false);
    expect(COORDINATOR_TRUST.brokerReconciliation).toBe(false);
    expect(COORDINATOR_TRUST.monetaryRiskCalculation).toBe(false);
    expect(COORDINATOR_TRUST.policyAuthentication).toBe(false);
    expect(COORDINATOR_TRUST.authorizationIssuance).toBe(false);
    expect(COORDINATOR_TRUST.executionGateway).toBe(false);
  });
});
