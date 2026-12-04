import { parseMarketDataRequest, type MarketDataRequest, type ReadOnlyMarketDataClient } from "./contract.js";

export interface MarketDataTransportOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

/** Transport implementations must use a separately secured endpoint; localhost is not an isolation boundary. */
export interface MarketDataTransport {
  /** Implementations must protect authorization in transit and never log it. */
  exchange(serializedRequest: string, authorization: string, options: MarketDataTransportOptions): Promise<unknown>;
}

/** Credential provider is held by application wiring and is never passed to a harness or tool. */
export interface MarketDataCredentialProvider {
  getCredential(): Promise<string | null>;
}

export class MarketDataClientError extends Error {
  constructor(public readonly status: "REJECTED" | "UNAVAILABLE", public readonly errorCode: string) {
    super(errorCode);
    this.name = "MarketDataClientError";
  }
}

export class AuthenticatedReadOnlyMarketDataClient implements ReadOnlyMarketDataClient {
  constructor(
    private readonly transport: MarketDataTransport,
    private readonly credentials: MarketDataCredentialProvider,
    private readonly timeoutMs = 5_000,
  ) {}

  async read(request: MarketDataRequest): Promise<unknown> {
    const validated = parseMarketDataRequest(request);
    if (!validated) throw new Error("INVALID_MARKET_DATA_REQUEST");
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30_000) {
      throw new Error("INVALID_MARKET_DATA_TIMEOUT");
    }

    let authorization: string | null;
    let credentialTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      authorization = await Promise.race([
        this.credentials.getCredential(),
        new Promise<never>((_, reject) => {
          credentialTimer = setTimeout(() => reject(new Error("credential timeout")), this.timeoutMs);
        }),
      ]);
    } catch {
      throw new MarketDataClientError("UNAVAILABLE", "AUTHENTICATION_UNAVAILABLE");
    } finally {
      if (credentialTimer) clearTimeout(credentialTimer);
    }
    if (typeof authorization !== "string" || authorization.trim().length === 0) {
      throw new MarketDataClientError("UNAVAILABLE", "AUTHENTICATION_UNAVAILABLE");
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rawResponse = await Promise.race([
        this.transport.exchange(JSON.stringify(validated), authorization, {
          timeoutMs: this.timeoutMs,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new MarketDataClientError("UNAVAILABLE", "MARKET_DATA_SERVICE_TIMEOUT"));
          }, this.timeoutMs);
        }),
      ]);
      try {
        return copyBoundedPlainJson(rawResponse);
      } catch {
        throw new MarketDataClientError("REJECTED", "INVALID_MARKET_DATA_RESPONSE");
      }
    } catch (error) {
      if (error instanceof MarketDataClientError) throw error;
      throw new MarketDataClientError("UNAVAILABLE", "MARKET_DATA_SERVICE_UNAVAILABLE");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function copyBoundedPlainJson(value: unknown): unknown {
  const inspect = (item: unknown, depth: number): boolean => {
    if (depth > 16) return false;
    if (item === null || typeof item === "string" || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (Array.isArray(item)) return item.length <= 1000 && item.every((child) => inspect(child, depth + 1));
    if (typeof item !== "object") return false;
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.keys(item).every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      return !!descriptor && "value" in descriptor && key.length <= 128 && inspect(descriptor.value, depth + 1);
    });
  };
  try {
    if (!inspect(value, 0)) throw new Error();
    const serialized = JSON.stringify(value);
    if (!serialized || Buffer.byteLength(serialized, "utf8") > 1_000_000) throw new Error();
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error("INVALID_MARKET_DATA_RESPONSE");
  }
}
