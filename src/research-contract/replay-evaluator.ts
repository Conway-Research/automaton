/**
 * Phase 5 pure, deterministic historical replay and walk-forward evaluator.
 *
 * `evaluateReplaySeries` replays a bounded, strictly chronological sequence of
 * historical slices. Each slice carries specialist bundles and a simple bar
 * (`high`, `low`, `close`). The evaluator:
 *
 *  - runs the existing read-only research cycle for every slice, passing
 *    `openPositions: activeTrade ? 1 : 0` so the coordinator's single-position
 *    safety gate is exercised on every bar;
 *  - opens at most one simulated evaluation trade at a time, using the
 *    candidate's own `entryPrice`, `stopLoss`, `targetPrice` and
 *    `plannedRiskCents`;
 *  - evaluates later bars against the stop and target, with a conservative
 *    same-bar tie-break that triggers the stop loss first;
 *  - applies configurable spread and slippage deductions to every trade;
 *  - enforces a configurable per-UTC-day loss circuit breaker across realized
 *    and floating losses.
 *
 * The module performs no I/O, opens no broker connection, writes no memory or
 * journal records, and issues no authorization. Every result and metric object
 * carries `authorizesExecution: false`; the top-level result also carries
 * `executionPermitted: false`.
 *
 * The evaluator is intentionally deterministic: it reads no clock, generates no
 * identifiers, and derives its cycle identifiers from slice timestamps.
 */

import type { CandidateDecisionKind } from "../exnessai-coordinator/types.js";
import { DEFAULT_DAILY_LOSS_LIMIT_USD } from "../risk-policy/policy.js";
import type { ConflictTolerancePolicy, ScoredCandidate } from "./contract.js";
import {
  runReadOnlyResearchCycle,
  type ResearchCycleResult,
} from "./research-cycle-runner.js";
import { isBoundedJsonShape } from "./validation.js";

/** Default number of completed trades required before evidence is sufficient. */
export const REPLAY_DEFAULT_MIN_SAMPLE_SIZE = 20;

/** Hard ceiling on replay length so a caller cannot request unbounded work. */
export const REPLAY_MAX_SLICES = 10_000;

const MS_PER_UTC_DAY = 86_400_000;
const MAX_CONFIG_INTEGER = 1_000_000_000;
const REPLAY_AGENT_ADDRESS = "research.replay.evaluator";

/** A single historical snapshot plus the bar used to resolve open trades. */
export interface ReplaySlice {
  /** Strictly increasing timestamp. Also defines the UTC day of the cycle. */
  readonly timestampMs: number;
  /** Untrusted specialist bundles for this snapshot. */
  readonly bundles: readonly unknown[];
  /** Bar high, used for stop/target resolution. */
  readonly high: number;
  /** Bar low, used for stop/target resolution. */
  readonly low: number;
  /** Bar close, used for floating PnL and the circuit breaker. */
  readonly close: number;
}

/** Configurable per-trade deductions, in cents. */
export interface ReplayCostModel {
  readonly spreadCents: number;
  readonly slippageCents: number;
}

export interface ReplayEvaluationInput {
  readonly slices: readonly ReplaySlice[];
  readonly conflictTolerancePolicy?: ConflictTolerancePolicy | null;
  /** Defaults to zero spread and zero slippage. */
  readonly costs?: Partial<ReplayCostModel>;
  /** Defaults to the risk policy's `$20` daily ceiling, in cents. */
  readonly dailyLossLimitCents?: number;
  /** Defaults to `REPLAY_DEFAULT_MIN_SAMPLE_SIZE`. */
  readonly minSampleSize?: number;
  /** Splits `[0, split)` in-sample from `[split, length)` out-of-sample. */
  readonly walkForwardSplitIndex?: number;
}

export type ReplaySkipReason =
  | "POSITION_OPEN"
  | "DAILY_LOSS_LIMIT"
  | "NO_ELIGIBLE_TRADE";

export type ReplayExitReason = "STOP_LOSS" | "TARGET" | "DAILY_LOSS_LIMIT";

