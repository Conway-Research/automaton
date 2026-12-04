import type { AgentHarness } from "./harness-types.js";
import { CodingHarness } from "./harnesses/coding-harness.js";
import { GeneralHarness } from "./harnesses/general-harness.js";
import { OrchestratorHarness } from "./harnesses/orchestrator-harness.js";
import { ResearchHarness } from "./harnesses/research-harness.js";

type HarnessConstructor = new () => AgentHarness;

const DEFAULT_ROLE_MAP: Record<string, HarnessConstructor> = {
  executor: CodingHarness,
  debugger: CodingHarness,
  architect: CodingHarness,
  "code-reviewer": CodingHarness,
  tester: CodingHarness,
  devops: CodingHarness,
  developer: CodingHarness,
  engineer: CodingHarness,

  orchestrator: OrchestratorHarness,
  planner: OrchestratorHarness,
  critic: OrchestratorHarness,
  coordinator: OrchestratorHarness,

  generalist: ResearchHarness,
  researcher: ResearchHarness,
  "central-trading-brain": ResearchHarness,
  "central-brain": ResearchHarness,
  "market-scanner": ResearchHarness,
  "data-validator": ResearchHarness,
  "technical-analyst": ResearchHarness,
  "news-analyst": ResearchHarness,
  "news-and-regime-analyst": ResearchHarness,
  "opportunity-selector": ResearchHarness,
  "strategy-maker": ResearchHarness,
  "strategy-researcher": ResearchHarness,
  "strategy-evaluator": ResearchHarness,
  "strategy-library-manager": ResearchHarness,
  "risk-guardian": ResearchHarness,
  "monitoring-journal": ResearchHarness,
  marketer: GeneralHarness,
  "social-manager": GeneralHarness,
  "domain-manager": GeneralHarness,
  "financial-analyst": ResearchHarness,
  writer: GeneralHarness,
  analyst: ResearchHarness,
};

export class HarnessRegistry {
  private readonly roleMap: Map<string, HarnessConstructor>;
  private fallback: HarnessConstructor;

  constructor() {
    this.roleMap = new Map(Object.entries(DEFAULT_ROLE_MAP));
    this.fallback = GeneralHarness;
  }

  register(role: string, constructor: HarnessConstructor): void {
    const normalized = role.toLowerCase().trim();
    if (!normalized || this.roleMap.has(normalized)) {
      throw new Error(`Harness role "${normalized || "<empty>"}" is reserved and cannot be overridden.`);
    }
    this.roleMap.set(normalized, constructor);
  }

  setFallback(constructor: HarnessConstructor): void {
    this.fallback = constructor;
  }

  createForRole(role: string | null | undefined): AgentHarness {
    const normalized = typeof role === "string" ? role.toLowerCase().trim() : "";
    if (!normalized) throw new Error("Unknown or missing agent role; refusing to assign a harness.");
    const Constructor = this.roleMap.get(normalized);
    if (!Constructor) throw new Error(`Unknown agent role "${normalized}"; refusing to assign a fallback harness.`);
    return new Constructor();
  }

  getHarnessIdForRole(role: string | null | undefined): string {
    return this.createForRole(role).id;
  }

  listMappings(): Array<{ role: string; harnessId: string }> {
    const mappings: Array<{ role: string; harnessId: string }> = [];
    for (const [role, Constructor] of this.roleMap) {
      mappings.push({ role, harnessId: new Constructor().id });
    }
    return mappings;
  }
}
