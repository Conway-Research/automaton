import { describe, expect, it, vi } from "vitest";
import type { PolicyEngine } from "../agent/policy-engine.js";
import type { AutomatonTool, ToolContext } from "../types.js";
import { executeTool } from "../agent/tools.js";

describe("Regression: ToolContext explicit fail-closed validation", () => {
  const createMockTool = (name: string, category = "memory") => ({
    name,
    category,
    riskLevel: "safe",
    description: "test tool",
    parameters: {},
    execute: vi.fn(async () => "EXECUTED"),
  } as unknown as AutomatonTool);

  const EXPECTED_ERROR =
    "Execution context invalid: a valid ToolContext with configuration and sandboxId is required.";

  const invalidContexts = [
    { label: "undefined context", ctx: undefined },
    { label: "null context", ctx: null },
    { label: "primitive string context", ctx: "invalid" },
    { label: "primitive numeric context", ctx: 12345 },
    { label: "primitive boolean context (true)", ctx: true },
    { label: "primitive empty string context", ctx: "" },
    { label: "primitive zero context", ctx: 0 },
    { label: "primitive boolean context (false)", ctx: false },
    { label: "plain array context ([])", ctx: [] },
    {
      label: "array context with attached valid config",
      ctx: Object.assign([], { config: { sandboxId: "test-sandbox-id" } }),
    },
    { label: "empty object context", ctx: {} },
    { label: "context missing config", ctx: { identity: {} } },
    { label: "context with null config", ctx: { config: null } },
    { label: "context with primitive config", ctx: { config: "invalid" } },
    { label: "context with numeric config", ctx: { config: 42 } },
    { label: "context with plain array config ([])", ctx: { config: [] } },
    {
      label: "context with array config having attached valid sandboxId",
      ctx: { config: Object.assign([], { sandboxId: "test-sandbox-id" }) },
    },
    { label: "empty config object ({ config: {} })", ctx: { config: {} } },
    { label: "config with undefined sandboxId", ctx: { config: { sandboxId: undefined } } },
    { label: "config with null sandboxId", ctx: { config: { sandboxId: null } } },
    { label: "config with non-string sandboxId", ctx: { config: { sandboxId: 12345 } } },
    { label: "config with empty string sandboxId", ctx: { config: { sandboxId: "" } } },
    { label: "config with whitespace sandboxId", ctx: { config: { sandboxId: "   " } } },
  ];

  it.each(invalidContexts)(
    "returns structured error and never executes non-process tool when $label is supplied",
    async ({ ctx }) => {
      const tool = createMockTool("read_memory", "memory");

      // Even with a fully authorized root role:
      const result = await executeTool(
        "read_memory",
        {},
        [tool],
        ctx as unknown as ToolContext,
        undefined,
        undefined,
        { role: "automaton" },
      );

      expect(result.error).toBe(EXPECTED_ERROR);
      expect(result.result).toBe("");
      expect(tool.execute).not.toHaveBeenCalled();
    },
  );

  it.each(invalidContexts)(
    "returns structured error and never executes process tool when $label is supplied",
    async ({ ctx }) => {
      const execTool = createMockTool("exec", "vm");

      // Even with an authorized coding role:
      const result = await executeTool(
        "exec",
        { command: "echo test" },
        [execTool],
        ctx as unknown as ToolContext,
        undefined,
        undefined,
        { role: "executor" },
      );

      expect(result.error).toBe(EXPECTED_ERROR);
      expect(result.result).toBe("");
      expect(execTool.execute).not.toHaveBeenCalled();
    },
  );

  it("blocks process execution when non-coding role attempts exec", async () => {
    const execTool = createMockTool("exec", "vm");
    const validContext = {
      config: { sandboxId: "test-sandbox-id" },
    } as unknown as ToolContext;

    const result = await executeTool(
      "exec",
      { command: "echo test" },
      [execTool],
      validContext,
      undefined,
      undefined,
      { role: "researcher" },
    );

    expect(result.error).toBe(
      "Permission denied: process execution is not available to this agent role."
    );
    expect(execTool.execute).not.toHaveBeenCalled();
  });

  it("allows non-process tool execution when both a valid ToolContext with sandboxId and authorized role are provided", async () => {
    const tool = createMockTool("read_memory", "memory");
    const validContext = {
      config: { sandboxId: "test-sandbox-id" },
    } as unknown as ToolContext;

    const result = await executeTool(
      "read_memory",
      {},
      [tool],
      validContext,
      undefined,
      undefined,
      { role: "automaton" },
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toBe("EXECUTED");
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it("allows process tool execution when valid ToolContext with sandboxId and authorized coding role are provided", async () => {
    const execTool = createMockTool("exec", "vm");
    const validContext = {
      config: { sandboxId: "test-sandbox-id" },
    } as unknown as ToolContext;

    const result = await executeTool(
      "exec",
      { command: "echo test" },
      [execTool],
      validContext,
      undefined,
      undefined,
      { role: "executor" },
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toBe("EXECUTED");
    expect(execTool.execute).toHaveBeenCalledTimes(1);
  });

  it.each(invalidContexts)(
    "never enters authorization or PolicyEngine evaluation when $label is supplied",
    async ({ ctx }) => {
      const tool = createMockTool("exec", "vm");
      const roleGetterSpy = vi.fn(() => "executor");
      const policyEvaluateSpy = vi.fn();
      const policyEngine = {
        evaluate: policyEvaluateSpy,
        logDecision: vi.fn(),
      } as unknown as PolicyEngine;

      // With getter permissionContext (proves authorizeAgentToolCall does not inspect permissionContext.role):
      const withSpyRole = await executeTool(
        "exec",
        { command: "echo test" },
        [tool],
        ctx as unknown as ToolContext,
        policyEngine,
        undefined,
        {
          get role() {
            return roleGetterSpy();
          },
        },
      );

      expect(withSpyRole.error).toBe(EXPECTED_ERROR);
      expect(withSpyRole.result).toBe("");
      expect(roleGetterSpy).not.toHaveBeenCalled();
      expect(policyEvaluateSpy).not.toHaveBeenCalled();
      expect(tool.execute).not.toHaveBeenCalled();

      // With missing permissionContext (authorization would return "Permission denied" if reached):
      const withoutRole = await executeTool(
        "exec",
        { command: "echo test" },
        [tool],
        ctx as unknown as ToolContext,
        policyEngine,
        undefined,
        undefined,
      );

      expect(withoutRole.error).toBe(EXPECTED_ERROR);
      expect(policyEvaluateSpy).not.toHaveBeenCalled();
      expect(tool.execute).not.toHaveBeenCalled();
    },
  );

  it("captures config and sandboxId once before forwarding sandboxId to authorization", async () => {
    const execTool = createMockTool("exec", "vm");
    let configReads = 0;
    let sandboxReads = 0;

    const configObj = {};
    Object.defineProperty(configObj, "sandboxId", {
      enumerable: true,
      get() {
        sandboxReads += 1;
        // First read returns valid sandboxId; any repeated read returns empty string.
        return sandboxReads === 1 ? "test-sandbox-id" : "";
      },
    });

    const contextObj = {};
    Object.defineProperty(contextObj, "config", {
      enumerable: true,
      get() {
        configReads += 1;
        return configReads === 1 ? configObj : { sandboxId: "" };
      },
    });

    const result = await executeTool(
      "exec",
      { command: "echo test" },
      [execTool],
      contextObj as unknown as ToolContext,
      undefined,
      undefined,
      { role: "executor" },
    );

    expect(configReads).toBe(1);
    expect(sandboxReads).toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.result).toBe("EXECUTED");
    expect(execTool.execute).toHaveBeenCalledTimes(1);
  });
});
