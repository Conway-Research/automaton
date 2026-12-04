import { describe, expect, it } from "vitest";
import { MARKET_INSTRUMENTS } from "../market-data/contract.js";
import {
  DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
  DEFAULT_DAILY_LOSS_LIMIT_USD,
  DEFAULT_HOST_DAILY_LOSS_POLICY,
  EMERGENCY_ACTIONS,
  EMERGENCY_TRIGGERS,
  MAX_OPEN_POSITIONS,
  MAX_PLANNED_RISK_USD,
  RISK_POLICY,
  RISK_POLICY_TRUST,
  emergencyResponse,
  evaluateRiskPolicy,
  mayCloseWithoutHumanAuthorization,
  mayRetryAmbiguousOrder,
  type HostDailyLossPolicy,
  type RiskEvaluationInput,
} from "../risk-policy/policy.js";
import { MAX_PLANNED_RISK_USD as LIMITS_MAX_PLANNED_RISK_USD, MIN_REWARD_RISK } from "../risk-policy/limits.js";

function input(overrides: {
  candidate?: Partial<RiskEvaluationInput["candidate"]>;
  portfolio?: Partial<RiskEvaluationInput["portfolio"]>;
} = {}): RiskEvaluationInput {
  return {
    candidate: {
      symbol: "XAUUSD",
      direction: "BUY",
      entryPrice: 2_000,
      stopLoss: 1_999,
      takeProfit: 2_002,
      plannedRiskUsd: 2,
      ...overrides.candidate,
    },
    portfolio: { openPositions: 0, ...overrides.portfolio },
  };
}

/** Agent-shaped payload with a smuggled daily-loss field. */
function withUntrusted(extra: Record<string, unknown>): RiskEvaluationInput {
  return { ...input(), ...extra } as unknown as RiskEvaluationInput;
}

/** Host policy record as the composition root would build it. */
function hostPolicy(overrides: Partial<HostDailyLossPolicy> = {}): HostDailyLossPolicy {
  return {
    dailyLossLimitUsd: DEFAULT_DAILY_LOSS_LIMIT_USD,
    dailyLossLimitActive: true,
    dailyPnlUsd: 0,
    ...overrides,
  };
}

