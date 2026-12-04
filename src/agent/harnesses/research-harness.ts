import { BaseHarness, validateHarnessInputs } from "./base-harness.js";
import type { HarnessContext, HarnessTool } from "../harness-types.js";
import { APPROVED_MARKET_SYMBOLS, normalizeFreshnessPolicy, parseMarketDataRequest, validateMarketDataResponse } from "../../market-data/contract.js";
import { MarketDataClientError } from "../../market-data/transport.js";

/** Research-only harness: serialized market data and completion reporting only. */
export class ResearchHarness extends BaseHarness {
  readonly id = "research";
  readonly description = "Read-only research agent with no shell, filesystem, or execution tools.";

  override async initialize(task: Parameters<BaseHarness["initialize"]>[0], context: HarnessContext): Promise<void> {
    validateHarnessInputs(task, context, {
      requireConfig: false,
      requireNonEmptySandboxId: false,
    });
    const client = context.marketDataClient;
    // Capture the single permitted read method once so the facade cannot be
    // used to reach the transport, credentials, or other client internals.
    const read = client && typeof client.read === "function" ? client.read.bind(client) : undefined;
    // Retain a frozen, bounded copy when the policy is valid. An invalid policy
    // is left in place so validation reports FRESHNESS_POLICY_INVALID rather
    // than silently falling back to a permissive default.
    const freshness = context.marketDataFreshness === undefined
      ? undefined
      : normalizeFreshnessPolicy(context.marketDataFreshness) ?? context.marketDataFreshness;
    const restrictedContext = {
      // Preserve only the runtime capabilities needed by the base inference loop.
      inference: context.inference,
      budget: context.budget,
      wisdom: context.wisdom,
      abortSignal: context.abortSignal,
      goalId: task.goalId,
      // Expose a one-method facade, not the transport, credentials, or client internals.
      marketDataClient: read ? Object.freeze({ read: (request: Parameters<typeof read>[0]) => read(request) }) : undefined,
      marketDataFreshness: freshness,
      // Explicitly remove identity secrets, filesystem, database, Conway, and generic tool access.
      identity: { name: "research-agent", address: "", creatorAddress: "", sandboxId: "", createdAt: "" },
      // BaseHarness.execute requires a non-empty sandboxId even for read-only
      // harnesses. This is a virtual identifier; no sandbox or Conway client is exposed.
      config: { sandboxId: "research-readonly" },
      conway: undefined,
      db: undefined,
      workspace: undefined,
      workspaceRoot: "",
      allowedEditRoot: "",
      toolCatalog: undefined,
      toolContext: undefined,
      policyEngine: undefined,
      spendTracker: undefined,
      inputSource: undefined,
    } as unknown as HarnessContext;
    await super.initialize(task, restrictedContext);
  }

  buildSystemPrompt(): string {
    return `You are a read-only research agent. You may request approved serialized market data and report findings.
You have no shell, filesystem, Python, process, MT5 terminal, credential, order, or execution-gateway access.
If data is missing, stale, malformed, or unavailable, report that limitation and do not infer a trade.`;
  }

  getToolDefs(): HarnessTool[] {
    return [
      {
        name: "market_data",
        description: "Request validated serialized read-only market data for an approved symbol.",
        parameters: {
          type: "object",
          properties: {
            request_id: { type: "string" },
            operation: { type: "string", enum: ["quote", "symbol_metadata", "candles", "health"] },
            symbol: { type: "string", enum: [...APPROVED_MARKET_SYMBOLS] },
            timeframe: { type: "string", enum: ["M1", "M5", "M15", "H1", "H4", "D1"] },
            count: { type: "integer", minimum: 1, maximum: 1000 },
          },
          required: ["request_id", "operation"],
        },
        execute: async (args) => {
          const request = parseMarketDataRequest({
            schemaVersion: 1,
            requestId: args.request_id,
            operation: args.operation,
            ...(args.symbol === undefined ? {} : { symbol: args.symbol }),
            ...(args.timeframe === undefined ? {} : { timeframe: args.timeframe }),
            ...(args.count === undefined ? {} : { count: args.count }),
          });
          if (!request) return JSON.stringify({ status: "REJECTED", errorCode: "INVALID_REQUEST" });
          if (!this.context.marketDataClient || !this.context.marketDataFreshness) {
            return JSON.stringify({ status: "UNAVAILABLE", errorCode: "READ_ONLY_DATA_SERVICE_NOT_CONFIGURED" });
          }
          try {
            const raw = await this.context.marketDataClient.read(request);
            const checked = validateMarketDataResponse(raw, this.context.marketDataFreshness, Date.now(), request);
            if (!checked.valid) {
              return JSON.stringify({ status: checked.status, errorCode: checked.reason, requestId: request.requestId });
            }
            if (!checked.usable) {
              return JSON.stringify({
                status: checked.response.status,
                errorCode: checked.response.errorCode ?? "MARKET_DATA_NOT_USABLE",
                requestId: request.requestId,
              });
            }
            return JSON.stringify(checked.response);
          } catch (error) {
            return JSON.stringify({
              status: error instanceof MarketDataClientError ? error.status : "UNAVAILABLE",
              errorCode: error instanceof MarketDataClientError ? error.errorCode : "READ_ONLY_DATA_SERVICE_ERROR",
              requestId: request.requestId,
            });
          }
        },
      },
      {
        name: "task_done",
        description: "Finish the assigned research task and report findings or limitations.",
        parameters: {
          type: "object",
          properties: {
            summary: { type: "string" },
            success: { type: "boolean" },
          },
          required: ["summary"],
        },
        execute: async () => "Task completion is recorded by the harness dispatcher.",
      },
    ];
  }
}
