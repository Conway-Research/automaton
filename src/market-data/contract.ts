/**
 * Strictly three permitted instruments: XAUUSD, XAGUSD, and EURUSD.
 * Exact broker spellings only. No prefix, suffix, or fuzzy match is accepted.
 *
 * NASDAQ100 (USTEC/NAS100), BTCUSD, and every other symbol remain disabled.
 */
export const MARKET_INSTRUMENTS = deepFreeze({
  GOLD: { instrumentId: "GOLD", brokerSymbols: ["XAUUSD"], defaultBrokerSymbol: "XAUUSD" },
  SILVER: { instrumentId: "SILVER", brokerSymbols: ["XAGUSD"], defaultBrokerSymbol: "XAGUSD" },
  EURUSD: { instrumentId: "EURUSD", brokerSymbols: ["EURUSD"], defaultBrokerSymbol: "EURUSD" },
} as const);

export const APPROVED_MARKET_SYMBOLS = Object.freeze([
  "XAUUSD",
  "XAGUSD",
  "EURUSD",
] as const);
export type ApprovedMarketSymbol = (typeof APPROVED_MARKET_SYMBOLS)[number];
export type ApprovedInstrumentId = (typeof MARKET_INSTRUMENTS)[keyof typeof MARKET_INSTRUMENTS]["instrumentId"];
export type MarketDataStatus = "OK" | "REJECTED" | "STALE" | "UNAVAILABLE";
export type CandleTimeframe = "M1" | "M5" | "M15" | "H1" | "H4" | "D1";
export type MarketDataOperation = "quote" | "symbol_metadata" | "candles" | "health";

export type MarketDataRequest =
  | { schemaVersion: 1; requestId: string; operation: "health" }
  | { schemaVersion: 1; requestId: string; operation: "quote" | "symbol_metadata"; symbol: ApprovedMarketSymbol }
  | { schemaVersion: 1; requestId: string; operation: "candles"; symbol: ApprovedMarketSymbol; timeframe: CandleTimeframe; count: number };

export interface MarketCandle {
  timestampUtc: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketDataResponse {
  schemaVersion: 1;
  requestId: string;
  status: MarketDataStatus;
  serverTimeUtc: string;
  operation: MarketDataOperation;
  symbol?: string;
  dataSourceStatus: "CONNECTED" | "DISCONNECTED" | "UNKNOWN";
  dataTimestampUtc: string | null;
  dataFreshnessMs: number | null;
  bid?: number;
  ask?: number;
  spread?: number;
  metadata?: { digits: number; point: number };
  timeframe?: CandleTimeframe;
  candles?: MarketCandle[];
  dataQualityStatus: "VALID" | "INVALID" | "UNKNOWN";
  errorCode?: string;
};

export interface MarketDataFreshnessPolicy {
  quoteMaxAgeMs: number;
  candleMaxAgeMs: number;
}

/**
 * Reviewed upper bounds for the research-only market-data workflow.
 *
 * - Quotes: 30 seconds. A research candidate should not be derived from a quote
 *   snapshot older than half a minute, even though no execution is performed.
 * - Candles: 15 minutes. This accommodates completed M15 research candles and
 *   the scanner's reviewed 10-minute candle-age limit with margin, while still
 *   rejecting arbitrarily stale series.
 *
 * These are boundaries on the configured policy, not broker execution rules.
 * They prevent an untrusted caller from widening freshness to effectively
 * "never stale".
 */
export const MAX_QUOTE_MAX_AGE_MS = 30_000;
export const MAX_CANDLE_MAX_AGE_MS = 900_000;
export const MARKET_DATA_FRESHNESS_LIMITS = Object.freeze({
  quoteMaxAgeMs: MAX_QUOTE_MAX_AGE_MS,
  candleMaxAgeMs: MAX_CANDLE_MAX_AGE_MS,
} as const);

/** Copy and freeze a bounded policy; return null for any malformed or unsafe value. */
export function normalizeFreshnessPolicy(
  value: unknown,
): Readonly<MarketDataFreshnessPolicy> | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["quoteMaxAgeMs", "candleMaxAgeMs"])) return null;
  const quoteMaxAgeMs = value.quoteMaxAgeMs;
  const candleMaxAgeMs = value.candleMaxAgeMs;
  if (!isBoundedAge(quoteMaxAgeMs, MAX_QUOTE_MAX_AGE_MS)
      || !isBoundedAge(candleMaxAgeMs, MAX_CANDLE_MAX_AGE_MS)) {
    return null;
  }
  return Object.freeze({ quoteMaxAgeMs, candleMaxAgeMs });
}

