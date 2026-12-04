/**
 * Research-to-E-9 adapter.
 *
 * This module is a pure, deterministic mapping boundary. It accepts a validated
 * research candidate plus explicitly supplied quote, instrument, and order
 * economics, then delegates every economic calculation to the existing
 * `evaluateE9OrderEconomics` implementation.
 *
 * It does not import, call, or reference the execution gateway. A successful
 * result is an evaluation object, never an order or a submission.
 *
 * No broker specification is created or inferred here. Contract size, tick
 * size, tick value, volume minimum, volume step, commission, slippage, swap,
 * and FX conversion must all be supplied explicitly. Missing values fail
 * closed; they are never defaulted to zero, identity, or a typical instrument
 * value.
 */

import {
  E9_APPROVED_SYMBOLS,
  evaluateE9OrderEconomics,
  type E9ApprovedSymbol,
  type E9Direction,
  type E9EvaluationInput,
  type E9EvaluationResult,
  type E9FxConversion,
  type E9RejectCode,
} from "./e9-fixed-point.js";
import { instrumentIdForSymbol, isApprovedSymbol } from "../market-data/contract.js";
import { validateResearchCandidate } from "../research-contract/validation.js";

/**
 * The actual validated research candidate type, obtained through the approved
 * validation module so this adapter does not depend on a duplicate contract.
 */
type ValidatedResearchCandidate = Extract<
  ReturnType<
    (typeof import("../research-contract/validation.js"))["validateResearchCandidate"]
  >,
  { valid: true }
>["value"];

export type ResearchRiskAdapterRejectCode =
  | E9RejectCode
  | "ADAPTER_CANDIDATE_INVALID"
  | "ADAPTER_SYMBOL_INSTRUMENT_MISMATCH"
  | "ADAPTER_REQUIRED_INPUT_MISSING"
  | "ADAPTER_PRICE_NOT_EXACT";

export type E9EvaluationSuccess = Extract<E9EvaluationResult, { ok: true }>;

export interface ResearchRiskAdapterInput {
  /** A candidate returned by `validateResearchCandidate` / `evaluateCandidateRun`. */
  readonly candidate: ValidatedResearchCandidate;
  /** Explicit executable quote. */
  readonly bidDecimal: string;
  readonly askDecimal: string;
  readonly quoteTimestampMs: number;
  readonly nowMs: number;
  /** Explicit order economics. */
  readonly volumeLotsDecimal: string;
  readonly contractSizeDecimal: string;
  readonly tickSizeDecimal: string;
  readonly tickValueUsdDecimal: string;
  readonly volumeMinDecimal: string;
  readonly volumeStepDecimal: string;
  readonly roundTurnCommissionUsdDecimal: string;
  readonly slippageAllowanceUsdDecimal: string;
  readonly swapUsdDecimal: string;
  readonly fxConversion: E9FxConversion;
}

export type ResearchRiskAdapterResult =
  | {
      readonly ok: true;
      readonly evaluation: E9EvaluationSuccess;
      readonly e9Input: E9EvaluationInput;
    }
  | {
      readonly ok: false;
      readonly reasonCode: ResearchRiskAdapterRejectCode;
      readonly detail: string;
    };

const REQUIRED_STRING_FIELDS = Object.freeze([
  "bidDecimal",
  "askDecimal",
  "volumeLotsDecimal",
  "contractSizeDecimal",
  "tickSizeDecimal",
  "tickValueUsdDecimal",
  "volumeMinDecimal",
  "volumeStepDecimal",
  "roundTurnCommissionUsdDecimal",
  "slippageAllowanceUsdDecimal",
  "swapUsdDecimal",
] as const);

function reject(
  reasonCode: ResearchRiskAdapterRejectCode,
  detail: string,
): ResearchRiskAdapterResult {
  return Object.freeze({ ok: false as const, reasonCode, detail });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type NumberMapping =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reasonCode: ResearchRiskAdapterRejectCode; readonly detail: string };

/**
 * Convert a validated research price to the exact decimal string E-9 consumes.
 * JavaScript's shortest round-trip representation is used; exponential notation
 * is rejected rather than rounded or reinterpreted.
 */
function mapPrice(value: unknown, field: string): NumberMapping {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return {
      ok: false,
      reasonCode: "REJECT_INVALID_NUMBER",
      detail: `${field} must be a finite number`,
    };
  }
  const text = String(value);
  if (text.includes("e") || text.includes("E")) {
    return {
      ok: false,
      reasonCode: "ADAPTER_PRICE_NOT_EXACT",
      detail: `${field} has no exact plain-decimal representation`,
    };
  }
  return { ok: true, value: text };
}

/**
 * Map validated research plus explicit market/order inputs into E-9 and evaluate
 * them. No order is submitted and no gateway state is touched.
 */