export interface ReplayTrade {
  readonly candidateId: string;
  readonly brokerSymbol: string;
  readonly direction: "BUY" | "SELL";
  readonly entrySliceIndex: number;
  readonly exitSliceIndex: number;
  readonly entryTimestampMs: number;
  readonly exitTimestampMs: number;
  readonly entryPrice: number;
  readonly stopLoss: number;
  readonly targetPrice: number;
  readonly plannedRiskCents: number;
  readonly exitReason: ReplayExitReason;
  readonly grossPnlCents: number;
  readonly costsCents: number;
  readonly netPnlCents: number;
  readonly authorizesExecution: false;
}

export interface ReplayCycleRecord {
  readonly sliceIndex: number;
  readonly timestampMs: number;
  readonly decision: CandidateDecisionKind;
  readonly reviewStatus: ResearchCycleResult["reviewStatus"];
  readonly openPositions: 0 | 1;
  readonly candidateId: string | null;
  readonly brokerSymbol: string | null;
  readonly tradeOpened: boolean;
  readonly tradeSkipped: boolean;
  readonly skipReason: ReplaySkipReason | null;
  readonly authorizesExecution: false;
}

export type ReplaySegmentLabel = "OVERALL" | "IN_SAMPLE" | "OUT_OF_SAMPLE";

export interface ReplaySegmentMetrics {
  readonly label: ReplaySegmentLabel;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalCycles: number;
  readonly reviewOnlyCount: number;
  readonly noSelectionCount: number;
  readonly blockedCount: number;
  readonly completedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number;
  readonly netPnlCents: number;
  readonly grossProfitCents: number;
  readonly grossLossCents: number;
  /** `null` when no losing trade exists, so the ratio is not defined. */
  readonly profitFactor: number | null;
  readonly expectancyCents: number;
  readonly maxDrawdownCents: number;
  readonly evidenceSufficient: boolean;
  readonly authorizesExecution: false;
}

export interface ReplayEvaluationResult {
  readonly inputValid: boolean;
  readonly validationErrors: readonly string[];
  readonly overall: ReplaySegmentMetrics;
  readonly inSample: ReplaySegmentMetrics | null;
  readonly outOfSample: ReplaySegmentMetrics | null;
  readonly trades: readonly ReplayTrade[];
  readonly cycles: readonly ReplayCycleRecord[];
  readonly dayLossLockouts: number;
  readonly authorizesExecution: false;
  readonly executionPermitted: false;
}

interface NormalizedSlices {
  readonly ok: true;
  readonly slices: readonly ReplaySlice[];
}

interface SliceValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

