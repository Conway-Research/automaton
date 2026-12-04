import { randomUUID } from "node:crypto";
import {
  normalizeFreshnessPolicy,
  parseMarketDataRequest,
  validateMarketDataResponse,
  type CandleTimeframe,
  type MarketDataOperation,
  type MarketDataRequest,
  type MarketDataResponse,
  type MarketDataStatus,
  type MarketDataFreshnessPolicy,
  type ApprovedMarketSymbol,
} from "./contract.js";

export interface ReadOnlyMarketDataProvider {
  health(signal: AbortSignal): Promise<unknown>;
  readQuote(symbol: ApprovedMarketSymbol, signal: AbortSignal): Promise<unknown>;
  readSymbolMetadata(symbol: ApprovedMarketSymbol, signal: AbortSignal): Promise<unknown>;
  readCandles(symbol: ApprovedMarketSymbol, timeframe: CandleTimeframe, count: number, signal: AbortSignal): Promise<unknown>;
}

export interface MarketDataAuthenticator {
  verify(credential: string | null, signal: AbortSignal): Promise<boolean>;
}

export type MarketDataAuditEventType =
  | "REQUEST_RECEIVED" | "REQUEST_ACCEPTED" | "REQUEST_REJECTED"
  | "AUTHENTICATION_FAILURE" | "STALE_DATA" | "PROVIDER_UNAVAILABLE"
  | "RESPONSE_DELIVERED" | "VALIDATION_FAILURE";

export interface MarketDataAuditEvent {
  eventType: MarketDataAuditEventType;
  correlationId: string;
  operation?: MarketDataOperation;
  symbol?: string;
  status?: MarketDataStatus;
  reasonCode?: string;
  occurredAtUtc: string;
}

export interface MarketDataAuditSink {
  record(event: MarketDataAuditEvent): Promise<void>;
}

export interface MarketDataServiceOptions {
  freshness: MarketDataFreshnessPolicy;
  requestTimeoutMs?: number;
  maxRequestsPerMinute?: number;
  now?: () => number;
  createCorrelationId?: () => string;
}

/** Provider-facing service boundary. It exposes only explicit read operations. */
export class ReadOnlyMarketDataService {
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly newCorrelationId: () => string;
  private readonly requestTimes: number[] = [];
  private readonly freshness: Readonly<MarketDataFreshnessPolicy>;

