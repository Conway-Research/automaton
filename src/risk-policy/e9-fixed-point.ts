/**
 * E-9 Deterministic Fixed-Point Monetary Arithmetic (`10^6` micro-units).
 *
 * Implements formal specifications E-9.1 through E-9.7:
 *  - Zero IEEE-754 floating-point arithmetic in risk/reward/ratio math (`BigInt` only).
 *  - No intermediate rounding; worst-case directed rounding on final step:
 *      NetRisk  = ceil(GrossRisk) + RoundTurnCommission + SlippageAllowance
 *      NetReward = floor(GrossReward) - RoundTurnCommission - SpreadCost
 *  - Division-free bit-exact threshold comparison:
 *      NetRisk <= 2_000_000 ($2.000000)
 *      10n * NetReward >= 15n * NetRisk (1.5000:1 minimum net R:R)
 *  - Quote freshness ceiling (<= 3,000 ms) and strict tick-grid alignment.
 */

export const MICRO_SCALE = 1_000_000n;
export const MAX_PLANNED_RISK_MICRO = 2_000_000n;
export const MAX_QUOTE_AGE_MS = 3_000;
export const E9_APPROVED_SYMBOLS = Object.freeze(["XAUUSD", "XAGUSD", "EURUSD"] as const);

export type E9ApprovedSymbol = (typeof E9_APPROVED_SYMBOLS)[number];
export type E9Direction = "BUY" | "SELL";

export type E9RejectCode =
  | "SYMBOL_NOT_APPROVED"
  | "DIRECTION_INVALID"
  | "REJECT_INVALID_NUMBER"
  | "REJECT_PRICE_OFF_TICK_GRID"
  | "REJECT_STOP_MISSING_OR_INVALID"
  | "REJECT_TARGET_INVALID"
  | "REJECT_CURRENCY_CONVERSION_STALE"
  | "REJECT_CURRENCY_CONVERSION_UNAVAILABLE"
  | "REJECT_QUOTE_INVALID"
  | "REJECT_ECONOMICS_INVALID"
  | "REJECT_CONTRACT_INVALID"
  | "REJECT_SWAP_INVALID"
  | "REJECT_VOLUME_INVALID"
  | "REJECT_RISK_EXCEEDS_MAX_PLANNED"
  | "REJECT_REWARD_RISK_SUB_MINIMUM";

/**
 * D8/D11 conversion input. There is no default rate: a caller must state that
 * the instrument is already USD-quoted (`IDENTITY`) or supply an exact rate and
 * the observation timestamp that makes it fresh.
 */
export type E9FxConversion =
  | { readonly kind: "IDENTITY" }
  | { readonly kind: "RATE"; readonly rateDecimal: string; readonly timestampMs: number };

export interface E9EvaluationInput {
  readonly symbol: unknown;
  readonly direction: unknown;
  readonly volumeLotsDecimal: string;
  readonly volumeMinDecimal: string;
  readonly volumeStepDecimal: string;
  readonly entryPriceDecimal: string;
  readonly stopLossDecimal: string;
  readonly takeProfitDecimal: string;
  readonly bidDecimal: string;
  readonly askDecimal: string;
  readonly tickSizeDecimal: string;
  readonly tickValueUsdDecimal: string;
  /** D9: units per lot; required so risk is not inferred from tick value alone. */
  readonly contractSizeDecimal: string;
  readonly roundTurnCommissionUsdDecimal: string;
  readonly slippageAllowanceUsdDecimal: string;
  /** D9: non-negative carry cost in USD. */
  readonly swapUsdDecimal: string;
  readonly quoteTimestampMs: number;
  readonly nowMs: number;
  readonly fxConversion: E9FxConversion;
}