interface NormalizedOptions {
  readonly ok: true;
  readonly conflictTolerancePolicy: ConflictTolerancePolicy | null;
  readonly costs: ReplayCostModel;
  readonly dailyLossLimitCents: number;
  readonly minSampleSize: number;
  readonly walkForwardSplitIndex: number | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeSlices(raw: unknown): NormalizedSlices | SliceValidationFailure {
  if (!Array.isArray(raw)) {
    return { ok: false, errors: Object.freeze(["slices must be an array"]) };
  }
  if (raw.length === 0) {
    return { ok: false, errors: Object.freeze(["slices must not be empty"]) };
  }
  if (raw.length > REPLAY_MAX_SLICES) {
    return {
      ok: false,
      errors: Object.freeze([`slices exceeds the ${REPLAY_MAX_SLICES}-slice ceiling`]),
    };
  }

  const errors: string[] = [];
  const slices: ReplaySlice[] = [];
  let previousTimestamp = -1;

  for (let index = 0; index < raw.length; index += 1) {
    const candidate = raw[index];
    const prefix = `slices[${index}]`;

    if (!isPlainRecord(candidate) || !isBoundedJsonShape(candidate)) {
      errors.push(`${prefix} is not a bounded plain object`);
      continue;
    }

    const timestampMs = candidate.timestampMs;
    const high = candidate.high;
    const low = candidate.low;
    const close = candidate.close;
    const bundles = candidate.bundles;

    if (!isSafeNonNegativeInteger(timestampMs)) {
      errors.push(`${prefix}.timestampMs must be a non-negative safe integer`);
      continue;
    }
    if (timestampMs <= previousTimestamp) {
      errors.push(`${prefix}.timestampMs must be strictly increasing`);
      continue;
    }
    if (!isFinitePositive(high) || !isFinitePositive(low) || !isFinitePositive(close)) {
      errors.push(`${prefix} high, low and close must be finite positive numbers`);
      continue;
    }
    if (high < low) {
      errors.push(`${prefix}.high must be greater than or equal to low`);
      continue;
    }
    if (close < low || close > high) {
      errors.push(`${prefix}.close must lie within [low, high]`);
      continue;
    }
    if (!Array.isArray(bundles)) {
      errors.push(`${prefix}.bundles must be an array`);
      continue;
    }
    if (!bundles.every((bundle) => isBoundedJsonShape(bundle))) {
      errors.push(`${prefix}.bundles contains an unbounded or non-JSON value`);
      continue;
    }

    previousTimestamp = timestampMs;
    slices.push(Object.freeze({
      timestampMs,
      bundles: Object.freeze([...bundles]),
      high,
      low,
      close,
    }));
  }

  if (errors.length > 0) {
    return { ok: false, errors: Object.freeze(errors) };
  }
  return { ok: true, slices: Object.freeze(slices) };
}

function normalizeOptions(
  raw: unknown,
  sliceCount: number,
): NormalizedOptions | { readonly ok: false; readonly errors: readonly string[] } {
  const input = isPlainRecord(raw) ? raw : {};
  const errors: string[] = [];

  const rawCosts = input.costs;
  let spreadCents = 0;
  let slippageCents = 0;
  if (rawCosts !== undefined) {
    if (!isPlainRecord(rawCosts)) {
      errors.push("costs must be a plain object");
    } else {
      if (rawCosts.spreadCents !== undefined) {
        if (isSafeNonNegativeInteger(rawCosts.spreadCents)) {
          spreadCents = rawCosts.spreadCents;
        } else {
          errors.push("costs.spreadCents must be a non-negative safe integer");
        }
      }
      if (rawCosts.slippageCents !== undefined) {
        if (isSafeNonNegativeInteger(rawCosts.slippageCents)) {
          slippageCents = rawCosts.slippageCents;
        } else {
          errors.push("costs.slippageCents must be a non-negative safe integer");
        }
      }
    }
  }

  const defaultDailyLimitCents = DEFAULT_DAILY_LOSS_LIMIT_USD * 100;
  let dailyLossLimitCents = defaultDailyLimitCents;
  if (input.dailyLossLimitCents !== undefined) {
    if (
      isSafeNonNegativeInteger(input.dailyLossLimitCents)
      && input.dailyLossLimitCents > 0
      && input.dailyLossLimitCents <= MAX_CONFIG_INTEGER
    ) {
      dailyLossLimitCents = input.dailyLossLimitCents;
    } else {
      errors.push("dailyLossLimitCents must be a positive bounded safe integer");
    }
  }

  let minSampleSize = REPLAY_DEFAULT_MIN_SAMPLE_SIZE;
  if (input.minSampleSize !== undefined) {
    if (
      isSafeNonNegativeInteger(input.minSampleSize)
      && input.minSampleSize > 0
      && input.minSampleSize <= MAX_CONFIG_INTEGER
    ) {
      minSampleSize = input.minSampleSize;
    } else {
      errors.push("minSampleSize must be a positive bounded safe integer");
    }
  }

  let walkForwardSplitIndex: number | null = null;
  if (input.walkForwardSplitIndex !== undefined) {
    if (
      isSafeNonNegativeInteger(input.walkForwardSplitIndex)
      && input.walkForwardSplitIndex <= sliceCount
    ) {
      walkForwardSplitIndex = input.walkForwardSplitIndex;
    } else {
      errors.push("walkForwardSplitIndex must be an integer within the slice range");
    }
  }

  let conflictTolerancePolicy: ConflictTolerancePolicy | null = null;
  const rawPolicy = input.conflictTolerancePolicy;
  if (rawPolicy !== undefined && rawPolicy !== null) {
    if (
      typeof rawPolicy === "object"
      && typeof (rawPolicy as { evaluate?: unknown }).evaluate === "function"
    ) {
      conflictTolerancePolicy = rawPolicy as ConflictTolerancePolicy;
    } else {
      errors.push("conflictTolerancePolicy must expose an evaluate function");
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors: Object.freeze(errors) };
  }

  return {
    ok: true,
    conflictTolerancePolicy,
    costs: Object.freeze({ spreadCents, slippageCents }),
    dailyLossLimitCents,
    minSampleSize,
    walkForwardSplitIndex,
  };
}

function emptyMetrics(
  label: ReplaySegmentLabel,
  startIndex: number,
  endIndex: number,
  minSampleSize: number,
): ReplaySegmentMetrics {
  return Object.freeze({
    label,
    startIndex,
    endIndex,
    totalCycles: 0,
    reviewOnlyCount: 0,
    noSelectionCount: 0,
    blockedCount: 0,
    completedTrades: 0,
    wins: 0,
    losses: 0,
    winRate: 0,
    netPnlCents: 0,
    grossProfitCents: 0,
    grossLossCents: 0,
    profitFactor: 0,
    expectancyCents: 0,
    maxDrawdownCents: 0,
    evidenceSufficient: minSampleSize <= 0,
    authorizesExecution: false as const,
  });
}

function computeMetrics(
  label: ReplaySegmentLabel,
  startIndex: number,
  endIndex: number,
  cycles: readonly ReplayCycleRecord[],
  trades: readonly ReplayTrade[],
  minSampleSize: number,
): ReplaySegmentMetrics {
  const segmentCycles = cycles.filter(
    (cycle) => cycle.sliceIndex >= startIndex && cycle.sliceIndex < endIndex,
  );
  const segmentTrades = trades.filter(
    (trade) => trade.entrySliceIndex >= startIndex && trade.entrySliceIndex < endIndex,
  );

  let reviewOnlyCount = 0;
  let noSelectionCount = 0;
  let blockedCount = 0;
  for (const cycle of segmentCycles) {
    if (cycle.decision === "REVIEW_ONLY") reviewOnlyCount += 1;
    else if (cycle.decision === "NO_SELECTION") noSelectionCount += 1;
    else if (cycle.decision === "BLOCKED") blockedCount += 1;
  }

  let wins = 0;
  let losses = 0;
  let netPnlCents = 0;
  let grossProfitCents = 0;
  let grossLossCents = 0;
  let equityCents = 0;
  let peakEquityCents = 0;
  let maxDrawdownCents = 0;

  for (const trade of segmentTrades) {
    netPnlCents += trade.netPnlCents;
    if (trade.netPnlCents > 0) {
      wins += 1;
      grossProfitCents += trade.netPnlCents;
    } else if (trade.netPnlCents < 0) {
      losses += 1;
      grossLossCents += -trade.netPnlCents;
    }

    equityCents += trade.netPnlCents;
    if (equityCents > peakEquityCents) peakEquityCents = equityCents;
    const drawdown = peakEquityCents - equityCents;
    if (drawdown > maxDrawdownCents) maxDrawdownCents = drawdown;
  }

  const completedTrades = segmentTrades.length;
  const winRate = completedTrades === 0 ? 0 : wins / completedTrades;
  const profitFactor = grossLossCents === 0
    ? (grossProfitCents === 0 ? 0 : null)
    : grossProfitCents / grossLossCents;
  const expectancyCents = completedTrades === 0
    ? 0
    : Math.round(netPnlCents / completedTrades);

  return Object.freeze({
    label,
    startIndex,
    endIndex,
    totalCycles: segmentCycles.length,
    reviewOnlyCount,
    noSelectionCount,
    blockedCount,
    completedTrades,
    wins,
    losses,
    winRate,
    netPnlCents,
    grossProfitCents,
    grossLossCents,
    profitFactor,
    expectancyCents,
    maxDrawdownCents,
    evidenceSufficient: completedTrades >= minSampleSize,
    authorizesExecution: false as const,
  });
}

interface ActiveTrade {
  readonly candidate: ScoredCandidate;
  readonly entrySliceIndex: number;
  readonly entryTimestampMs: number;
  readonly plannedRiskCents: number;
  readonly riskDistance: number;
  readonly rewardDistance: number;
  readonly costsCents: number;
}

function isValidGeometry(candidate: ScoredCandidate): boolean {
  const { direction, entryPrice, stopLoss, targetPrice } = candidate;
  if (!isFinitePositive(entryPrice)) return false;
  if (stopLoss === null || targetPrice === null) return false;
  if (!isFinitePositive(stopLoss) || !isFinitePositive(targetPrice)) return false;
  if (direction === "BUY") return stopLoss < entryPrice && entryPrice < targetPrice;
  return targetPrice < entryPrice && entryPrice < stopLoss;
}

function floatingPnlCents(trade: ActiveTrade, close: number): number {
  const move = trade.candidate.direction === "BUY"
    ? close - trade.candidate.entryPrice
    : trade.candidate.entryPrice - close;
  return Math.round((move * trade.plannedRiskCents) / trade.riskDistance);
}

function targetPnlCents(trade: ActiveTrade): number {
  return Math.round((trade.rewardDistance * trade.plannedRiskCents) / trade.riskDistance);
}

/**
 * Pure historical replay. Invalid input returns a fail-closed result with
 * `inputValid: false`, zeroed metrics, and no trades. The function never throws
 * for malformed caller data.
 */
export function evaluateReplaySeries(input: unknown): ReplayEvaluationResult {
  const rawInput = isPlainRecord(input) ? input : {};
  const normalizedSlices = normalizeSlices(rawInput.slices);
  const sliceCount = Array.isArray(rawInput.slices) ? rawInput.slices.length : 0;
  const normalizedOptions = normalizeOptions(rawInput, sliceCount);

  if (!normalizedSlices.ok || !normalizedOptions.ok) {
    const errors = [
      ...(normalizedSlices.ok ? [] : normalizedSlices.errors),
      ...(normalizedOptions.ok ? [] : normalizedOptions.errors),
    ];
    const minSampleSize = normalizedOptions.ok
      ? normalizedOptions.minSampleSize
      : REPLAY_DEFAULT_MIN_SAMPLE_SIZE;
    return Object.freeze({
      inputValid: false,
      validationErrors: Object.freeze(errors),
      overall: emptyMetrics("OVERALL", 0, sliceCount, minSampleSize),
      inSample: null,
      outOfSample: null,
      trades: Object.freeze([] as ReplayTrade[]),
      cycles: Object.freeze([] as ReplayCycleRecord[]),
      dayLossLockouts: 0,
      authorizesExecution: false as const,
      executionPermitted: false as const,
    });
  }

  const { slices } = normalizedSlices;
  const {
    conflictTolerancePolicy,
    costs,
    dailyLossLimitCents,
    minSampleSize,
    walkForwardSplitIndex,
  } = normalizedOptions;

  const trades: ReplayTrade[] = [];
  const cycles: ReplayCycleRecord[] = [];

  let activeTrade: ActiveTrade | null = null;
  let currentDayKey: number | null = null;
  let dayRealizedCents = 0;
  let dayLocked = false;
  let dayLossLockouts = 0;

  const closeTrade = (
    exitSliceIndex: number,
    exitTimestampMs: number,
    exitReason: ReplayExitReason,
    grossPnlCents: number,
  ): void => {
    if (activeTrade === null) return;
    const trade = activeTrade;
    const netPnlCents = grossPnlCents - trade.costsCents;
    dayRealizedCents += netPnlCents;
    if (!dayLocked && dayRealizedCents <= -dailyLossLimitCents) {
      dayLocked = true;
      dayLossLockouts += 1;
    }
    trades.push(Object.freeze({
      candidateId: trade.candidate.candidateId,
      brokerSymbol: trade.candidate.brokerSymbol,
      direction: trade.candidate.direction,
      entrySliceIndex: trade.entrySliceIndex,
      exitSliceIndex,
      entryTimestampMs: trade.entryTimestampMs,
      exitTimestampMs,
      entryPrice: trade.candidate.entryPrice,
      stopLoss: trade.candidate.stopLoss as number,
      targetPrice: trade.candidate.targetPrice as number,
      plannedRiskCents: trade.plannedRiskCents,
      exitReason,
      grossPnlCents,
      costsCents: trade.costsCents,
      netPnlCents,
      authorizesExecution: false as const,
    }));
    activeTrade = null;
  };

  for (let index = 0; index < slices.length; index += 1) {
    const slice = slices[index]!;
    const dayKey = Math.floor(slice.timestampMs / MS_PER_UTC_DAY);
    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      dayRealizedCents = 0;
      dayLocked = false;
    }

    // Resolve any trade opened on an earlier slice. Same-bar stop and target
    // both being touched is treated as a stop-loss first: the conservative
    // worst case.
    if (activeTrade !== null) {
      const trade = activeTrade;
      const slHit = trade.candidate.direction === "BUY"
        ? slice.low <= (trade.candidate.stopLoss as number)
        : slice.high >= (trade.candidate.stopLoss as number);
      const tpHit = trade.candidate.direction === "BUY"
        ? slice.high >= (trade.candidate.targetPrice as number)
        : slice.low <= (trade.candidate.targetPrice as number);

      if (slHit) {
        closeTrade(index, slice.timestampMs, "STOP_LOSS", -trade.plannedRiskCents);
      } else if (tpHit) {
        closeTrade(index, slice.timestampMs, "TARGET", targetPnlCents(trade));
      } else {
        const floating = floatingPnlCents(trade, slice.close);
        if (dayRealizedCents + floating <= -dailyLossLimitCents) {
          closeTrade(index, slice.timestampMs, "DAILY_LOSS_LIMIT", floating);
        }
      }
    }

    const observedOpenPositions: 0 | 1 = activeTrade === null ? 0 : 1;
    const cycle = runReadOnlyResearchCycle({
      bundles: slice.bundles,
      observation: {
        consistency: "CONSISTENT",
        environment: "DEMO",
        openPositions: observedOpenPositions,
        pendingEntryOrders: 0,
      },
      conflictTolerancePolicy,
      runId: `replay:${slice.timestampMs}`,
      clockMs: slice.timestampMs,
      agentAddress: REPLAY_AGENT_ADDRESS,
    });

    const decision = cycle.decision.decision;
    let tradeOpened = false;
    let skipReason: ReplaySkipReason | null = null;

    if (decision === "REVIEW_ONLY") {
      if (activeTrade !== null) {
        skipReason = "POSITION_OPEN";
      } else if (dayLocked) {
        skipReason = "DAILY_LOSS_LIMIT";
      } else {
        const candidate = cycle.rankedCandidates.find(
          (ranked) => ranked.candidateId === cycle.summary.candidateId,
        ) ?? null;

        if (candidate === null || !isValidGeometry(candidate)) {
          skipReason = "NO_ELIGIBLE_TRADE";
        } else {
          const stopLoss = candidate.stopLoss as number;
          const targetPrice = candidate.targetPrice as number;
          activeTrade = {
            candidate,
            entrySliceIndex: index,
            entryTimestampMs: slice.timestampMs,
            plannedRiskCents: candidate.plannedRiskCents,
            riskDistance: Math.abs(candidate.entryPrice - stopLoss),
            rewardDistance: Math.abs(targetPrice - candidate.entryPrice),
            costsCents: costs.spreadCents + costs.slippageCents,
          };
          tradeOpened = true;
        }
      }
    }

    cycles.push(Object.freeze({
      sliceIndex: index,
      timestampMs: slice.timestampMs,
      decision,
      reviewStatus: cycle.reviewStatus,
      openPositions: observedOpenPositions,
      candidateId: cycle.summary.candidateId,
      brokerSymbol: cycle.summary.brokerSymbol,
      tradeOpened,
      tradeSkipped: skipReason !== null,
      skipReason,
      authorizesExecution: false as const,
    }));
  }

  const overall = computeMetrics(
    "OVERALL",
    0,
    slices.length,
    cycles,
    trades,
    minSampleSize,
  );

  let inSample: ReplaySegmentMetrics | null = null;
  let outOfSample: ReplaySegmentMetrics | null = null;
  if (walkForwardSplitIndex !== null) {
    inSample = computeMetrics(
      "IN_SAMPLE",
      0,
      walkForwardSplitIndex,
      cycles,
      trades,
      minSampleSize,
    );
    outOfSample = computeMetrics(
      "OUT_OF_SAMPLE",
      walkForwardSplitIndex,
      slices.length,
      cycles,
      trades,
      minSampleSize,
    );
  }

  return Object.freeze({
    inputValid: true,
    validationErrors: Object.freeze([] as string[]),
    overall,
    inSample,
    outOfSample,
    trades: Object.freeze([...trades]),
    cycles: Object.freeze([...cycles]),
    dayLossLockouts,
    authorizesExecution: false as const,
    executionPermitted: false as const,
  });
}