  constructor(
    private readonly provider: ReadOnlyMarketDataProvider,
    private readonly authenticator: MarketDataAuthenticator,
    private readonly audit: MarketDataAuditSink,
    private readonly options: MarketDataServiceOptions,
  ) {
    const freshness = normalizeFreshnessPolicy(options.freshness);
    if (!freshness) throw new Error("INVALID_FRESHNESS_POLICY");
    this.freshness = freshness;
    const timeoutMs = options.requestTimeoutMs ?? 5_000;
    // 30 seconds is the reviewed upper bound already enforced by withTimeout.
    // Reject bad values at construction so no request runs with an unsafe timer.
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new Error("INVALID_SERVICE_TIMEOUT");
    }
    this.timeoutMs = timeoutMs;
    this.now = options.now ?? Date.now;
    if (typeof this.now !== "function") throw new Error("INVALID_CLOCK");
    this.newCorrelationId = options.createCorrelationId ?? randomUUID;
    if (typeof this.newCorrelationId !== "function") throw new Error("INVALID_CORRELATION_ID");
  }

  async handle(input: unknown, credential: string | null): Promise<MarketDataResponse> {
    const safeOperation = isOperationRecord(input) ? input.operation : undefined;
    const safeSymbol = isSymbolRecord(input) ? input.symbol : undefined;
    const correlationId = this.readCorrelationId();
    const receivedMs = this.readClock();

    if (correlationId === null || receivedMs === null) {
      return failureResponse(
        correlationId ?? "unavailable",
        safeOperation,
        safeSymbol,
        "UNAVAILABLE",
        correlationId === null ? "CORRELATION_ID_UNAVAILABLE" : "CLOCK_UNAVAILABLE",
        receivedMs === null ? EPOCH_ISO : new Date(receivedMs).toISOString(),
      );
    }

    const received = new Date(receivedMs).toISOString();
    let request: MarketDataRequest | null = null;
    let responseTime = received;
    let responseMs = receivedMs;

    try {
      await this.record({ eventType: "REQUEST_RECEIVED", correlationId, operation: safeOperation, symbol: safeSymbol, occurredAtUtc: received });
      request = parseMarketDataRequest(input);
      if (!request) {
        await this.record({ eventType: "REQUEST_REJECTED", correlationId, operation: safeOperation, symbol: safeSymbol, status: "REJECTED", reasonCode: "INVALID_REQUEST", occurredAtUtc: received });
        return failureResponse(correlationId, safeOperation, safeSymbol, "REJECTED", "INVALID_REQUEST", received);
      }

      const requestSymbol = "symbol" in request ? request.symbol : undefined;
      if (!this.consumeRateLimit(receivedMs)) {
        await this.record({ eventType: "REQUEST_REJECTED", correlationId, operation: request.operation, symbol: requestSymbol, status: "REJECTED", reasonCode: "RATE_LIMITED", occurredAtUtc: received });
        return failureResponse(request.requestId, request.operation, requestSymbol, "REJECTED", "RATE_LIMITED", received);
      }

      let authenticated = false;
      try {
        // Every operation, including health, is authenticated. Fail closed on a
        // null credential before the authenticator runs so a permissive
        // authenticator can never authorize an unauthenticated request.
        if (credential === null) {
          authenticated = false;
        } else if (typeof credential !== "string" || credential.length > 4_096 || credential.trim().length === 0) {
          authenticated = false;
        } else {
          authenticated = await this.withTimeout((signal) => this.authenticator.verify(credential, signal));
        }
      } catch (error) {
        if (error instanceof ProviderTimeoutError) {
          await this.record({ eventType: "PROVIDER_UNAVAILABLE", correlationId, operation: request.operation, symbol: requestSymbol, status: "UNAVAILABLE", reasonCode: "AUTHENTICATOR_TIMEOUT", occurredAtUtc: received });
          return failureResponse(request.requestId, request.operation, requestSymbol, "UNAVAILABLE", "AUTHENTICATOR_TIMEOUT", received);
        }
        authenticated = false;
      }
      if (!authenticated) {
        await this.record({ eventType: "AUTHENTICATION_FAILURE", correlationId, operation: request.operation, symbol: requestSymbol, status: "REJECTED", reasonCode: "AUTHENTICATION_FAILED", occurredAtUtc: received });
        return failureResponse(request.requestId, request.operation, requestSymbol, "REJECTED", "AUTHENTICATION_FAILED", received);
      }
      await this.record({ eventType: "REQUEST_ACCEPTED", correlationId, operation: request.operation, symbol: requestSymbol, occurredAtUtc: received });

      const rawResponse = await this.withTimeout((signal) => this.fetchOperation(request!, signal));
      const sanitizedSource = toPlainJson(rawResponse);
      if (!sanitizedSource) {
        await this.record({ eventType: "VALIDATION_FAILURE", correlationId, operation: request.operation, symbol: requestSymbol, status: "REJECTED", reasonCode: "NON_SERIALIZABLE_PROVIDER_DATA", occurredAtUtc: received });
        return failureResponse(request.requestId, request.operation, requestSymbol, "REJECTED", "INVALID_PROVIDER_RESPONSE", received);
      }

      // One clock value for the response and all audit events derived from it.
      responseMs = this.readClock() ?? receivedMs;
      responseTime = new Date(responseMs).toISOString();
      const response = buildResponse(request, sanitizedSource, responseMs);
      if (!response) {
        await this.record({ eventType: "VALIDATION_FAILURE", correlationId, operation: request.operation, symbol: requestSymbol, status: "REJECTED", reasonCode: "INVALID_PROVIDER_STATUS", occurredAtUtc: responseTime });
        return failureResponse(request.requestId, request.operation, requestSymbol, "REJECTED", "INVALID_PROVIDER_STATUS", responseTime);
      }
      const checked = validateMarketDataResponse(response, this.freshness, responseMs, request);
      if (!checked.valid) {
        const eventType = checked.status === "STALE" ? "STALE_DATA" : "VALIDATION_FAILURE";
        await this.record({ eventType, correlationId, operation: request.operation, symbol: requestSymbol, status: checked.status, reasonCode: checked.reason, occurredAtUtc: responseTime });
        return failureResponse(request.requestId, request.operation, requestSymbol, checked.status, checked.reason, responseTime);
      }
      if (!checked.usable) {
        // A structurally valid non-OK response is an error report, not usable data.
        const eventType = checked.response.status === "STALE" ? "STALE_DATA" : "VALIDATION_FAILURE";
        await this.record({ eventType, correlationId, operation: request.operation, symbol: requestSymbol, status: checked.response.status, reasonCode: checked.response.errorCode ?? "NON_OK_RESPONSE", occurredAtUtc: responseTime });
        return checked.response;
      }
      await this.record({ eventType: "RESPONSE_DELIVERED", correlationId, operation: request.operation, symbol: requestSymbol, status: checked.response.status, occurredAtUtc: responseTime });
      return checked.response;
    } catch (error) {
      if (error instanceof AuditUnavailableError) {
        return failureResponse(request?.requestId ?? correlationId, request?.operation ?? safeOperation, request && "symbol" in request ? request.symbol : safeSymbol, "UNAVAILABLE", "AUDIT_UNAVAILABLE", responseTime);
      }
      const op = request?.operation ?? safeOperation;
      const symbol = request && "symbol" in request ? request.symbol : safeSymbol;
      const reasonCode = error instanceof ProviderTimeoutError ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE";
      try {
        await this.record({ eventType: "PROVIDER_UNAVAILABLE", correlationId, operation: op, symbol, status: "UNAVAILABLE", reasonCode, occurredAtUtc: responseTime });
      } catch {
        return failureResponse(request?.requestId ?? correlationId, op, symbol, "UNAVAILABLE", "AUDIT_UNAVAILABLE", responseTime);
      }
      return failureResponse(request?.requestId ?? correlationId, op, symbol, "UNAVAILABLE", reasonCode, responseTime);
    }
  }

  private async fetchOperation(request: MarketDataRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.operation) {
      case "health": return this.provider.health(signal);
      case "quote": return this.provider.readQuote(request.symbol, signal);
      case "symbol_metadata": return this.provider.readSymbolMetadata(request.symbol, signal);
      case "candles": return this.provider.readCandles(request.symbol, request.timeframe, request.count, signal);
    }
  }

  private async withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    // Defense in depth: the constructor already rejected invalid timeouts.
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30_000) throw new Error("INVALID_SERVICE_TIMEOUT");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(controller.signal),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new ProviderTimeoutError());
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async record(event: MarketDataAuditEvent): Promise<void> {
    // Event schemas contain no credentials, provider payloads, account data, or free-form exception text.
    try {
      await this.audit.record(event);
    } catch {
      // Never continue as if an audit record succeeded.
      throw new AuditUnavailableError();
    }
  }

  private readClock(): number | null {
    try {
      const value = this.now();
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      // A finite value outside the ECMAScript Date range still throws in
      // toISOString(). Treat it as an unavailable clock, not a crash.
      if (Math.abs(value) > 8_640_000_000_000_000) return null;
      return value;
    } catch {
      return null;
    }
  }

  private readCorrelationId(): string | null {
    try {
      const value = this.newCorrelationId();
      // Use the same conservative identifier shape as request IDs so a
      // correlation ID cannot inject separators or control characters.
      return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
        ? value
        : null;
    } catch {
      return null;
    }
  }

  private consumeRateLimit(now: number): boolean {
    const limit = this.options.maxRequestsPerMinute ?? 120;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) return false;
    while (this.requestTimes.length > 0 && this.requestTimes[0] <= now - 60_000) this.requestTimes.shift();
    if (this.requestTimes.length >= limit) return false;
    this.requestTimes.push(now);
    return true;
  }
}