export type E9EvaluationResult =
  | {
      readonly ok: true;
      readonly symbol: E9ApprovedSymbol;
      readonly direction: E9Direction;
      readonly netRiskMicro: bigint;
      readonly netRewardMicro: bigint;
      readonly netRiskFormatted: string;
      readonly netRewardFormatted: string;
      readonly ratioScaledMillionths: bigint;
      readonly entryMicro: bigint;
      readonly stopLossMicro: bigint;
      readonly takeProfitMicro: bigint;
    }
  | {
      readonly ok: false;
      readonly reasonCode: E9RejectCode;
      readonly detail: string;
    };

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/** Parse an exact decimal string into scaled `10^6` micro-units (`BigInt`). Rejects floats/exp. */
export function parseMicroDecimal(raw: unknown): bigint | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const neg = match[1] === "-";
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  if (fracPart.length > 6) return null;
  const padded = fracPart.padEnd(6, "0");
  const absVal = BigInt(intPart) * MICRO_SCALE + BigInt(padded);
  return neg ? -absVal : absVal;
}

/** Parse higher-precision decimal string up to `decimals` places cleanly without rounding. */
export function parseScaledDecimal(raw: unknown, decimals: number): bigint | null {
  if (typeof raw !== "string" || !Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    return null;
  }
  const match = DECIMAL_RE.exec(raw.trim());
  if (!match) return null;
  const neg = match[1] === "-";
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  if (fracPart.length > decimals) return null;
  const scale = 10n ** BigInt(decimals);
  const absVal = BigInt(intPart) * scale + BigInt(fracPart.padEnd(decimals, "0"));
  return neg ? -absVal : absVal;
}