export interface ReadOnlyMarketDataClient {
  read(request: MarketDataRequest): Promise<unknown>;
}

export function parseMarketDataRequest(value: unknown): MarketDataRequest | null {
  if (!isBoundedJsonValue(value, MAX_REQUEST_BYTES)
      || !isRecord(value) || value.schemaVersion !== 1 || !isValidRequestId(value.requestId)) return null;
  if (value.operation === "health" && hasOnlyKeys(value, ["schemaVersion", "requestId", "operation"])) {
    return { schemaVersion: 1, requestId: value.requestId, operation: "health" };
  }
  if (!isApprovedSymbol(value.symbol)) return null;
  if ((value.operation === "quote" || value.operation === "symbol_metadata")
      && hasOnlyKeys(value, ["schemaVersion", "requestId", "operation", "symbol"])) {
    return { schemaVersion: 1, requestId: value.requestId, operation: value.operation, symbol: value.symbol };
  }
  if (value.operation === "candles"
      && hasOnlyKeys(value, ["schemaVersion", "requestId", "operation", "symbol", "timeframe", "count"])
      && isTimeframe(value.timeframe)
      && isIntegerInRange(value.count, 1, 1000)) {
    return { schemaVersion: 1, requestId: value.requestId, operation: "candles", symbol: value.symbol, timeframe: value.timeframe, count: value.count };
  }
  return null;
}

export type MarketDataValidationResult =
  | { valid: true; usable: true; response: MarketDataResponse }
  | { valid: true; usable: false; response: MarketDataResponse }
  | { valid: false; usable: false; status: Exclude<MarketDataStatus, "OK">; reason: string };