class ProviderTimeoutError extends Error {}
class AuditUnavailableError extends Error {}

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

function buildResponse(request: MarketDataRequest, data: Record<string, unknown>, nowMs: number): MarketDataResponse | null {
  // Explicit whitelist. An unknown or missing provider status is not "OK";
  // it fails closed with a stable error code.
  const providerStatus = readProviderStatus(data.status);
  if (providerStatus === null) return null;
  const base: MarketDataResponse = {
    schemaVersion: 1,
    requestId: request.requestId,
    status: providerStatus,
    serverTimeUtc: new Date(nowMs).toISOString(),
    operation: request.operation,
    dataSourceStatus: data.dataSourceStatus as MarketDataResponse["dataSourceStatus"],
    dataTimestampUtc: data.dataTimestampUtc == null ? null : data.dataTimestampUtc as string,
    dataFreshnessMs: data.dataFreshnessMs == null ? null : data.dataFreshnessMs as number,
    dataQualityStatus: data.dataQualityStatus as MarketDataResponse["dataQualityStatus"],
  };
  if ("symbol" in request) base.symbol = request.symbol;
  if (typeof data.errorCode === "string" && data.errorCode.trim().length > 0) base.errorCode = data.errorCode;
  if (providerStatus === "OK") {
    switch (request.operation) {
      case "health": break;
      case "quote": base.bid = data.bid as number; base.ask = data.ask as number; base.spread = data.spread as number; break;
      case "symbol_metadata": base.metadata = data.metadata as MarketDataResponse["metadata"]; break;
      case "candles": base.timeframe = request.timeframe; base.candles = data.candles as MarketDataResponse["candles"]; break;
    }
  }
  return base;
}