/** Format micro-units strictly with 6 decimal digits (e.g., `"2.000000"`). */
export function formatMicroDecimal(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const intPart = abs / MICRO_SCALE;
  const fracPart = (abs % MICRO_SCALE).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${intPart.toString()}.${fracPart}`;
}

function ceilDivNonNeg(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
}

function floorDivNonNeg(num: bigint, den: bigint): bigint {
  return num / den;
}

function reject(reasonCode: E9RejectCode, detail: string): E9EvaluationResult {
  return Object.freeze({ ok: false, reasonCode, detail });
}

export function evaluateE9OrderEconomics(input: E9EvaluationInput): E9EvaluationResult {
  if (typeof input.symbol !== "string" || !(E9_APPROVED_SYMBOLS as readonly string[]).includes(input.symbol)) {
    return reject("SYMBOL_NOT_APPROVED", `symbol ${String(input.symbol)} is not in {XAUUSD, XAGUSD, EURUSD}`);
  }
  if (input.direction !== "BUY" && input.direction !== "SELL") {
    return reject("DIRECTION_INVALID", "direction must be BUY or SELL");
  }
  if (!Number.isSafeInteger(input.nowMs) || !Number.isSafeInteger(input.quoteTimestampMs)
      || input.nowMs < input.quoteTimestampMs || input.nowMs - input.quoteTimestampMs > MAX_QUOTE_AGE_MS) {
    return reject("REJECT_CURRENCY_CONVERSION_STALE", "quote exceeds 3000ms freshness ceiling or invalid clock");
  }

  // D8/D11: conversion is explicit. A missing block is never treated as 1.0.
  const conversion = input.fxConversion;
  let fxRateMicro: bigint;
  if (conversion === null || typeof conversion !== "object") {
    return reject(
      "REJECT_CURRENCY_CONVERSION_UNAVAILABLE",
      "explicit fxConversion { kind: IDENTITY } or { kind: RATE } is required",
    );
  }
  if (conversion.kind === "IDENTITY") {
    fxRateMicro = MICRO_SCALE;
  } else if (conversion.kind === "RATE") {
    const rate = parseMicroDecimal(conversion.rateDecimal);
    if (rate === null || rate <= 0n) {
      return reject(
        "REJECT_CURRENCY_CONVERSION_UNAVAILABLE",
        "conversion rate must be a positive decimal string",
      );
    }
    const timestamp = conversion.timestampMs;
    if (!Number.isSafeInteger(timestamp) || timestamp < 0
        || input.nowMs < timestamp || input.nowMs - timestamp > MAX_QUOTE_AGE_MS) {
      return reject(
        "REJECT_CURRENCY_CONVERSION_STALE",
        "conversion timestamp is missing, invalid, or exceeds the 3000ms freshness ceiling",
      );
    }
    fxRateMicro = rate;
  } else {
    return reject(
      "REJECT_CURRENCY_CONVERSION_UNAVAILABLE",
      "fxConversion.kind must be IDENTITY or RATE",
    );
  }

  const volumeMicro = parseMicroDecimal(input.volumeLotsDecimal);
  const volumeMinMicro = parseMicroDecimal(input.volumeMinDecimal);
  const volumeStepMicro = parseMicroDecimal(input.volumeStepDecimal);
  const entryMicro = parseMicroDecimal(input.entryPriceDecimal);
  const stopMicro = parseMicroDecimal(input.stopLossDecimal);
  const targetMicro = parseMicroDecimal(input.takeProfitDecimal);
  const bidMicro = parseMicroDecimal(input.bidDecimal);
  const askMicro = parseMicroDecimal(input.askDecimal);
  const tickSizeMicro = parseMicroDecimal(input.tickSizeDecimal);
  const tickValueMicro = parseMicroDecimal(input.tickValueUsdDecimal);
  const contractMicro = parseMicroDecimal(input.contractSizeDecimal);
  const commissionMicro = parseMicroDecimal(input.roundTurnCommissionUsdDecimal);
  const slippageMicro = parseMicroDecimal(input.slippageAllowanceUsdDecimal);
  const swapMicro = parseMicroDecimal(input.swapUsdDecimal);

  if (volumeMicro === null || volumeMicro <= 0n || tickSizeMicro === null || tickSizeMicro <= 0n
      || tickValueMicro === null || tickValueMicro <= 0n || commissionMicro === null || commissionMicro < 0n
      || slippageMicro === null || slippageMicro < 0n || fxRateMicro <= 0n) {
    return reject("REJECT_ECONOMICS_INVALID", "invalid volume, tick, fee, slippage, or conversion parameter");
  }
  if (contractMicro === null || contractMicro <= 0n) {
    return reject("REJECT_CONTRACT_INVALID", "contract size must be a positive exact decimal");
  }
  if (swapMicro === null || swapMicro < 0n) {
    return reject("REJECT_SWAP_INVALID", "swap carry cost must be a non-negative exact decimal");
  }
  // D10: volume minimum and step are mandatory and are checked in integer
  // micro-lots, so no floating-point modulo is involved.
  if (volumeMinMicro === null || volumeMinMicro <= 0n
      || volumeStepMicro === null || volumeStepMicro <= 0n) {
    return reject("REJECT_VOLUME_INVALID", "volume minimum and step must be positive exact decimals");
  }
  if (volumeMicro < volumeMinMicro) {
    return reject("REJECT_VOLUME_INVALID", "volume is below the broker minimum");
  }
  if ((volumeMicro - volumeMinMicro) % volumeStepMicro !== 0n) {
    return reject("REJECT_VOLUME_INVALID", "volume is not aligned to the broker volume step");
  }
  // D9: tick value must be exactly contractSize * tickSize in USD. A mismatch
  // means the supplied economics describe different instruments.
  const impliedTickValueNumerator = contractMicro * tickSizeMicro;
  if (impliedTickValueNumerator % MICRO_SCALE !== 0n
      || impliedTickValueNumerator / MICRO_SCALE !== tickValueMicro) {
    return reject(
      "REJECT_ECONOMICS_INVALID",
      "tick value is inconsistent with contract size and tick size",
    );
  }
  if (bidMicro === null || askMicro === null || bidMicro <= 0n || askMicro <= 0n || askMicro < bidMicro) {
    return reject("REJECT_QUOTE_INVALID", "invalid executable bid/ask quote");
  }
  if (entryMicro === null || entryMicro <= 0n) {
    return reject("REJECT_INVALID_NUMBER", "entry price must be positive decimal string");
  }
  if (stopMicro === null || stopMicro <= 0n) {
    return reject("REJECT_STOP_MISSING_OR_INVALID", "mandatory protective stop-loss is missing or non-positive");
  }
  if (targetMicro === null || targetMicro <= 0n) {
    return reject("REJECT_TARGET_INVALID", "take-profit must be positive");
  }

  // E-9.6 strict tick-grid alignment
  if (entryMicro % tickSizeMicro !== 0n || stopMicro % tickSizeMicro !== 0n || targetMicro % tickSizeMicro !== 0n) {
    return reject("REJECT_PRICE_OFF_TICK_GRID", "entry, stop-loss, or take-profit is not aligned to tick size");
  }

  // E-9.5 executable prices: Buy enters at Ask / exits at Bid; Sell enters at Bid / exits at Ask.
  if (input.direction === "BUY") {
    if (stopMicro >= bidMicro || stopMicro >= entryMicro) {
      return reject("REJECT_STOP_MISSING_OR_INVALID", "BUY stop-loss must lie strictly below Bid and Entry");
    }
    if (targetMicro <= entryMicro) {
      return reject("REJECT_TARGET_INVALID", "BUY take-profit must lie strictly above Entry");
    }
  } else {
    if (stopMicro <= askMicro || stopMicro <= entryMicro) {
      return reject("REJECT_STOP_MISSING_OR_INVALID", "SELL stop-loss must lie strictly above Ask and Entry");
    }
    if (targetMicro >= entryMicro) {
      return reject("REJECT_TARGET_INVALID", "SELL take-profit must lie strictly below Entry");
    }
  }

  const execEntryMicro = input.direction === "BUY" ? askMicro : bidMicro;
  const execStopExitDeltaMicro = input.direction === "BUY" ? execEntryMicro - stopMicro : stopMicro - execEntryMicro;
  const execTargetDeltaMicro = input.direction === "BUY" ? targetMicro - execEntryMicro : execEntryMicro - targetMicro;

  if (execStopExitDeltaMicro <= 0n) {
    return reject("REJECT_STOP_MISSING_OR_INVALID", "stop distance from executable entry must be positive");
  }
  if (execTargetDeltaMicro <= 0n) {
    return reject("REJECT_TARGET_INVALID", "target distance from executable entry must be positive");
  }

  // Full 128-bit style BigInt intermediate product without intermediate rounding:
  // GrossUSD_micro = ceil/floor( (priceDeltaMicro / tickSizeMicro) * tickValueMicro * (volumeMicro / MICRO_SCALE) * (fxRateMicro / MICRO_SCALE) )
  //
  // D9: entry is already the executable side (Ask for BUY, Bid for SELL), so
  // the spread is embedded exactly once in every distance below. Subtracting a
  // separate spread cost would count it a second time and is deliberately not
  // done.
  const denominator = tickSizeMicro * MICRO_SCALE * MICRO_SCALE;
  const grossRiskNumerator = execStopExitDeltaMicro * tickValueMicro * volumeMicro * fxRateMicro;
  const grossRewardNumerator = execTargetDeltaMicro * tickValueMicro * volumeMicro * fxRateMicro;

  // Directed worst-case rounding at the final step only (E-9.2)
  const grossRiskMicro = ceilDivNonNeg(grossRiskNumerator, denominator);
  const grossRewardMicro = floorDivNonNeg(grossRewardNumerator, denominator);

  const netRiskMicro = grossRiskMicro + commissionMicro + slippageMicro + swapMicro;
  const netRewardMicro = grossRewardMicro - commissionMicro;

  if (netRiskMicro > MAX_PLANNED_RISK_MICRO) {
    return reject(
      "REJECT_RISK_EXCEEDS_MAX_PLANNED",
      `net risk $${formatMicroDecimal(netRiskMicro)} exceeds $2.000000 ceiling`,
    );
  }
  if (netRewardMicro <= 0n || 10n * netRewardMicro < 15n * netRiskMicro) {
    return reject(
      "REJECT_REWARD_RISK_SUB_MINIMUM",
      `net R:R below strict 1.5000:1 threshold (risk=$${formatMicroDecimal(netRiskMicro)}, reward=$${formatMicroDecimal(netRewardMicro)})`,
    );
  }

  return Object.freeze({
    ok: true,
    symbol: input.symbol as E9ApprovedSymbol,
    direction: input.direction,
    netRiskMicro,
    netRewardMicro,
    netRiskFormatted: formatMicroDecimal(netRiskMicro),
    netRewardFormatted: formatMicroDecimal(netRewardMicro),
    ratioScaledMillionths: (netRewardMicro * MICRO_SCALE) / netRiskMicro,
    entryMicro,
    stopLossMicro: stopMicro,
    takeProfitMicro: targetMicro,
  });
}
