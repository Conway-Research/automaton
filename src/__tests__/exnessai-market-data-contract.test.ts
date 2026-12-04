import { describe, expect, it } from "vitest";
import {
  APPROVED_MARKET_SYMBOLS,
  MARKET_DATA_FRESHNESS_LIMITS,
  MARKET_INSTRUMENTS,
  MAX_CANDLE_MAX_AGE_MS,
  MAX_QUOTE_MAX_AGE_MS,
  instrumentIdForSymbol,
  normalizeFreshnessPolicy,
  parseMarketDataRequest,
  validateMarketDataResponse,
} from "../market-data/contract.js";

const freshness = { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000 };
const now = Date.parse("2026-11-10T10:00:00.000Z");
const quote = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, requestId: "req-1", status: "OK", serverTimeUtc: "2026-11-10T09:59:59.000Z",
  operation: "quote", symbol: "EURUSD", dataSourceStatus: "CONNECTED",
  dataTimestampUtc: "2026-11-10T09:59:58.000Z", dataFreshnessMs: 2_000,
  bid: 1.08, ask: 1.0801, spread: 0.0001, dataQualityStatus: "VALID", ...overrides,
});

describe("ExnessAI read-only market data contract", () => {
  it("accepts the three permitted instruments and rejects every other symbol", () => {
    for (const symbol of ["XAUUSD", "XAGUSD", "EURUSD"]) {
      expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "quote", symbol })).not.toBeNull();
    }
    for (const symbol of ["NAS100", "USTEC", "BTCUSD", "US100", "NAS100m", "USTECm", "XAUUSDm", "EURUSDm", "DXY"]) {
      expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "quote", symbol })).toBeNull();
    }
    expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "order_send", symbol: "EURUSD" })).toBeNull();
    expect(parseMarketDataRequest({ schemaVersion: 1, operation: "health" })).toBeNull();
    expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "health", extra: "not-allowed" })).toBeNull();
    expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "health", padding: "x".repeat(5_000) })).toBeNull();
  });

  it("maps strictly the three approved broker symbols to their three instruments", () => {
    const instrumentIds = Object.values(MARKET_INSTRUMENTS).map((instrument) => instrument.instrumentId);
    expect(instrumentIds).toEqual(["GOLD", "SILVER", "EURUSD"]);
    expect(new Set(instrumentIds).size).toBe(3);
    expect(instrumentIdForSymbol("XAUUSD")).toBe("GOLD");
    expect(instrumentIdForSymbol("XAGUSD")).toBe("SILVER");
    expect(instrumentIdForSymbol("EURUSD")).toBe("EURUSD");
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("BTCUSD");
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("USTEC");
    expect(APPROVED_MARKET_SYMBOLS).not.toContain("NAS100");
  });

  it("accepts fresh valid quotes and rejects stale, future, invalid, or malformed data", () => {
    const validQuote = quote();
    expect(validateMarketDataResponse(validQuote, freshness, now).valid).toBe(true);
    const sanitized = validateMarketDataResponse({ ...validQuote, accountNumber: "must-strip" }, freshness, now);
    expect(sanitized.valid).toBe(true);
    if (sanitized.valid) expect(sanitized.response).not.toHaveProperty("accountNumber");
    expect(validateMarketDataResponse(quote(), freshness, now, {
      schemaVersion: 1, requestId: "other", operation: "quote", symbol: "EURUSD",
    })).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse(quote({ dataTimestampUtc: "2026-11-10T09:59:00.000Z" }), freshness, now)).toMatchObject({ valid: false, status: "STALE" });
    expect(validateMarketDataResponse(quote({ dataTimestampUtc: "2026-11-10T10:00:01.000Z" }), freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse(quote({ bid: 1.081, ask: 1.08 }), freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse(quote({ bid: Number.NaN }), freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse(quote({ spread: 0.5 }), freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse(quote({ dataFreshnessMs: 20_000 }), freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse({ operation: "quote" }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
  });

  it("freezes strictly XAUUSD, XAGUSD, and EURUSD as approved market symbols", () => {
    expect(MARKET_INSTRUMENTS.GOLD.defaultBrokerSymbol).toBe("XAUUSD");
    expect(MARKET_INSTRUMENTS.SILVER.defaultBrokerSymbol).toBe("XAGUSD");
    expect(MARKET_INSTRUMENTS.EURUSD.defaultBrokerSymbol).toBe("EURUSD");
    expect(APPROVED_MARKET_SYMBOLS).toEqual(["XAUUSD", "XAGUSD", "EURUSD"]);
  });

  it("freezes shared market allowlists and nested instrument definitions", () => {
    expect(Object.isFrozen(APPROVED_MARKET_SYMBOLS)).toBe(true);
    expect(Object.isFrozen(MARKET_INSTRUMENTS)).toBe(true);
    expect(Object.isFrozen(MARKET_INSTRUMENTS.GOLD)).toBe(true);
    expect(Object.isFrozen(MARKET_INSTRUMENTS.GOLD.brokerSymbols)).toBe(true);

    try { (APPROVED_MARKET_SYMBOLS as unknown as string[]).push("BTCUSD"); } catch { /* frozen */ }
    try { (MARKET_INSTRUMENTS.GOLD.brokerSymbols as unknown as string[]).push("BTCUSD"); } catch { /* frozen */ }
    try { (MARKET_INSTRUMENTS.GOLD as { defaultBrokerSymbol: string }).defaultBrokerSymbol = "BTCUSD"; } catch { /* frozen */ }

    expect(APPROVED_MARKET_SYMBOLS).not.toContain("BTCUSD");
    expect(MARKET_INSTRUMENTS.GOLD.brokerSymbols).toEqual(["XAUUSD"]);
    expect(MARKET_INSTRUMENTS.GOLD.defaultBrokerSymbol).toBe("XAUUSD");
    expect(parseMarketDataRequest({ schemaVersion: 1, requestId: "1", operation: "quote", symbol: "BTCUSD" })).toBeNull();
  });

  it("copies, freezes, and bounds freshness policy values", () => {
    const copied = normalizeFreshnessPolicy({ quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000 });
    expect(copied).toEqual({ quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000 });
    expect(Object.isFrozen(copied)).toBe(true);
    expect(MARKET_DATA_FRESHNESS_LIMITS).toEqual({
      quoteMaxAgeMs: MAX_QUOTE_MAX_AGE_MS,
      candleMaxAgeMs: MAX_CANDLE_MAX_AGE_MS,
    });
    expect(normalizeFreshnessPolicy({
      quoteMaxAgeMs: MAX_QUOTE_MAX_AGE_MS,
      candleMaxAgeMs: MAX_CANDLE_MAX_AGE_MS,
    })).not.toBeNull();
    expect(normalizeFreshnessPolicy({ quoteMaxAgeMs: 0, candleMaxAgeMs: 0 })).not.toBeNull();

    for (const invalid of [
      null,
      {},
      { quoteMaxAgeMs: 5_000 },
      { candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: -1, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: -1 },
      { quoteMaxAgeMs: Number.NaN, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: Number.POSITIVE_INFINITY },
      { quoteMaxAgeMs: MAX_QUOTE_MAX_AGE_MS + 1, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: MAX_CANDLE_MAX_AGE_MS + 1 },
      { quoteMaxAgeMs: "5000", candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: true, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000.5, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000, extra: 1 },
    ]) {
      expect(normalizeFreshnessPolicy(invalid)).toBeNull();
    }

    expect(validateMarketDataResponse(quote(), {
      quoteMaxAgeMs: MAX_QUOTE_MAX_AGE_MS + 1,
      candleMaxAgeMs: 60_000,
    }, now)).toMatchObject({
      valid: false,
      usable: false,
      status: "UNAVAILABLE",
      reason: "FRESHNESS_POLICY_INVALID",
    });
  });

  it("distinguishes structural validity from usable market data", () => {
    for (const status of ["STALE", "UNAVAILABLE", "REJECTED"] as const) {
      const checked = validateMarketDataResponse({
        schemaVersion: 1,
        requestId: "req-error",
        status,
        serverTimeUtc: "2026-11-10T09:59:59.000Z",
        operation: "quote",
        symbol: "EURUSD",
        dataSourceStatus: "DISCONNECTED",
        dataTimestampUtc: null,
        dataFreshnessMs: null,
        dataQualityStatus: "UNKNOWN",
        errorCode: "PROVIDER_NOT_USABLE",
      }, freshness, now);
      expect(checked).toMatchObject({ valid: true, usable: false, response: { status } });
      if (checked.valid) {
        expect(checked.response.bid).toBeUndefined();
        expect(checked.response.ask).toBeUndefined();
      }
    }
    expect(validateMarketDataResponse({
      schemaVersion: 1,
      requestId: "req-error",
      status: "STALE",
      serverTimeUtc: "2026-11-10T09:59:59.000Z",
      operation: "quote",
      symbol: "EURUSD",
      dataSourceStatus: "DISCONNECTED",
      dataTimestampUtc: null,
      dataFreshnessMs: null,
      dataQualityStatus: "VALID",
    }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED", reason: "INVALID_ERROR_RESPONSE" });
  });

  it("rejects malformed and stale candles", () => {
    const base = {
      schemaVersion: 1, requestId: "req-candle", status: "OK", serverTimeUtc: "2026-11-10T10:00:00.000Z",
      operation: "candles", symbol: "EURUSD", dataSourceStatus: "CONNECTED",
      dataTimestampUtc: "2026-11-10T09:59:00.000Z", dataFreshnessMs: 60_000,
      dataQualityStatus: "VALID", timeframe: "M1",
      candles: [{ timestampUtc: "2026-11-10T09:59:00.000Z", open: 1, high: 1.1, low: 0.9, close: 1.05, volume: 10 }],
    };
    expect(validateMarketDataResponse(base, freshness, now).valid).toBe(true);
    expect(validateMarketDataResponse({ ...base, candles: [{ ...base.candles[0], low: 1.2 }] }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse({ ...base, candles: [{ ...base.candles[0], timestampUtc: "2026-11-10T09:50:00.000Z" }] }, freshness, now)).toMatchObject({ valid: false, status: "STALE" });
    expect(validateMarketDataResponse({ ...base, candles: [{ ...base.candles[0], volume: -1 }] }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse({ ...base, candles: [{ ...base.candles[0], timestampUtc: "2026-11-10T10:00:01.000Z" }] }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
    expect(validateMarketDataResponse({ ...base, candles: [base.candles[0], { ...base.candles[0], timestampUtc: "2026-11-10T09:58:00.000Z" }] }, freshness, now)).toMatchObject({ valid: false, status: "REJECTED" });
  });

  it("fails closed on unknown or missing provider statuses", () => {
    for (const status of ["BOGUS", "ok", "OK ", "UNKNOWN", ""]) {
      expect(validateMarketDataResponse(quote({ status }), freshness, now)).toMatchObject({
        valid: false,
        usable: false,
        status: "REJECTED",
        reason: "INVALID_PROVIDER_STATUS",
      });
    }
    const missing = quote();
    delete (missing as { status?: string }).status;
    expect(validateMarketDataResponse(missing, freshness, now)).toMatchObject({
      valid: false,
      usable: false,
      status: "REJECTED",
      reason: "INVALID_PROVIDER_STATUS",
    });
  });

  it("rejects malformed timestamps, non-finite numbers, and invalid error codes", () => {
    for (const serverTimeUtc of [
      "2026-02-30T09:59:59.000Z",
      "2026-11-10 09:59:59.000Z",
      "not-a-timestamp",
      "2026-11-10T24:00:00.000Z",
    ]) {
      expect(validateMarketDataResponse(quote({ serverTimeUtc }), freshness, now))
        .toMatchObject({ valid: false, status: "REJECTED" });
    }
    for (const dataTimestampUtc of ["2026-13-01T00:00:00.000Z", "2026-11-10T09:59:58.000+00:00"]) {
      expect(validateMarketDataResponse(quote({ dataTimestampUtc }), freshness, now))
        .toMatchObject({ valid: false, status: "REJECTED" });
    }
    for (const overrides of [
      { bid: Number.NaN },
      { ask: Number.POSITIVE_INFINITY },
      { dataFreshnessMs: Number.NaN },
      { dataFreshnessMs: Number.POSITIVE_INFINITY },
    ]) {
      expect(validateMarketDataResponse(quote(overrides), freshness, now))
        .toMatchObject({ valid: false, status: "REJECTED" });
    }
    for (const errorCode of [undefined, "", 42, "X".repeat(81), "BAD\u0000CODE"]) {
      const value: Record<string, unknown> = {
        schemaVersion: 1, requestId: "req-error", status: "UNAVAILABLE",
        serverTimeUtc: "2026-11-10T09:59:59.000Z", operation: "quote", symbol: "EURUSD",
        dataSourceStatus: "UNKNOWN", dataTimestampUtc: null, dataFreshnessMs: null,
        dataQualityStatus: "UNKNOWN",
      };
      if (errorCode !== undefined) value.errorCode = errorCode;
      expect(validateMarketDataResponse(value, freshness, now)).toMatchObject({
        valid: false,
        status: "REJECTED",
        reason: "INVALID_ERROR_RESPONSE",
      });
    }
  });

  it("rejects malformed quote and candle payloads without exposing data", () => {
    for (const overrides of [
      { bid: 0 },
      { bid: 1.09 },
      { spread: -0.0001 },
      { spread: 0.0002 },
      { dataSourceStatus: "UNKNOWN" },
      { dataQualityStatus: "INVALID" },
      { dataFreshnessMs: 10_000 },
    ]) {
      expect(validateMarketDataResponse(quote(overrides), freshness, now))
        .toMatchObject({ valid: false, status: "REJECTED" });
    }

    const candle = (
      overrides: Record<string, unknown> = {},
      responseOverrides: Record<string, unknown> = {},
    ) => ({
      schemaVersion: 1, requestId: "req-candle", status: "OK", serverTimeUtc: "2026-11-10T10:00:00.000Z",
      operation: "candles", symbol: "EURUSD", dataSourceStatus: "CONNECTED",
      dataTimestampUtc: "2026-11-10T09:59:00.000Z", dataFreshnessMs: 60_000,
      dataQualityStatus: "VALID", timeframe: "M1",
      candles: [{ timestampUtc: "2026-11-10T09:59:00.000Z", open: 1, high: 1.1, low: 0.9, close: 1.05, volume: 10, ...overrides }],
      ...responseOverrides,
    });
    for (const value of [
      candle({ volume: undefined }),
      candle({ open: Number.NaN }),
      candle({ close: 2 }),
      candle({ timestampUtc: "not-a-time" }),
      candle({}, { timeframe: "M2" }),
      candle({}, { candles: [] }),
      candle({}, { dataTimestampUtc: "2026-11-10T09:58:00.000Z" }),
    ]) {
      expect(validateMarketDataResponse(value, freshness, now))
        .toMatchObject({ valid: false, usable: false });
    }
  });

  it("fails closed when the injected clock is invalid", () => {
    expect(validateMarketDataResponse(quote(), freshness, Number.NaN)).toMatchObject({
      valid: false,
      usable: false,
      status: "UNAVAILABLE",
      reason: "CLOCK_UNAVAILABLE",
    });
    expect(validateMarketDataResponse({
      schemaVersion: 1, requestId: "req-health", status: "OK",
      serverTimeUtc: "2026-11-10T09:59:59.000Z", operation: "health",
      dataSourceStatus: "CONNECTED", dataTimestampUtc: null,
      dataFreshnessMs: null, dataQualityStatus: "VALID",
    }, freshness, Number.POSITIVE_INFINITY)).toMatchObject({
      valid: false,
      status: "UNAVAILABLE",
      reason: "CLOCK_UNAVAILABLE",
    });
  });
});