describe("ExnessAI deterministic risk policy", () => {
  it("encodes the fixed demo-first limits", () => {
    expect(Object.keys(MARKET_INSTRUMENTS)).toHaveLength(3);
    expect(RISK_POLICY.approvedInstrumentCount).toBe(3);
    expect(MAX_PLANNED_RISK_USD).toBe(2);
    expect(DEFAULT_DAILY_LOSS_LIMIT_USD).toBe(20);
    expect(DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT).toBe(false);
    expect(MAX_OPEN_POSITIONS).toBe(1);
    expect(RISK_POLICY.stopLossRequired).toBe(true);
    expect(RISK_POLICY.humanApprovalRequired).toBe(true);
    expect(RISK_POLICY.demoOnly).toBe(true);
    expect(RISK_POLICY.liveTradingPermitted).toBe(false);
  });

  it("returns a human-approval request and never an execution authorization", () => {
    const decision = evaluateRiskPolicy(input());
    expect(decision).toMatchObject({
      decision: "PENDING_HUMAN_APPROVAL",
      executionPermitted: false,
      authorization: "NOT_GRANTED",
      requiresHumanApproval: true,
      instrumentId: "GOLD",
      symbol: "XAUUSD",
      direction: "BUY",
      plannedRiskUsd: 2,
      maxPlannedRiskUsd: 2,
      rewardRisk: 2,
      rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS",
      plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED",
      dailyLossLimitActive: false,
      dailyLossState: "INACTIVE_BY_HOST_POLICY",
    });
    expect(decision).not.toHaveProperty("order");
    expect(decision).not.toHaveProperty("orderSend");
  });

  it("accepts the three permitted instruments and rejects everything else", () => {
    for (const symbol of ["XAUUSD", "XAGUSD", "EURUSD"]) {
      expect(evaluateRiskPolicy(input({ candidate: { symbol } })).decision)
        .toBe("PENDING_HUMAN_APPROVAL");
    }
    expect(evaluateRiskPolicy(input({ candidate: { symbol: "XAUUSD" } })))
      .toMatchObject({ instrumentId: "GOLD" });
    for (const symbol of ["USTEC", "NAS100", "BTCUSD", "US100", "NAS100m", "USTECm", "XAUUSDm", "DXY", "", 42]) {
      expect(evaluateRiskPolicy(input({ candidate: { symbol } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "SYMBOL_NOT_APPROVED" });
    }
  });

  it("requires a valid direction, entry, and mandatory loss-side stop", () => {
    for (const direction of ["HOLD", "buy", "", null, 1]) {
      expect(evaluateRiskPolicy(input({ candidate: { direction } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "DIRECTION_INVALID" });
    }
    for (const price of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "2000", true, null]) {
      expect(evaluateRiskPolicy(input({ candidate: { entryPrice: price } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "PRICE_INVALID" });
      expect(evaluateRiskPolicy(input({ candidate: { stopLoss: price } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "PRICE_INVALID" });
    }
    expect(evaluateRiskPolicy(input({ candidate: { stopLoss: 2_001 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "STOP_INVALID" });
    expect(evaluateRiskPolicy(input({ candidate: { direction: "SELL", stopLoss: 2_001, takeProfit: 1_998 } })))
      .toMatchObject({ decision: "PENDING_HUMAN_APPROVAL" });
    expect(evaluateRiskPolicy(input({ candidate: { direction: "SELL", stopLoss: 1_999, takeProfit: 1_998 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "STOP_INVALID" });
  });

  it("requires a take-profit and rejects wrong-side or malformed targets", () => {
    for (const takeProfit of [undefined, null]) {
      expect(evaluateRiskPolicy(input({ candidate: { takeProfit } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "TAKE_PROFIT_INVALID" });
    }
    for (const takeProfit of [1_999, 2_000, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "2002", true]) {
      expect(evaluateRiskPolicy(input({ candidate: { takeProfit } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "TAKE_PROFIT_INVALID" });
    }
    // Short: a target at or above entry is invalid.
    for (const takeProfit of [2_000, 2_001, 2_002]) {
      expect(evaluateRiskPolicy(input({ candidate: { direction: "SELL", stopLoss: 2_001, takeProfit } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "TAKE_PROFIT_INVALID" });
    }
  });

  it("enforces a mandatory reward-to-risk ratio of at least 1.5", () => {
    // Long: entry 100, stop 99, so risk distance is exactly 1.
    expect(evaluateRiskPolicy(input({ candidate: { entryPrice: 100, stopLoss: 99, takeProfit: 101.5 } })))
      .toMatchObject({ decision: "PENDING_HUMAN_APPROVAL", rewardRisk: 1.5 });
    expect(evaluateRiskPolicy(input({ candidate: { entryPrice: 100, stopLoss: 99, takeProfit: 101.49 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "REWARD_RISK_TOO_LOW" });
    expect(evaluateRiskPolicy(input({ candidate: { entryPrice: 100, stopLoss: 99, takeProfit: 103 } })))
      .toMatchObject({ decision: "PENDING_HUMAN_APPROVAL", rewardRisk: 3 });

    // Short mirrors the long case: entry 100, stop 101, risk distance 1.
    expect(evaluateRiskPolicy(input({
      candidate: { direction: "SELL", entryPrice: 100, stopLoss: 101, takeProfit: 98.5 },
    }))).toMatchObject({ decision: "PENDING_HUMAN_APPROVAL", rewardRisk: 1.5 });
    expect(evaluateRiskPolicy(input({
      candidate: { direction: "SELL", entryPrice: 100, stopLoss: 101, takeProfit: 98.51 },
    }))).toMatchObject({ decision: "REJECT", reasonCode: "REWARD_RISK_TOO_LOW" });
    expect(evaluateRiskPolicy(input({
      candidate: { direction: "SELL", entryPrice: 100, stopLoss: 101, takeProfit: 97 },
    }))).toMatchObject({ decision: "PENDING_HUMAN_APPROVAL", rewardRisk: 3 });
  });

  it("ignores a caller-supplied reward-to-risk value", () => {
    const forged = {
      ...input({ candidate: { entryPrice: 100, stopLoss: 99, takeProfit: 100.1 } }),
      candidate: {
        ...input().candidate,
        entryPrice: 100,
        stopLoss: 99,
        takeProfit: 100.1,
        rewardRisk: 99,
      },
    } as unknown as RiskEvaluationInput;
    expect(evaluateRiskPolicy(forged))
      .toMatchObject({ decision: "REJECT", reasonCode: "REWARD_RISK_TOO_LOW" });
  });

  it("loads policy, contract and limits without an import cycle", async () => {
    expect(MIN_REWARD_RISK).toBe(1.5);
    expect(LIMITS_MAX_PLANNED_RISK_USD).toBe(2);
    expect(LIMITS_MAX_PLANNED_RISK_USD).toBe(MAX_PLANNED_RISK_USD);

    const [policyModule, contractModule, limitsModule] = await Promise.all([
      import("../risk-policy/policy.js"),
      import("../research-contract/contract.js"),
      import("../risk-policy/limits.js"),
    ]);
    expect(limitsModule.MIN_REWARD_RISK).toBe(1.5);
    expect(limitsModule.MAX_PLANNED_RISK_USD).toBe(2);
    expect(policyModule.MAX_PLANNED_RISK_USD).toBe(limitsModule.MAX_PLANNED_RISK_USD);
    expect(contractModule.MAX_PLANNED_RISK_CENTS).toBe(limitsModule.MAX_PLANNED_RISK_USD * 100);
    expect(contractModule.MIN_REWARD_RISK).toBe(limitsModule.MIN_REWARD_RISK);
  });

  it("caps planned risk at two dollars and fails closed on invalid risk", () => {
    expect(evaluateRiskPolicy(input({ candidate: { plannedRiskUsd: 2.000001 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "RISK_LIMIT_EXCEEDED" });
    for (const plannedRiskUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "2", true, null]) {
      expect(evaluateRiskPolicy(input({ candidate: { plannedRiskUsd } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "RISK_INVALID" });
    }
  });

  it("enforces one global position and rejects unknown position state", () => {
    expect(evaluateRiskPolicy(input({ portfolio: { openPositions: 1 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "POSITION_LIMIT_REACHED" });
    expect(evaluateRiskPolicy(input({ portfolio: { openPositions: 2 } })))
      .toMatchObject({ decision: "REJECT", reasonCode: "POSITION_LIMIT_REACHED" });
    for (const openPositions of [null, undefined, -1, 0.5, Number.NaN, "0", true]) {
      expect(evaluateRiskPolicy(input({ portfolio: { openPositions } })))
        .toMatchObject({ decision: "REJECT", reasonCode: "POSITION_STATE_UNKNOWN" });
    }
  });

  it("does not let agent input carry daily-loss policy state", () => {
    const attempts = [
      // Familiar pre-fix shapes: these must not disable or satisfy the control.
      withUntrusted({ config: { dailyLossLimitActive: false } }),
      withUntrusted({ config: { dailyLossLimitActive: true } }),
      withUntrusted({ config: { dailyLossLimitUsd: 1_000_000 } }),
      withUntrusted({ dailyLossLimitActive: false }),
      withUntrusted({ dailyLossLimitUsd: 1_000_000 }),
      withUntrusted({ dailyPnlUsd: 0 }),
      withUntrusted({ portfolio: { openPositions: 0, dailyPnlUsd: -1_000 } }),
      withUntrusted({ portfolio: { openPositions: 0, dailyPnlUsd: 0 } }),
      withUntrusted({ portfolio: { openPositions: 0, dailyLossLimitActive: false } }),
    ];
    for (const attempt of attempts) {
      expect(evaluateRiskPolicy(attempt))
        .toMatchObject({ decision: "REJECT", reasonCode: "CONFIG_INVALID" });
    }
  });

  it("keeps the daily-loss control inactive only through host default state", () => {
    expect(DEFAULT_HOST_DAILY_LOSS_POLICY).toEqual({
      dailyLossLimitUsd: DEFAULT_DAILY_LOSS_LIMIT_USD,
      dailyLossLimitActive: DAILY_LOSS_LIMIT_ACTIVE_BY_DEFAULT,
    });
    expect(Object.isFrozen(DEFAULT_HOST_DAILY_LOSS_POLICY)).toBe(true);
    expect(evaluateRiskPolicy(input())).toMatchObject({
      decision: "PENDING_HUMAN_APPROVAL",
      dailyLossLimitActive: false,
      dailyLossState: "INACTIVE_BY_HOST_POLICY",
    });
  });

  it("enforces a host-activated daily loss limit and never treats missing state as zero", () => {
    expect(evaluateRiskPolicy(input(), hostPolicy({ dailyPnlUsd: -20 })))
      .toMatchObject({ decision: "REJECT", reasonCode: "DAILY_LOSS_LIMIT_REACHED" });
    expect(evaluateRiskPolicy(input(), hostPolicy({ dailyPnlUsd: -19.99 }))).toMatchObject({
      decision: "PENDING_HUMAN_APPROVAL",
      dailyLossLimitActive: true,
      dailyLossState: "HOST_STATE_WITHIN_LIMIT",
    });
    expect(evaluateRiskPolicy(input(), hostPolicy({ dailyLossLimitUsd: 5, dailyPnlUsd: -5 })))
      .toMatchObject({ decision: "REJECT", reasonCode: "DAILY_LOSS_LIMIT_REACHED" });
    for (const dailyPnlUsd of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, "0", true]) {
      expect(evaluateRiskPolicy(input(), hostPolicy({ dailyPnlUsd: dailyPnlUsd as number })))
        .toMatchObject({ decision: "REJECT", reasonCode: "DAILY_PNL_UNKNOWN" });
    }
  });

  it("rejects malformed host daily-loss policy instead of defaulting permissively", () => {
    for (const dailyLossLimitUsd of [0, -20, Number.NaN, Number.POSITIVE_INFINITY, "20", true, null]) {
      expect(evaluateRiskPolicy(
        input(),
        { dailyLossLimitUsd, dailyLossLimitActive: false } as unknown as HostDailyLossPolicy,
      )).toMatchObject({ decision: "REJECT", reasonCode: "CONFIG_INVALID" });
    }
    for (const dailyLossLimitActive of ["true", 1, 0, null, {}]) {
      expect(evaluateRiskPolicy(
        input(),
        { dailyLossLimitUsd: 20, dailyLossLimitActive } as unknown as HostDailyLossPolicy,
      )).toMatchObject({ decision: "REJECT", reasonCode: "CONFIG_INVALID" });
    }
    for (const malformed of [null, [], "host", 20]) {
      expect(evaluateRiskPolicy(input(), malformed as unknown as HostDailyLossPolicy))
        .toMatchObject({ decision: "REJECT", reasonCode: "CONFIG_INVALID" });
    }
  });

  it("marks planned risk as caller-declared and unverified", () => {
    expect(evaluateRiskPolicy(input())).toMatchObject({
      plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED",
      verifiedMonetaryRisk: false,
      durableDailyLedger: false,
    });
  });

  it("labels every reward-to-risk value as gross and unverified", () => {
    const approvals = [
      evaluateRiskPolicy(input()),
      evaluateRiskPolicy(input({ candidate: { entryPrice: 100, stopLoss: 99, takeProfit: 101.5 } })),
      evaluateRiskPolicy(input({
        candidate: { direction: "SELL", entryPrice: 100, stopLoss: 101, takeProfit: 98.5 },
      })),
      evaluateRiskPolicy(input(), hostPolicy({ dailyPnlUsd: 0 })),
    ];
    for (const approval of approvals) {
      expect(approval.decision).toBe("PENDING_HUMAN_APPROVAL");
      expect(approval).toMatchObject({
        rewardRisk: expect.any(Number),
        rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS",
        plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED",
        advisoryOnly: true,
        approvalIsAuthorization: false,
        executionPermitted: false,
        authorization: "NOT_GRANTED",
      });
    }
  });

  it("blocks entries, locks the gateway, preserves evidence, and requires a human to close", () => {
    for (const trigger of ["EXCESSIVE_RISK", "MISSING_OR_INCORRECT_STOP", "UNCERTAIN_EXECUTION"]) {
      const response = emergencyResponse(trigger);
      expect(response.actions).toEqual(EMERGENCY_ACTIONS);
      expect(response.actions).toEqual([
        "BLOCK_NEW_ENTRIES",
        "LOCK_EXECUTION_GATEWAY",
        "PRESERVE_EVIDENCE",
        "ALERT_OPERATOR",
        "REQUIRE_HUMAN_AUTHORIZATION_BEFORE_CLOSE",
        "NEVER_AUTO_RETRY_AMBIGUOUS",
      ]);
      expect(response.automaticClosePermitted).toBe(false);
      expect(response.automaticRetryPermitted).toBe(false);
      expect(response.requiresHumanAuthorizationToClose).toBe(true);
    }
    expect(emergencyResponse("SOMETHING_ELSE")).toMatchObject({
      trigger: "UNCERTAIN_EXECUTION",
      automaticClosePermitted: false,
      automaticRetryPermitted: false,
    });
    expect(mayCloseWithoutHumanAuthorization()).toBe(false);
    expect(mayRetryAmbiguousOrder()).toBe(false);
  });

  it("declares its advisory-only trust limitations without inventing broker state", () => {
    expect(RISK_POLICY_TRUST).toEqual({
      advisoryOnly: true,
      brokerPositionReconciliation: false,
      verifiedMonetaryRisk: false,
      durableDailyLedger: false,
      authenticatedHumanApproval: false,
      productionExecutionGateway: false,
      demoAccountVerification: false,
      executionPermitted: false,
    });
    expect(RISK_POLICY.trust).toBe(RISK_POLICY_TRUST);
    const decision = evaluateRiskPolicy(input());
    expect(decision).toMatchObject({
      decision: "PENDING_HUMAN_APPROVAL",
      executionPermitted: false,
      authorization: "NOT_GRANTED",
      requiresHumanApproval: true,
      advisoryOnly: true,
      approvalIsAuthorization: false,
      brokerVerifiedState: false,
      verifiedMonetaryRisk: false,
      durableDailyLedger: false,
    });
    expect(decision).not.toHaveProperty("approvalId");
    expect(decision).not.toHaveProperty("approvalToken");
    expect(decision).not.toHaveProperty("order");
  });

  it("keeps every decision execution-denied", () => {
    const inputs = [
      input(),
      input({ candidate: { symbol: "BTCUSD" } }),
      input({ candidate: { plannedRiskUsd: 3 } }),
      input({ portfolio: { openPositions: 1 } }),
    ];
    for (const value of inputs) {
      const decision = evaluateRiskPolicy(value);
      expect(decision.executionPermitted).toBe(false);
      expect(decision).not.toHaveProperty("orderSend");
      expect(decision).not.toHaveProperty("execute");
    }
  });

  it("freezes emergency definitions and returns an advisory response", () => {
    expect(Object.isFrozen(EMERGENCY_ACTIONS)).toBe(true);
    expect(Object.isFrozen(EMERGENCY_TRIGGERS)).toBe(true);
    try { (EMERGENCY_ACTIONS as unknown as string[]).push("AUTO_CLOSE"); } catch { /* frozen */ }
    expect(EMERGENCY_ACTIONS).not.toContain("AUTO_CLOSE");
    expect(EMERGENCY_TRIGGERS).toEqual([
      "EXCESSIVE_RISK",
      "MISSING_OR_INCORRECT_STOP",
      "UNCERTAIN_EXECUTION",
    ]);
    const response = emergencyResponse("EXCESSIVE_RISK");
    expect(Object.isFrozen(response)).toBe(true);
    expect(response).toMatchObject({
      advisoryOnly: true,
      gatewayImplemented: false,
      executionPermitted: false,
      automaticClosePermitted: false,
      automaticRetryPermitted: false,
      requiresHumanAuthorizationToClose: true,
    });
    expect(response.actions).toBe(EMERGENCY_ACTIONS);
    try { (response.actions as unknown as string[]).push("AUTO_CLOSE"); } catch { /* frozen */ }
    expect(emergencyResponse("EXCESSIVE_RISK").actions).toEqual([
      "BLOCK_NEW_ENTRIES",
      "LOCK_EXECUTION_GATEWAY",
      "PRESERVE_EVIDENCE",
      "ALERT_OPERATOR",
      "REQUIRE_HUMAN_AUTHORIZATION_BEFORE_CLOSE",
      "NEVER_AUTO_RETRY_AMBIGUOUS",
    ]);
  });

  it("freezes approvals and rejections and never authorizes execution", () => {
    const approval = evaluateRiskPolicy(input());
    const rejection = evaluateRiskPolicy(input({ candidate: { symbol: "BTCUSD" } }));
    expect(Object.isFrozen(approval)).toBe(true);
    expect(Object.isFrozen(rejection)).toBe(true);
    expect(approval).toMatchObject({
      decision: "PENDING_HUMAN_APPROVAL",
      executionPermitted: false,
      authorization: "NOT_GRANTED",
      approvalIsAuthorization: false,
      brokerVerifiedState: false,
      verifiedMonetaryRisk: false,
      durableDailyLedger: false,
    });
    expect(rejection).toMatchObject({ decision: "REJECT", executionPermitted: false });
  });

  it("keeps the exact emergency action and trigger definitions", () => {
    expect(EMERGENCY_ACTIONS).toEqual([
      "BLOCK_NEW_ENTRIES",
      "LOCK_EXECUTION_GATEWAY",
      "PRESERVE_EVIDENCE",
      "ALERT_OPERATOR",
      "REQUIRE_HUMAN_AUTHORIZATION_BEFORE_CLOSE",
      "NEVER_AUTO_RETRY_AMBIGUOUS",
    ]);
    expect(EMERGENCY_TRIGGERS).toEqual([
      "EXCESSIVE_RISK",
      "MISSING_OR_INCORRECT_STOP",
      "UNCERTAIN_EXECUTION",
    ]);
    expect(EMERGENCY_ACTIONS).not.toContain("AUTO_CLOSE");
    expect(EMERGENCY_ACTIONS).not.toContain("AUTO_RETRY");
    expect(EMERGENCY_ACTIONS).not.toContain("ORDER_SEND");
  });

  it("returns a controlled rejection for missing or malformed input", () => {
    expect(evaluateRiskPolicy(undefined as unknown as RiskEvaluationInput))
      .toMatchObject({ decision: "REJECT", executionPermitted: false });
    expect(evaluateRiskPolicy(null as unknown as RiskEvaluationInput))
      .toMatchObject({ decision: "REJECT", executionPermitted: false });
  });
});