export function validateMarketDataResponse(
  value: unknown,
  freshness: unknown,
  nowMs = Date.now(),
  expectedRequest?: MarketDataRequest,
): MarketDataValidationResult {
  const policy = normalizeFreshnessPolicy(freshness);
  if (!policy) return invalid("UNAVAILABLE", "FRESHNESS_POLICY_INVALID");
  if (!isBoundedJsonValue(value, MAX_RESPONSE_BYTES) || !isRecord(value)) {
    return invalid("REJECTED", "MALFORMED_RESPONSE");
  }
  // Unknown or missing provider statuses are malformed data, not error
  // responses. They must never be converted into usable market data.
  if (!isMarketDataStatus(value.status)) {
    return invalid("REJECTED", "INVALID_PROVIDER_STATUS");
  }
  if (value.schemaVersion !== 1 || !isValidRequestId(value.requestId)
      || !isIsoTimestamp(value.serverTimeUtc)
      || !isMarketDataOperation(value.operation)
      || !isSourceStatus(value.dataSourceStatus)
      || !isQualityStatus(value.dataQualityStatus)
      || !(value.dataTimestampUtc === null || isIsoTimestamp(value.dataTimestampUtc))
      || !(value.dataFreshnessMs === null || (isFiniteNumber(value.dataFreshnessMs) && value.dataFreshnessMs >= 0))) {
    return invalid("REJECTED", "MALFORMED_RESPONSE");
  }
  if (!isFiniteNumber(nowMs)) return invalid("UNAVAILABLE", "CLOCK_UNAVAILABLE");
  if (expectedRequest && (value.requestId !== expectedRequest.requestId
      || value.operation !== expectedRequest.operation
      || (expectedRequest.operation !== "health" && value.symbol !== expectedRequest.symbol)
      || (expectedRequest.operation === "candles"
        && (value.timeframe !== expectedRequest.timeframe
          || !Array.isArray(value.candles)
          || value.candles.length !== expectedRequest.count)))) {
    return invalid("REJECTED", "RESPONSE_REQUEST_MISMATCH");
  }
  const serverTime = Date.parse(value.serverTimeUtc);
  if (serverTime > nowMs) return invalid("REJECTED", "FUTURE_SERVER_TIMESTAMP");
  // Only the three reviewed non-OK statuses may form an error response. Any
  // other status was already rejected as INVALID_PROVIDER_STATUS above.
  if (value.status === "REJECTED" || value.status === "STALE" || value.status === "UNAVAILABLE") {
    if (!isErrorCode(value.errorCode) || value.dataTimestampUtc !== null
        || value.dataFreshnessMs !== null || value.dataQualityStatus === "VALID") {
      return invalid("REJECTED", "INVALID_ERROR_RESPONSE");
    }
    // Structurally valid error response: never usable as market data.
    return { valid: true, usable: false, response: sanitizeResponse(value) };
  }
  if (value.operation === "health") {
    if (value.dataTimestampUtc !== null || value.dataFreshnessMs !== null) {
      return invalid("REJECTED", "INVALID_HEALTH_RESPONSE");
    }
    return { valid: true, usable: true, response: sanitizeResponse(value) };
  }
  if (!isApprovedSymbol(value.symbol) || value.dataQualityStatus !== "VALID"
      || !isIsoTimestamp(value.dataTimestampUtc)
      || !isFiniteNumber(value.dataFreshnessMs)) {
    return invalid("REJECTED", "INVALID_SYMBOL_OR_DATA_STATUS");
  }

  const dataTime = Date.parse(value.dataTimestampUtc);
  const maxAge = value.operation === "candles" ? policy.candleMaxAgeMs : policy.quoteMaxAgeMs;
  if (dataTime > nowMs) return invalid("REJECTED", "FUTURE_TIMESTAMP");
  if (nowMs - dataTime > maxAge) return invalid("STALE", "STALE_MARKET_DATA");
  const reportedFreshness = value.dataFreshnessMs as number;
  const serverAge = serverTime - dataTime;
  if (serverAge < 0 || Math.abs(reportedFreshness - serverAge) > 1_000) {
    return invalid("REJECTED", "FRESHNESS_MISMATCH");
  }

  if (value.operation === "quote") {
    if (value.dataSourceStatus !== "CONNECTED"
        || value.dataFreshnessMs < 0
        || value.dataFreshnessMs > maxAge
        || ![value.bid, value.ask, value.spread].every(isFiniteNumber)
        || (value.bid as number) <= 0 || (value.ask as number) <= 0
        || (value.ask as number) < (value.bid as number)
        || (value.spread as number) < 0
        || Math.abs((value.ask as number) - (value.bid as number) - (value.spread as number)) > 1e-9) {
      return invalid("REJECTED", "INVALID_QUOTE");
    }
  }
  if (value.operation === "symbol_metadata") {
    const metadata = value.metadata;
    if (value.dataSourceStatus !== "CONNECTED"
        || value.dataFreshnessMs < 0
        || value.dataFreshnessMs > maxAge
        || !isRecord(metadata) || !isIntegerInRange(metadata.digits, 0, 12)
        || !isFiniteNumber(metadata.point) || metadata.point <= 0) {
      return invalid("REJECTED", "INVALID_SYMBOL_METADATA");
    }
  }
  if (value.operation === "candles") {
    if (value.dataSourceStatus !== "CONNECTED"
        || value.dataFreshnessMs < 0
        || value.dataFreshnessMs > maxAge
        || !isTimeframe(value.timeframe) || !Array.isArray(value.candles) || value.candles.length === 0) {
      return invalid("REJECTED", "INVALID_CANDLE_SERIES");
    }
    let priorTime = -Infinity;
    for (const item of value.candles) {
      if (!isRecord(item) || !isIsoTimestamp(item.timestampUtc)
          || ![item.open, item.high, item.low, item.close].every((n) => isFiniteNumber(n) && n > 0)
          || !isFiniteNumber(item.volume) || item.volume < 0
          || (item.low as number) > Math.min(item.open as number, item.close as number)
          || (item.high as number) < Math.max(item.open as number, item.close as number)) {
        return invalid("REJECTED", "MALFORMED_CANDLE");
      }
      const timestamp = Date.parse(item.timestampUtc);
      if (timestamp > nowMs) return invalid("REJECTED", "FUTURE_CANDLE");
      if (timestamp <= priorTime) return invalid("REJECTED", "CANDLE_TIMES_NOT_INCREASING");
      priorTime = timestamp;
    }
    if (nowMs - priorTime > maxAge) return invalid("STALE", "STALE_CANDLES");
    if (Date.parse(value.dataTimestampUtc) !== priorTime) {
      return invalid("REJECTED", "CANDLE_TIMESTAMP_MISMATCH");
    }
  }
  return { valid: true, usable: true, response: sanitizeResponse(value) };
}

const MAX_REQUEST_BYTES = 4_096;
const MAX_RESPONSE_BYTES = 1_000_000;