export function evaluateResearchCandidateRisk(
  input: ResearchRiskAdapterInput,
): ResearchRiskAdapterResult {
  if (!isRecord(input)) {
    return reject("ADAPTER_CANDIDATE_INVALID", "adapter input is required");
  }

  // TypeScript types and casts are not runtime proof. Re-run the approved
  // validator at this boundary; an object that was never validated, or whose
  // fields were mutated after validation, must not reach E-9 mapping.
  const validation = validateResearchCandidate(
    (input as unknown as Record<string, unknown>).candidate,
  );
  if (!validation.valid) {
    return reject(
      "ADAPTER_CANDIDATE_INVALID",
      `research candidate failed runtime validation: ${validation.reasonCode}`,
    );
  }

  const candidate = validation.value as unknown as Record<string, unknown>;

  const symbol = candidate.brokerSymbol;
  if (
    typeof symbol !== "string"
    || !isApprovedSymbol(symbol)
    || !(E9_APPROVED_SYMBOLS as readonly string[]).includes(symbol)
  ) {
    return reject(
      "SYMBOL_NOT_APPROVED",
      `symbol ${String(symbol)} is not in {XAUUSD, XAGUSD, EURUSD}`,
    );
  }

  const instrumentId = candidate.instrumentId;
  if (typeof instrumentId !== "string" || instrumentIdForSymbol(symbol) !== instrumentId) {
    return reject(
      "ADAPTER_SYMBOL_INSTRUMENT_MISMATCH",
      `instrumentId ${String(instrumentId)} does not match approved symbol ${symbol}`,
    );
  }

  const direction = candidate.direction;
  if (direction !== "BUY" && direction !== "SELL") {
    return reject("DIRECTION_INVALID", "direction must be BUY or SELL");
  }

  const entry = mapPrice(candidate.entryPrice, "entryPrice");
  if (!entry.ok) return reject(entry.reasonCode, entry.detail);

  if (candidate.stopLoss === null || candidate.stopLoss === undefined) {
    return reject("REJECT_STOP_MISSING_OR_INVALID", "a mandatory stop-loss is required");
  }
  const stopLoss = mapPrice(candidate.stopLoss, "stopLoss");
  if (!stopLoss.ok) return reject(stopLoss.reasonCode, stopLoss.detail);

  if (candidate.targetPrice === null || candidate.targetPrice === undefined) {
    return reject("REJECT_TARGET_INVALID", "a take-profit target is required");
  }
  const takeProfit = mapPrice(candidate.targetPrice, "targetPrice");
  if (!takeProfit.ok) return reject(takeProfit.reasonCode, takeProfit.detail);

  const runtimeInput = input as unknown as Record<string, unknown>;
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = runtimeInput[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      return reject(
        "ADAPTER_REQUIRED_INPUT_MISSING",
        `${field} is required; no implicit default is permitted`,
      );
    }
  }

  if (!Number.isSafeInteger(runtimeInput.quoteTimestampMs)) {
    return reject("ADAPTER_REQUIRED_INPUT_MISSING", "quoteTimestampMs is required");
  }
  if (!Number.isSafeInteger(runtimeInput.nowMs)) {
    return reject("ADAPTER_REQUIRED_INPUT_MISSING", "nowMs is required");
  }
  if (runtimeInput.fxConversion === undefined || runtimeInput.fxConversion === null) {
    return reject(
      "REJECT_CURRENCY_CONVERSION_UNAVAILABLE",
      "explicit fxConversion is required; identity is never assumed",
    );
  }

  const e9Input: E9EvaluationInput = Object.freeze({
    symbol: symbol as E9ApprovedSymbol,
    direction: direction as E9Direction,
    volumeLotsDecimal: input.volumeLotsDecimal,
    volumeMinDecimal: input.volumeMinDecimal,
    volumeStepDecimal: input.volumeStepDecimal,
    entryPriceDecimal: entry.value,
    stopLossDecimal: stopLoss.value,
    takeProfitDecimal: takeProfit.value,
    bidDecimal: input.bidDecimal,
    askDecimal: input.askDecimal,
    tickSizeDecimal: input.tickSizeDecimal,
    tickValueUsdDecimal: input.tickValueUsdDecimal,
    contractSizeDecimal: input.contractSizeDecimal,
    roundTurnCommissionUsdDecimal: input.roundTurnCommissionUsdDecimal,
    slippageAllowanceUsdDecimal: input.slippageAllowanceUsdDecimal,
    swapUsdDecimal: input.swapUsdDecimal,
    quoteTimestampMs: input.quoteTimestampMs,
    nowMs: input.nowMs,
    fxConversion: input.fxConversion,
  });

  const evaluation = evaluateE9OrderEconomics(e9Input);
  if (!evaluation.ok) {
    return reject(evaluation.reasonCode, evaluation.detail);
  }

  return Object.freeze({
    ok: true as const,
    evaluation,
    e9Input,
  });
}
