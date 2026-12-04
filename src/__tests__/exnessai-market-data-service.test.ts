import { describe, expect, it, vi } from "vitest";
import type { HarnessContext } from "../agent/harness-types.js";
import { ResearchHarness } from "../agent/harnesses/research-harness.js";
import { AuthenticatedReadOnlyMarketDataClient, MarketDataClientError } from "../market-data/transport.js";
import { ReadOnlyMarketDataService, type MarketDataAuditEvent, type ReadOnlyMarketDataProvider } from "../market-data/service.js";
import type { MarketDataRequest } from "../market-data/contract.js";
import type { TaskNode } from "../orchestration/task-graph.js";

const NOW = Date.parse("2026-11-11T08:00:00.000Z");
const freshness = { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000 };
const request: MarketDataRequest = { schemaVersion: 1, requestId: "req-1", operation: "quote", symbol: "EURUSD" };
const validQuote = () => ({
  status: "OK",
  dataSourceStatus: "CONNECTED", dataTimestampUtc: new Date(NOW - 1_000).toISOString(), dataFreshnessMs: 1_000,
  dataQualityStatus: "VALID", bid: 1.08, ask: 1.0801, spread: 0.0001,
});

function provider(overrides: Partial<ReadOnlyMarketDataProvider> = {}): ReadOnlyMarketDataProvider {
  return {
    health: vi.fn(async () => ({ status: "OK", dataSourceStatus: "CONNECTED", dataQualityStatus: "VALID" })),
    readQuote: vi.fn(async () => validQuote()),
    readSymbolMetadata: vi.fn(async () => ({ ...validQuote(), metadata: { digits: 5, point: 0.00001 } })),
    readCandles: vi.fn(async () => ({ ...validQuote(), candles: [] })),
    ...overrides,
  };
}

function service(options: {
  provider?: ReadOnlyMarketDataProvider;
  authenticated?: boolean;
  audit?: { record: (event: MarketDataAuditEvent) => Promise<void> };
  timeoutMs?: number;
  maxRequestsPerMinute?: number;
  freshnessPolicy?: unknown;
  now?: () => number;
  createCorrelationId?: () => string;
} = {}) {
  const events: MarketDataAuditEvent[] = [];
  const audit = options.audit ?? { record: async (event: MarketDataAuditEvent) => { events.push(event); } };
  const source = options.provider ?? provider();
  const instance = new ReadOnlyMarketDataService(
    source,
    { verify: async () => options.authenticated ?? true },
    audit,
    { freshness: ("freshnessPolicy" in options ? options.freshnessPolicy : freshness) as typeof freshness, requestTimeoutMs: options.timeoutMs ?? 500, maxRequestsPerMinute: options.maxRequestsPerMinute, now: options.now ?? (() => NOW), createCorrelationId: options.createCorrelationId ?? (() => "corr-safe-1") },
  );
  return { instance, source, events };
}

