import { describe, expect, it } from "vitest";
import type { TaskResult } from "../../orchestration/task-graph.js";
import type { AgentHarness, HarnessContext, HarnessTool } from "../../agent/harness-types.js";
import { HarnessRegistry } from "../../agent/harness-registry.js";

class DummyHarness implements AgentHarness {
  readonly id = "dummy";
  readonly description = "dummy";
  async initialize(): Promise<void> {}
  async execute(): Promise<TaskResult> {
    return { success: true, output: "ok", artifacts: [], costCents: 0, duration: 0 };
  }
  getToolDefs(): HarnessTool[] {
    return [];
  }
  buildSystemPrompt(): string {
    return "";
  }
  buildTaskPrompt(): string {
    return "";
  }
}

describe("agent/HarnessRegistry", () => {
  it("maps executor to coding and orchestrator to orchestrator harness", () => {
    const registry = new HarnessRegistry();
    expect(registry.getHarnessIdForRole("executor")).toBe("coding");
    expect(registry.getHarnessIdForRole("orchestrator")).toBe("orchestrator");
  });

  it("fails closed for unknown or missing roles", () => {
    const registry = new HarnessRegistry();
    expect(() => registry.getHarnessIdForRole("unknown-role")).toThrow(/Unknown agent role/);
    expect(() => registry.getHarnessIdForRole(null)).toThrow(/Unknown or missing/);
  });

  it("treats role lookups as case-insensitive", () => {
    const registry = new HarnessRegistry();
    expect(registry.getHarnessIdForRole("ExEcUtOr")).toBe("coding");
  });

  it("prevents custom registrations from overriding built-in security roles", () => {
    const registry = new HarnessRegistry();
    expect(() => registry.register("executor", DummyHarness)).toThrow(/reserved/);
    expect(registry.getHarnessIdForRole("executor")).toBe("coding");
  });

  it("lists mappings with harness ids", () => {
    const registry = new HarnessRegistry();
    const mappings = registry.listMappings();
    expect(mappings.some((mapping) => mapping.role === "generalist" && mapping.harnessId === "research")).toBe(true);
    expect(mappings.some((mapping) => mapping.role === "executor" && mapping.harnessId === "coding")).toBe(true);
  });
});