function readProviderStatus(value: unknown): MarketDataStatus | null {
  switch (value) {
    case "OK": return "OK";
    case "REJECTED": return "REJECTED";
    case "STALE": return "STALE";
    case "UNAVAILABLE": return "UNAVAILABLE";
    default: return null;
  }
}

function failureResponse(
  requestId: string,
  operation: MarketDataOperation | undefined,
  symbol: string | undefined,
  status: Exclude<MarketDataStatus, "OK">,
  errorCode: string,
  serverTimeUtc: string,
): MarketDataResponse {
  return {
    schemaVersion: 1,
    requestId,
    status,
    serverTimeUtc,
    operation: operation ?? "health",
    ...(symbol ? { symbol } : {}),
    dataSourceStatus: "UNKNOWN",
    dataTimestampUtc: null,
    dataFreshnessMs: null,
    dataQualityStatus: "UNKNOWN",
    errorCode,
  };
}

function toPlainJson(value: unknown): Record<string, unknown> | null {
  try {
    const visit = (item: unknown, depth: number): boolean => {
      if (depth > 12) return false;
      if (item === null || typeof item === "string" || typeof item === "boolean") return true;
      if (typeof item === "number") return Number.isFinite(item);
      if (Array.isArray(item)) return item.length <= 1000 && item.every((child) => visit(child, depth + 1));
      if (typeof item !== "object") return false;
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) return false;
      return Object.keys(item).every((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        return !!descriptor && "value" in descriptor && key.length <= 128 && visit(descriptor.value, depth + 1);
      });
    };
    if (!visit(value, 0) || value === null || Array.isArray(value) || typeof value !== "object") return null;
    const serialized = JSON.stringify(value);
    if (!serialized || Buffer.byteLength(serialized, "utf8") > 1_000_000) return null;
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isOperationRecord(value: unknown): value is { operation: MarketDataOperation } {
  if (!value || typeof value !== "object") return false;
  const descriptor = Object.getOwnPropertyDescriptor(value, "operation");
  if (!descriptor || !("value" in descriptor)) return false;
  const op = descriptor.value;
  return op === "quote" || op === "symbol_metadata" || op === "candles" || op === "health";
}
function isSymbolRecord(value: unknown): value is { symbol: string } {
  if (!value || typeof value !== "object") return false;
  const descriptor = Object.getOwnPropertyDescriptor(value, "symbol");
  if (!descriptor || !("value" in descriptor)) return false;
  const symbol = descriptor.value;
  return typeof symbol === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(symbol);
}