describe("read-only market data service boundary", () => {
  it("routes only explicit read operations and removes unexpected provider fields", async () => {
    const source = provider({ readQuote: vi.fn(async () => ({ ...validQuote(), accountNumber: "do-not-return", credential: "do-not-return" })) });
    const { instance, events } = service({ provider: source });
    const response = await instance.handle(request, "secret-test-credential");
    expect(response).toMatchObject({ status: "OK", operation: "quote", symbol: "EURUSD", bid: 1.08 });
    expect(response).not.toHaveProperty("accountNumber");
    expect(response).not.toHaveProperty("credential");
    expect(source.readQuote).toHaveBeenCalledWith("EURUSD", expect.any(AbortSignal));
    expect(events.map((event) => event.eventType)).toEqual(["REQUEST_RECEIVED", "REQUEST_ACCEPTED", "RESPONSE_DELIVERED"]);
    expect(JSON.stringify(events)).not.toContain("secret-test-credential");
  });

  it("rejects unsupported symbols and malformed or oversized requests before provider access", async () => {
    const { instance, source } = service();
    const rejected = await instance.handle({ ...request, symbol: "BTCUSD" }, "ok");
    expect(rejected).toMatchObject({ status: "REJECTED", errorCode: "INVALID_REQUEST" });
    const oversized = await instance.handle({ ...request, padding: "x".repeat(5_000) }, "ok");
    expect(oversized).toMatchObject({ status: "REJECTED", errorCode: "INVALID_REQUEST" });
    expect(source.readQuote).not.toHaveBeenCalled();
    const nasdaq = await service().instance.handle({ ...request, symbol: "USTEC" }, "ok");
    expect(nasdaq).toMatchObject({ status: "REJECTED", errorCode: "INVALID_REQUEST" });
  });

  it("fails authentication closed and records no credential material", async () => {
    const { instance, events, source } = service({ authenticated: false });
    const response = await instance.handle(request, "do-not-log-this-token");
    expect(response).toMatchObject({ status: "REJECTED", errorCode: "AUTHENTICATION_FAILED" });
    expect(source.readQuote).not.toHaveBeenCalled();
    expect(events.map((event) => event.eventType)).toContain("AUTHENTICATION_FAILURE");
    expect(JSON.stringify(events)).not.toContain("do-not-log-this-token");
  });

  it("returns stable stale, invalid, unavailable, timeout, and audit failure statuses", async () => {
    const staleProvider = provider({ readQuote: vi.fn(async () => ({ ...validQuote(), dataTimestampUtc: new Date(NOW - 20_000).toISOString(), dataFreshnessMs: 20_000 })) });
    const stale = await service({ provider: staleProvider }).instance.handle(request, "ok");
    expect(stale).toMatchObject({ status: "STALE", errorCode: "STALE_MARKET_DATA" });

    const invalidProvider = provider({ readQuote: vi.fn(async () => ({ ...validQuote(), ask: 1.07 })) });
    const invalid = await service({ provider: invalidProvider }).instance.handle(request, "ok");
    expect(invalid).toMatchObject({ status: "REJECTED", errorCode: "INVALID_QUOTE" });

    const downProvider = provider({ readQuote: vi.fn(async () => { throw new Error("secret-bearing provider error"); }) });
    const unavailable = await service({ provider: downProvider }).instance.handle(request, "ok");
    expect(unavailable).toMatchObject({ status: "UNAVAILABLE", errorCode: "PROVIDER_UNAVAILABLE" });
    expect(JSON.stringify(unavailable)).not.toContain("secret-bearing");

    const hangingProvider = provider({ readQuote: vi.fn(() => new Promise(() => {})) });
    const timedOut = await service({ provider: hangingProvider, timeoutMs: 5 }).instance.handle(request, "ok");
    expect(timedOut).toMatchObject({ status: "UNAVAILABLE", errorCode: "PROVIDER_TIMEOUT" });

    const auditFailure = await service({ audit: { record: async () => { throw new Error("audit down"); } } }).instance.handle(request, "ok");
    expect(auditFailure).toMatchObject({ status: "UNAVAILABLE", errorCode: "AUDIT_UNAVAILABLE" });
  });

  it("rejects class instances instead of serializing raw MT5-like objects", async () => {
    class ProviderRecord { constructor(public data: ReturnType<typeof validQuote>) {} }
    const source = provider({ readQuote: vi.fn(async () => new ProviderRecord(validQuote())) });
    const { instance } = service({ provider: source });
    expect(await instance.handle(request, "ok")).toMatchObject({ status: "REJECTED", errorCode: "INVALID_PROVIDER_RESPONSE" });
  });

  it("applies an explicit request rate limit", async () => {
    const { instance, events } = service({ maxRequestsPerMinute: 1 });
    expect((await instance.handle(request, "ok")).status).toBe("OK");
    expect(await instance.handle({ ...request, requestId: "req-2" }, "ok")).toMatchObject({ status: "REJECTED", errorCode: "RATE_LIMITED" });
    expect(events.some((event) => event.reasonCode === "RATE_LIMITED")).toBe(true);
  });

  it("records the actual delivered status instead of hard-coding OK", async () => {
    const staleProvider = provider({
      readQuote: vi.fn(async () => ({
        status: "STALE",
        errorCode: "PROVIDER_STALE",
        dataSourceStatus: "DISCONNECTED",
        dataTimestampUtc: null,
        dataFreshnessMs: null,
        dataQualityStatus: "UNKNOWN",
      })),
    });
    const { instance, events } = service({ provider: staleProvider });
    const response = await instance.handle(request, "ok");
    expect(response).toMatchObject({ status: "STALE", errorCode: "PROVIDER_STALE" });
    expect(response).not.toHaveProperty("bid");
    const last = events.at(-1);
    expect(last).toMatchObject({
      eventType: "STALE_DATA",
      status: "STALE",
      reasonCode: "PROVIDER_STALE",
    });
    expect(events.some((event) => event.status === "OK")).toBe(false);

    const ok = await service().instance.handle(request, "ok");
    expect(ok.status).toBe("OK");
  });

  it("rejects malformed or excessively wide freshness configuration at construction", () => {
    for (const invalid of [
      undefined,
      null,
      {},
      { quoteMaxAgeMs: -1, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: Number.POSITIVE_INFINITY },
      { quoteMaxAgeMs: 1_000_000, candleMaxAgeMs: 60_000 },
      { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000, extra: 1 },
    ]) {
      expect(() => service({ freshnessPolicy: invalid })).toThrow("INVALID_FRESHNESS_POLICY");
    }
  });

  it("fails closed when the provider status is unknown or missing", async () => {
    for (const status of ["BOGUS", "", "UNKNOWN"]) {
      const source = provider({ readQuote: vi.fn(async () => ({ ...validQuote(), status })) });
      const response = await service({ provider: source }).instance.handle(request, "ok");
      expect(response).toMatchObject({ status: "REJECTED", errorCode: "INVALID_PROVIDER_STATUS" });
      expect(response).not.toHaveProperty("bid");
      expect(response).not.toHaveProperty("ask");
    }
    const missing = provider({
      readQuote: vi.fn(async () => {
        const { status: _status, ...rest } = validQuote();
        return rest;
      }),
    });
    const response = await service({ provider: missing }).instance.handle(request, "ok");
    expect(response).toMatchObject({ status: "REJECTED", errorCode: "INVALID_PROVIDER_STATUS" });
  });

  it("validates timeout, clock, and correlation-id configuration", async () => {
    for (const timeoutMs of [0, -1, 1.5, 30_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => service({ timeoutMs })).toThrow("INVALID_SERVICE_TIMEOUT");
    }
    expect(() => service({ timeoutMs: 1 })).not.toThrow();
    expect(() => service({ timeoutMs: 30_000 })).not.toThrow();

    const badClock = await service({ now: () => Number.NaN }).instance.handle(request, "ok");
    expect(badClock).toMatchObject({ status: "UNAVAILABLE", errorCode: "CLOCK_UNAVAILABLE" });

    const badId = await service({ createCorrelationId: () => "" }).instance.handle(request, "ok");
    expect(badId).toMatchObject({ status: "UNAVAILABLE", errorCode: "CORRELATION_ID_UNAVAILABLE" });
  });

  it("fails closed for out-of-range and non-finite clocks without throwing", async () => {
    for (const clock of [1e20, -1e20, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { instance, source } = service({ now: () => clock });
      const response = await instance.handle(request, "ok");
      expect(response).toMatchObject({ status: "UNAVAILABLE", errorCode: "CLOCK_UNAVAILABLE" });
      expect(source.readQuote).not.toHaveBeenCalled();
    }

    // The maximum representable ECMAScript Date is finite and conversion is
    // safe, but the contract only accepts four-digit ISO years.
    const maxJsDate = 8_640_000_000_000_000;
    const maxJs = await service({ now: () => maxJsDate }).instance.handle(request, "ok");
    expect(maxJs).toMatchObject({ status: "REJECTED", errorCode: "MALFORMED_RESPONSE" });

    // The negative boundary is representable too, but its extended-year ISO
    // form is outside the contract's accepted calendar range.
    const negativeBoundary = -8_640_000_000_000_000;
    const negative = await service({ now: () => negativeBoundary }).instance.handle(request, "ok");
    expect(negative).toMatchObject({ status: "REJECTED", errorCode: "MALFORMED_RESPONSE" });

    // The largest timestamp the contract's ISO validator can represent.
    const maxContract = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
    const boundaryProvider = provider({
      readQuote: vi.fn(async () => ({
        ...validQuote(),
        dataTimestampUtc: new Date(maxContract - 1_000).toISOString(),
        dataFreshnessMs: 1_000,
      })),
    });
    const boundary = await service({ provider: boundaryProvider, now: () => maxContract }).instance.handle(request, "ok");
    expect(boundary).toMatchObject({ status: "OK", serverTimeUtc: "9999-12-31T23:59:59.999Z" });
  });

  it("rejects non-string credentials at the service boundary", async () => {
    const { instance, source } = service();
    for (const credential of [{}, 123, [], true]) {
      const response = await instance.handle(request, credential as unknown as string);
      expect(response).toMatchObject({ status: "REJECTED", errorCode: "AUTHENTICATION_FAILED" });
    }
    const blank = await instance.handle(request, "   ");
    expect(blank).toMatchObject({ status: "REJECTED", errorCode: "AUTHENTICATION_FAILED" });
    expect(source.readQuote).not.toHaveBeenCalled();
  });

  it("fails closed on a null credential even with a permissive authenticator", async () => {
    const verify = vi.fn(async () => true);
    const events: MarketDataAuditEvent[] = [];
    const source = provider();
    const instance = new ReadOnlyMarketDataService(
      source,
      { verify },
      { record: async (event) => { events.push(event); } },
      { freshness, now: () => NOW, createCorrelationId: () => "corr-null" },
    );

    const quote = await instance.handle(request, null);
    expect(quote).toMatchObject({ status: "REJECTED", errorCode: "AUTHENTICATION_FAILED" });

    // Health is authenticated too; there is no anonymous diagnostic path.
    const healthRequest = { schemaVersion: 1, requestId: "req-health", operation: "health" } as MarketDataRequest;
    const health = await instance.handle(healthRequest, null);
    expect(health).toMatchObject({ status: "REJECTED", errorCode: "AUTHENTICATION_FAILED" });

    expect(verify).not.toHaveBeenCalled();
    expect(source.readQuote).not.toHaveBeenCalled();
    expect(source.health).not.toHaveBeenCalled();
    expect(events.filter((event) => event.eventType === "AUTHENTICATION_FAILURE")).toHaveLength(2);
  });

  it("uses one clock value for the response and its delivered audit event", async () => {
    const { instance, events } = service();
    const response = await instance.handle(request, "ok");
    const delivered = events.find((event) => event.eventType === "RESPONSE_DELIVERED");
    expect(delivered?.occurredAtUtc).toBe(response.serverTimeUtc);
  });
});

describe("authenticated transport and research capability surface", () => {
  it("keeps credentials inside the client, validates requests, and reports outages without fallback", async () => {
    const exchange = vi.fn(async (serialized: string, authorization: string) => {
      expect(JSON.parse(serialized)).toEqual(request);
      expect(authorization).toBe("secret-test-token");
      return { ...validQuote(), schemaVersion: 1, requestId: "req-1", status: "OK", serverTimeUtc: new Date(NOW).toISOString(), operation: "quote", symbol: "EURUSD" };
    });
    const client = new AuthenticatedReadOnlyMarketDataClient({ exchange }, { getCredential: async () => "secret-test-token" }, 100);
    expect(await client.read(request)).toHaveProperty("requestId", "req-1");

    const noCredentialClient = new AuthenticatedReadOnlyMarketDataClient({ exchange }, { getCredential: async () => null }, 100);
    await expect(noCredentialClient.read(request)).rejects.toMatchObject({ errorCode: "AUTHENTICATION_UNAVAILABLE", status: "UNAVAILABLE" });

    const downClient = new AuthenticatedReadOnlyMarketDataClient({ exchange: async () => { throw new Error("secret error"); } }, { getCredential: async () => "token" }, 100);
    await expect(downClient.read(request)).rejects.toMatchObject({ errorCode: "MARKET_DATA_SERVICE_UNAVAILABLE", status: "UNAVAILABLE" });
    await expect(client.read({ ...request, symbol: "BTCUSD" } as unknown as MarketDataRequest)).rejects.toThrow("INVALID_MARKET_DATA_REQUEST");
  });

  it("rejects non-string credentials before any string operation", async () => {
    const exchange = vi.fn(async () => ({
      ...validQuote(), schemaVersion: 1, requestId: "req-1", status: "OK",
      serverTimeUtc: new Date(NOW).toISOString(), operation: "quote", symbol: "EURUSD",
    }));
    for (const value of [{}, 123, [], true]) {
      const client = new AuthenticatedReadOnlyMarketDataClient(
        { exchange },
        { getCredential: async () => value as unknown as string },
        100,
      );
      await expect(client.read(request)).rejects.toMatchObject({
        errorCode: "AUTHENTICATION_UNAVAILABLE",
        status: "UNAVAILABLE",
      });
    }
    for (const value of ["", "   "]) {
      const client = new AuthenticatedReadOnlyMarketDataClient(
        { exchange },
        { getCredential: async () => value },
        100,
      );
      await expect(client.read(request)).rejects.toMatchObject({
        errorCode: "AUTHENTICATION_UNAVAILABLE",
        status: "UNAVAILABLE",
      });
    }

    const failure = await new AuthenticatedReadOnlyMarketDataClient(
      { exchange },
      { getCredential: async () => "   " },
      100,
    ).read(request).catch((error) => error);
    expect(failure.message).toBe("AUTHENTICATION_UNAVAILABLE");
    expect(String(failure)).not.toContain("   ");
  });

  it("gives ResearchHarness only a one-method serialized-data client and no execution context", async () => {
    class InspectableResearchHarness extends ResearchHarness {
      inspectContext() { return this.context; }
    }
    const read = vi.fn(async () => ({
      schemaVersion: 1, requestId: "r1", status: "OK", serverTimeUtc: new Date().toISOString(),
      operation: "health", dataSourceStatus: "CONNECTED", dataTimestampUtc: null,
      dataFreshnessMs: null, dataQualityStatus: "VALID",
    }));
    const harness = new InspectableResearchHarness();
    const task = { id: "t1", goalId: "g1", title: "read only", description: "test", dependencies: [] } as unknown as TaskNode;
    const context = {
      inference: { chat: vi.fn() }, budget: { maxTurns: 1, maxCostCents: 1, timeoutMs: 1, turnsUsed: 0, costUsedCents: 0, startedAt: 0 },
      wisdom: { conventions: [], successes: [], failures: [], gotchas: [] }, abortSignal: new AbortController().signal,
      marketDataClient: { read, credential: "must-not-be-visible" }, marketDataFreshness: freshness,
      identity: { apiKey: "must-not-be-visible" }, config: { conwayApiKey: "must-not-be-visible" },
      conway: { exec: vi.fn() }, toolContext: { secret: "must-not-be-visible" }, toolCatalog: [{ name: "order_send" }],
    } as unknown as HarnessContext;
    await harness.initialize(task, context);

    const safeContext = harness.inspectContext();
    expect(safeContext.conway).toBeUndefined();
    expect(safeContext.toolContext).toBeUndefined();
    expect(safeContext.toolCatalog).toBeUndefined();
    expect(safeContext.identity.apiKey).toBeUndefined();
    expect(safeContext.config.conwayApiKey).toBeUndefined();
    expect(Object.keys(safeContext.marketDataClient ?? {})).toEqual(["read"]);
    expect(harness.getToolDefs().map((tool) => tool.name).sort()).toEqual(["market_data", "task_done"]);

    const marketTool = harness.getToolDefs().find((tool) => tool.name === "market_data")!;
    const denied = await marketTool.execute({ request_id: "bad-op", operation: "order_send", symbol: "EURUSD" });
    expect(JSON.parse(denied)).toMatchObject({ status: "REJECTED", errorCode: "INVALID_REQUEST" });
    expect(read).not.toHaveBeenCalled();
    const health = await marketTool.execute({ request_id: "r1", operation: "health" });
    expect(JSON.parse(health)).toMatchObject({ status: "OK", operation: "health" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not treat a structurally valid non-OK response as usable price data", async () => {
    const read = vi.fn(async () => ({
      schemaVersion: 1,
      requestId: "r2",
      status: "STALE",
      serverTimeUtc: new Date().toISOString(),
      operation: "quote",
      symbol: "EURUSD",
      dataSourceStatus: "DISCONNECTED",
      dataTimestampUtc: null,
      dataFreshnessMs: null,
      dataQualityStatus: "UNKNOWN",
      errorCode: "PROVIDER_STALE",
    }));
    const harness = new ResearchHarness();
    const task = { id: "t2", goalId: "g2", title: "read only", description: "test", dependencies: [] } as unknown as TaskNode;
    const context = {
      inference: { chat: vi.fn() }, budget: { maxTurns: 1, maxCostCents: 1, timeoutMs: 1, turnsUsed: 0, costUsedCents: 0, startedAt: 0 },
      wisdom: { conventions: [], successes: [], failures: [], gotchas: [] }, abortSignal: new AbortController().signal,
      marketDataClient: { read }, marketDataFreshness: freshness,
    } as unknown as HarnessContext;
    await harness.initialize(task, context);
    const marketTool = harness.getToolDefs().find((tool) => tool.name === "market_data")!;
    const result = JSON.parse(await marketTool.execute({ request_id: "r2", operation: "quote", symbol: "EURUSD" }));
    expect(result).toEqual({
      status: "STALE",
      errorCode: "PROVIDER_STALE",
      requestId: "r2",
    });
    expect(result).not.toHaveProperty("bid");
    expect(result).not.toHaveProperty("ask");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not pass an unknown provider status to the research agent as usable data", async () => {
    const read = vi.fn(async () => ({
      schemaVersion: 1,
      requestId: "r3",
      status: "BOGUS",
      serverTimeUtc: new Date().toISOString(),
      operation: "quote",
      symbol: "EURUSD",
      dataSourceStatus: "CONNECTED",
      dataTimestampUtc: new Date().toISOString(),
      dataFreshnessMs: 0,
      dataQualityStatus: "VALID",
      bid: 1.08,
      ask: 1.0801,
      spread: 0.0001,
    }));
    const harness = new ResearchHarness();
    const task = { id: "t3", goalId: "g3", title: "read only", description: "test", dependencies: [] } as unknown as TaskNode;
    const context = {
      inference: { chat: vi.fn() }, budget: { maxTurns: 1, maxCostCents: 1, timeoutMs: 1, turnsUsed: 0, costUsedCents: 0, startedAt: 0 },
      wisdom: { conventions: [], successes: [], failures: [], gotchas: [] }, abortSignal: new AbortController().signal,
      marketDataClient: { read }, marketDataFreshness: freshness,
    } as unknown as HarnessContext;
    await harness.initialize(task, context);
    const marketTool = harness.getToolDefs().find((tool) => tool.name === "market_data")!;
    const result = JSON.parse(await marketTool.execute({ request_id: "r3", operation: "quote", symbol: "EURUSD" }));
    expect(result).toEqual({
      status: "REJECTED",
      errorCode: "INVALID_PROVIDER_STATUS",
      requestId: "r3",
    });
    expect(result).not.toHaveProperty("bid");
    expect(result).not.toHaveProperty("ask");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