function sanitizeResponse(value: Record<string, unknown>): MarketDataResponse {
  const response: MarketDataResponse = {
    schemaVersion: 1,
    requestId: value.requestId as string,
    status: value.status as MarketDataStatus,
    serverTimeUtc: value.serverTimeUtc as string,
    operation: value.operation as MarketDataOperation,
    dataSourceStatus: value.dataSourceStatus as MarketDataResponse["dataSourceStatus"],
    dataTimestampUtc: value.dataTimestampUtc as string | null,
    dataFreshnessMs: value.dataFreshnessMs as number | null,
    dataQualityStatus: value.dataQualityStatus as MarketDataResponse["dataQualityStatus"],
  };
  if (isApprovedSymbol(value.symbol)) response.symbol = value.symbol;
  if (isErrorCode(value.errorCode)) response.errorCode = value.errorCode;
  if (value.status === "OK") {
    if (value.operation === "quote") {
      response.bid = value.bid as number;
      response.ask = value.ask as number;
      response.spread = value.spread as number;
    } else if (value.operation === "symbol_metadata" && isRecord(value.metadata)) {
      response.metadata = { digits: value.metadata.digits as number, point: value.metadata.point as number };
    } else if (value.operation === "candles" && Array.isArray(value.candles)) {
      response.timeframe = value.timeframe as CandleTimeframe;
      response.candles = value.candles.map((candle) => ({
        timestampUtc: (candle as Record<string, unknown>).timestampUtc as string,
        open: (candle as Record<string, unknown>).open as number,
        high: (candle as Record<string, unknown>).high as number,
        low: (candle as Record<string, unknown>).low as number,
        close: (candle as Record<string, unknown>).close as number,
        volume: (candle as Record<string, unknown>).volume as number,
      }));
    }
  }
  return response;
}

export function isApprovedSymbol(value: unknown): value is ApprovedMarketSymbol {
  return typeof value === "string" && (APPROVED_MARKET_SYMBOLS as readonly string[]).includes(value);
}

/** Resolve an exact approved broker symbol to its single instrument identity. */
export function instrumentIdForSymbol(symbol: ApprovedMarketSymbol): ApprovedInstrumentId {
  for (const instrument of Object.values(MARKET_INSTRUMENTS)) {
    if ((instrument.brokerSymbols as readonly string[]).includes(symbol)) {
      return instrument.instrumentId;
    }
  }
  throw new Error("UNKNOWN_APPROVED_SYMBOL");
}

function invalid(status: Exclude<MarketDataStatus, "OK">, reason: string) {
  return { valid: false as const, usable: false as const, status, reason };
}
function isBoundedAge(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isErrorCode(value: unknown): value is string {
  // Stable, printable, size-bounded reason codes only. This prevents control
  // characters or unbounded provider text from entering a response.
  return typeof value === "string" && value.length >= 1 && value.length <= 80
    && value.trim().length > 0 && /^[\x20-\x7E]+$/.test(value);
}
function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}
function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function isBoundedJsonValue(value: unknown, maxBytes: number): boolean {
  try {
    const visit = (item: unknown, depth: number): boolean => {
      if (depth > 16) return false;
      if (item === null || typeof item === "string" || typeof item === "boolean") return true;
      if (typeof item === "number") return Number.isFinite(item);
      if (Array.isArray(item)) return item.length <= 1000 && item.every((entry) => visit(entry, depth + 1));
      if (typeof item !== "object") return false;
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) return false;
      return Object.entries(item as Record<string, unknown>).every(([key, entry]) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        return !!descriptor && "value" in descriptor && key.length <= 128 && visit(entry, depth + 1);
      });
    };
    if (!visit(value, 0)) return false;
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}
function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const millis = fraction ? Number(fraction.slice(0, 3).padEnd(3, "0")) : 0;
  const timestamp = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second), millis,
  );
  if (!Number.isFinite(timestamp)) return false;
  const parsed = new Date(timestamp);
  // Reject calendar rollovers such as 2026-02-30 that Date.parse normalizes.
  return parsed.getUTCFullYear() === Number(year)
    && parsed.getUTCMonth() === Number(month) - 1
    && parsed.getUTCDate() === Number(day)
    && parsed.getUTCHours() === Number(hour)
    && parsed.getUTCMinutes() === Number(minute)
    && parsed.getUTCSeconds() === Number(second);
}
function isTimeframe(value: unknown): value is CandleTimeframe {
  return value === "M1" || value === "M5" || value === "M15" || value === "H1" || value === "H4" || value === "D1";
}
function isMarketDataStatus(value: unknown): value is MarketDataStatus {
  return value === "OK" || value === "REJECTED" || value === "STALE" || value === "UNAVAILABLE";
}
function isMarketDataOperation(value: unknown): value is MarketDataOperation {
  return value === "quote" || value === "symbol_metadata" || value === "candles" || value === "health";
}
function isSourceStatus(value: unknown): value is MarketDataResponse["dataSourceStatus"] {
  return value === "CONNECTED" || value === "DISCONNECTED" || value === "UNKNOWN";
}
function isQualityStatus(value: unknown): value is MarketDataResponse["dataQualityStatus"] {
  return value === "VALID" || value === "INVALID" || value === "UNKNOWN";
}
