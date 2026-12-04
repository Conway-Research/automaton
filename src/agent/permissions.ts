import type { AutomatonTool, ToolCategory } from "../types.js";

export interface AgentPermissionContext {
  role?: string | null;
}

type RoleClass = "research" | "coding" | "orchestrator" | "general" | "root";

const ROLE_CLASSES: Readonly<Record<string, RoleClass>> = {
  // Research-only ExnessAI roles.
  "central-trading-brain": "research",
  "central-brain": "research",
  "market-scanner": "research",
  "data-validator": "research",
  "technical-analyst": "research",
  "news-analyst": "research",
  "news-and-regime-analyst": "research",
  "opportunity-selector": "research",
  "strategy-maker": "research",
  "strategy-researcher": "research",
  "strategy-evaluator": "research",
  "strategy-library-manager": "research",
  "risk-guardian": "research",
  "monitoring-journal": "research",
  generalist: "research",
  researcher: "research",
  analyst: "research",
  "financial-analyst": "research",

  // Existing coding roles. Their shell is restricted to a configured remote sandbox.
  executor: "coding",
  debugger: "coding",
  architect: "coding",
  "code-reviewer": "coding",
  tester: "coding",
  devops: "coding",
  developer: "coding",
  engineer: "coding",

  orchestrator: "orchestrator",
  planner: "orchestrator",
  critic: "orchestrator",
  coordinator: "orchestrator",

  marketer: "general",
  "social-manager": "general",
  "domain-manager": "general",
  writer: "general",
  automaton: "root",
};

const RESEARCH_HARNESS_TOOLS = new Set(["task_done", "market_data"]);
const PROCESS_TOOL_NAMES = new Set([
  "exec", "run_command", "run_python", "run_script", "spawn_process",
  "order_send", "order_modify", "order_close", "position_close",
  "position_modify", "trade_transaction",
]);
const NEVER_AGENT_TOOL_NAMES = new Set([
  "install_mcp_server", "install_npm_package", "install_skill",
  "spawn_child", "start_child", "fund_child",
]);
const PROCESS_CAPABLE_CATEGORIES = new Set<ToolCategory>([
  "vm", "git", "skills", "self_mod", "replication",
]);

export function normalizeAgentRole(role: string | null | undefined): string | null {
  if (typeof role !== "string" || role.trim().length === 0) return null;
  return role.trim().toLowerCase();
}

export function isKnownAgentRole(role: string | null | undefined): boolean {
  const normalized = normalizeAgentRole(role);
  return normalized !== null && Object.hasOwn(ROLE_CLASSES, normalized);
}

export function isResearchAgentRole(role: string | null | undefined): boolean {
  const normalized = normalizeAgentRole(role);
  return normalized !== null && ROLE_CLASSES[normalized] === "research";
}

export function authorizeAgentToolCall(
  permission: AgentPermissionContext | undefined,
  tool: Pick<AutomatonTool, "name"> & { category?: ToolCategory; source?: string },
  options: { sandboxId?: string } = {},
): string | null {
  const role = normalizeAgentRole(permission?.role);
  if (!role) return "Permission denied: an explicit agent role is required.";

  const roleClass = ROLE_CLASSES[role];
  if (!roleClass) return "Permission denied: unknown agent role.";
  if (tool.source === "installed") {
    return "Permission denied: dynamically installed tools are disabled for agents.";
  }

  const name = tool.name.trim().toLowerCase();
  if (NEVER_AGENT_TOOL_NAMES.has(name)) {
    return "Permission denied: this capability is not available to agent workers.";
  }

  if (PROCESS_TOOL_NAMES.has(name)) {
    if (roleClass !== "coding" || name !== "exec") {
      return "Permission denied: process execution is not available to this agent role.";
    }
    if (typeof options.sandboxId !== "string" || options.sandboxId.trim().length === 0) {
      return "Permission denied: remote sandbox configuration is required for command execution.";
    }
  }

  if (roleClass === "research") {
    if (!RESEARCH_HARNESS_TOOLS.has(name)) {
      return "Permission denied: research agents may use only task completion and read-only market data tools.";
    }
    if (tool.category && PROCESS_CAPABLE_CATEGORIES.has(tool.category)) {
      return "Permission denied: this tool category is not available to research agents.";
    }
  }

  if ((roleClass === "root" || roleClass === "general" || roleClass === "orchestrator")
      && tool.category && PROCESS_CAPABLE_CATEGORIES.has(tool.category)) {
    return "Permission denied: this tool category requires an explicitly authorized capability.";
  }

  return null;
}

export function canDelegateRole(
  parentRole: string | null | undefined,
  childRole: string | null | undefined,
): boolean {
  const parent = normalizeAgentRole(parentRole);
  const child = normalizeAgentRole(childRole);
  if (!parent || !child || !isKnownAgentRole(child)) return false;
  // Delegation may not be used as a privilege broker for a shell-capable worker.
  // Coding roles must be assigned by a trusted top-level controller, not an agent.
  return ROLE_CLASSES[parent] === "orchestrator" && ROLE_CLASSES[child] !== "coding" && ROLE_CLASSES[child] !== "root";
}
