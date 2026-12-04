import { describe, expect, it, vi } from "vitest";
import type { AutomatonTool, ToolContext } from "../types.js";
import { executeTool } from "../agent/tools.js";
import { authorizeAgentToolCall, canDelegateRole } from "../agent/permissions.js";
import { HarnessRegistry } from "../agent/harness-registry.js";
import { ResearchHarness } from "../agent/harnesses/research-harness.js";
import { createConwayClient } from "../conway/client.js";

const shellTool = {
  name: "exec", category: "vm", riskLevel: "caution", description: "shell",
  parameters: {}, execute: vi.fn(async () => "executed"),
} as unknown as AutomatonTool;

describe("ExnessAI execution permissions", () => {
  it("fails closed when permission context or role is missing or unknown", async () => {
    const context = { config: { sandboxId: "test-sandbox-id" } } as ToolContext;
    const tool = { name: "safe", category: "memory", riskLevel: "safe", description: "safe", parameters: {}, execute: vi.fn(async () => "ran") } as unknown as AutomatonTool;
    for (const permissionContext of [undefined, {}, { role: "unregistered-role" }]) {
      const result = await executeTool("safe", {}, [tool], context, undefined, undefined, permissionContext);
      expect(result.error).toMatch(/Permission denied/);
    }
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("denies research shell, Python, trading, installed tools and unknown tools", () => {
    for (const role of ["researcher", "strategy-maker", "market-scanner", "financial-analyst"]) {
      expect(authorizeAgentToolCall({ role }, shellTool)).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "run_python" })).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "run_script" })).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "spawn_process" })).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "order_send" })).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "market_data", source: "installed" })).toMatch(/denied/i);
      expect(authorizeAgentToolCall({ role }, { name: "unknown_tool" })).toMatch(/denied/i);
    }
  });

  it("requires a configured remote sandbox for coding shell and never delegates research permissions", () => {
    expect(authorizeAgentToolCall({ role: "executor" }, shellTool)).toMatch(/sandbox/i);
    expect(authorizeAgentToolCall({ role: "executor" }, shellTool, { sandboxId: "remote-id" })).toBeNull();
    expect(canDelegateRole("researcher", "executor")).toBe(false);
    expect(canDelegateRole("orchestrator", "executor")).toBe(false);
    expect(canDelegateRole("orchestrator", "researcher")).toBe(true);
    expect(canDelegateRole("orchestrator", "unregistered-role")).toBe(false);
  });

  it("rejects missing and unknown harness roles", () => {
    const registry = new HarnessRegistry();
    expect(() => registry.createForRole(undefined)).toThrow(/Unknown or missing/);
    expect(() => registry.createForRole("unknown-role")).toThrow(/Unknown agent role/);
    expect(registry.getHarnessIdForRole("strategy-maker")).toBe("research");
    expect(() => registry.register("strategy-maker", ResearchHarness)).toThrow(/reserved/);
  });

  it("does not execute local shell when the remote sandbox identifier is empty", async () => {
    const client = createConwayClient({ apiUrl: "https://invalid.test", apiKey: "", sandboxId: "" });
    await expect(client.exec("echo must-not-run")).rejects.toThrow(/local shell execution is disabled/i);
  });

  it("keeps a remote sandbox failure as an error without local fallback", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("isolated mock failure"); });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createConwayClient({ apiUrl: "https://invalid.test", apiKey: "", sandboxId: "remote-test-id" });
      await expect(client.exec("echo must-not-run")).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
