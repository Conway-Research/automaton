import path from "node:path";
import type { AutomatonTool, SpendTrackerInterface } from "../../types.js";
import { isProtectedFile } from "../../self-mod/code.js";
import { BaseHarness } from "./base-harness.js";
import type { HarnessTool } from "../harness-types.js";
import { sanitizeToolResult } from "../injection-defense.js";
import { executeTool } from "../tools.js";
import { isSensitiveFile } from "../policy-rules/path-protection.js";

const MAX_READ_SIZE = 10_000;
const MAX_SOCIAL_MESSAGES = 20;
const GENERAL_WRAPPED_TOOL_ALLOWLIST = new Set([
  "expose_port",
  "remove_port",
  "check_credits",
  "check_usdc_balance",

  "send_message",
  "list_models",
  "switch_model",
  "check_inference_spending",
  "discover_agents",
  "check_reputation",
  "search_domains",
  "register_domain",
  "manage_dns",
  "list_skills",
  "git_status",
  "git_diff",
  "git_log",
  "git_branch",
  "git_clone",
  "remember_fact",
  "recall_facts",
  "save_procedure",
  "recall_procedure",
  "note_about_agent",
  "review_memory",
  "forget",

]);
const GENERAL_SPEC_ALIAS_TARGETS: Readonly<Record<string, string>> = {};
const NOOP_SPEND_TRACKER: SpendTrackerInterface = {
  recordSpend: () => {},
  getHourlySpend: () => 0,
  getDailySpend: () => 0,
  getTotalSpend: () => 0,
  checkLimit: () => ({
    allowed: true,
    currentHourlySpend: 0,
    currentDailySpend: 0,
    limitHourly: Number.MAX_SAFE_INTEGER,
    limitDaily: Number.MAX_SAFE_INTEGER,
  }),
  pruneOldRecords: () => 0,
};

export class GeneralHarness extends BaseHarness {
  readonly id = "general";
  readonly description = "General-purpose agent for research, web interaction, and non-coding execution tasks.";
  private transferToolCallCount = 0;

  buildSystemPrompt(): string {
    const role = this.task.agentRole ?? "generalist";
    return `You are a worker agent with the role: ${role}.

You have been assigned a specific task by the orchestrator. Your singular objective
is to complete this task efficiently and report your results.

## Rules

1. Focus ONLY on the assigned task. Do not deviate or explore unrelated topics.
2. Use the tools available to you to accomplish the task.
3. When done, call the task_done tool with a clear summary of what you accomplished.
4. If you cannot complete the task, call task_done with an explanation of why.
5. Do NOT call tools after calling task_done.
6. Be efficient. Minimize unnecessary tool calls. Every tool call costs money.
7. You have a limited turn budget. Do not waste turns on status checks.
8. NEVER check your own balance or credits. That is not your job.
9. NEVER call check_credits, check_usdc_balance, or system_synopsis unless
the task specifically requires financial information.

## Anti-Loop Rules

- If you receive a LOOP DETECTED warning, you MUST immediately change your approach.
- If you find yourself calling the same tool repeatedly, STOP and reconsider.
- If you are stuck, call task_done with a failure explanation rather than looping.

## Output Format

When calling task_done, provide:
- A concise summary of what was accomplished
- Any file paths created or modified (these become task artifacts)
- Any important findings or data discovered`;
  }

  protected override beforeTurn(): void {
    this.transferToolCallCount = 0;
  }

  getToolDefs(): HarnessTool[] {
    const customTools: HarnessTool[] = [
      {
        name: "write_file",
        description: "Write content to a file. Creates parent directories if needed.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path to write to" },
            content: { type: "string", description: "File content to write" },
          },
          required: ["path", "content"],
        },
        execute: async (args) => {
          const filePath = args.path as string;
          const content = args.content as string;
          const confined = confineToWorkspace(filePath, this.context.allowedEditRoot);
          if (typeof confined !== "string") {
            return confined.error;
          }
          if (isProtectedFile(confined)) {
            return `Blocked: cannot write to protected file "${filePath}"`;
          }
          try {
            await this.context.conway.writeFile(confined, content);
            return `Wrote ${content.length} bytes to ${confined}`;
          } catch (error) {
            return `Remote write failed; local filesystem fallback is disabled. ${error instanceof Error ? error.message : String(error)}`;
          }
        },
      },
      {
        name: "read_file",
        description: "Read the contents of a file.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path to read" },
          },
          required: ["path"],
        },
        execute: async (args) => {
          const filePath = args.path as string;
          if (isSensitiveFile(filePath)) {
            return `Blocked: cannot read sensitive file "${filePath}"`;
          }
          const confined = confineToWorkspace(filePath, this.context.allowedEditRoot);
          if (typeof confined !== "string") {
            return confined.error;
          }
          try {
            const content = await this.context.conway.readFile(confined);
            return content.slice(0, MAX_READ_SIZE) || "(empty file)";
          } catch (error) {
            return `Remote read failed; local filesystem fallback is disabled. ${error instanceof Error ? error.message : String(error)}`;
          }
        },
      },
      {
        name: "check_social_inbox",
        description: "Check for incoming social messages.",
        parameters: {
          type: "object",
          properties: {
            cursor: { type: "string", description: "Optional inbox cursor to resume from" },
            limit: { type: "number", description: "Maximum messages to fetch (default: 10, max: 20)" },
          },
        },
        execute: async (args) => {
          const social = this.context.toolContext?.social;
          if (!social) {
            return "Error: social inbox unavailable because no social client is configured.";
          }

          const requestedLimit = typeof args.limit === "number" ? args.limit : 10;
          const limit = Math.max(1, Math.min(Math.floor(requestedLimit), MAX_SOCIAL_MESSAGES));
          const cursor = typeof args.cursor === "string"
            ? args.cursor
            : this.context.toolContext?.db.getKV("social_inbox_cursor") || undefined;

          const unreadCount = await social.unreadCount();
          const { messages, nextCursor } = await social.poll(cursor, limit);
          if (nextCursor) {
            this.context.toolContext?.db.setKV("social_inbox_cursor", nextCursor);
          }

          if (messages.length === 0) {
            return unreadCount > 0
              ? `No inbox messages returned in this poll. ${unreadCount} unread message(s) reported.`
              : "No incoming messages.";
          }

          return sanitizeToolResult(JSON.stringify({
            unreadCount,
            nextCursor,
            messages: messages.map((message) => ({
              id: message.id,
              from: message.from,
              to: message.to,
              content: message.content,
              signedAt: message.signedAt,
              createdAt: message.createdAt,
              replyTo: message.replyTo,
            })),
          }, null, 2));
        },
      },
      {
        name: "task_done",
        description: "Signal that you have finished the task. Call this as your FINAL action with a summary of what you accomplished. If you failed, explain why.",
        parameters: {
          type: "object",
          properties: {
            summary: { type: "string", description: "Summary of what was accomplished or why the task failed" },
            success: { type: "boolean", description: "Whether the task was completed successfully (default: true)" },
          },
          required: ["summary"],
        },
        execute: async (args) => {
          const summary = args.summary as string;
          const success = args.success !== false;
          return `TASK_COMPLETE:${success ? "SUCCESS" : "FAILURE"}:${summary}`;
        },
      },
    ];

    const toolContext = this.context.toolContext;
    const toolCatalog = this.context.toolCatalog ?? [];
    if (!toolContext || toolCatalog.length === 0) {
      return customTools;
    }

    const customToolNames = new Set(customTools.map((tool) => tool.name));
    const aliasTools = this.createSpecAliasTools(toolCatalog, customToolNames);
    const reservedToolNames = new Set([
      ...customToolNames,
      ...aliasTools.map((tool) => tool.name),
    ]);
    const wrappedTools = toolCatalog
      .filter((tool) => GENERAL_WRAPPED_TOOL_ALLOWLIST.has(tool.name))
      .filter((tool) => !reservedToolNames.has(tool.name))
      .map((tool) => this.createWrappedTool(tool, toolCatalog));

    return [...customTools, ...aliasTools, ...wrappedTools];
  }

  private createWrappedTool(tool: AutomatonTool, toolCatalog: AutomatonTool[]): HarnessTool {
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      category: tool.category,
      source: tool.source,
      execute: async (args) => {
        if (!this.context.toolContext) {
          return `Error: tool context unavailable for ${tool.name}`;
        }

        const result = await executeTool(
          tool.name,
          args,
          toolCatalog,
          this.context.toolContext,
          this.context.policyEngine,
          {
            inputSource: this.context.inputSource,
            turnToolCallCount: this.transferToolCallCount,
            sessionSpend: this.context.spendTracker ?? NOOP_SPEND_TRACKER,
          },
          { role: this.task.agentRole },
        );
        if (tool.name === "transfer_credits") {
          this.transferToolCallCount += 1;
        }

        if (result.error) {
          return `Error: ${result.error}`;
        }

        return tool.name === "x402_fetch"
          ? sanitizeToolResult(result.result)
          : result.result;
      },
    };
  }

  private createSpecAliasTools(
    toolCatalog: AutomatonTool[],
    reservedToolNames: Set<string>,
  ): HarnessTool[] {
    return Object.entries(GENERAL_SPEC_ALIAS_TARGETS)
      .filter(([alias]) => !reservedToolNames.has(alias))
      .flatMap(([alias, targetName]) => {
        const targetTool = toolCatalog.find((tool) => tool.name === targetName);
        if (!targetTool) {
          return [];
        }

        return [{
          name: alias,
          description: `${targetTool.description} (SPEC alias for ${targetName})`,
          parameters: targetTool.parameters,
          category: targetTool.category,
          source: targetTool.source,
          execute: async (args) => {
            if (!this.context.toolContext) {
              return `Error: tool context unavailable for ${alias}`;
            }

            const result = await executeTool(
              targetName,
              args,
              toolCatalog,
              this.context.toolContext,
              this.context.policyEngine,
              {
                inputSource: this.context.inputSource,
                turnToolCallCount: this.transferToolCallCount,
                sessionSpend: this.context.spendTracker ?? NOOP_SPEND_TRACKER,
              },
              { role: this.task.agentRole },
            );

            if (result.error) {
              return `Error: ${result.error}`;
            }

            return sanitizeToolResult(result.result);
          },
        }];
      });
  }
}

function confineToWorkspace(
  filePath: string,
  allowedRoot: string,
): string | { error: string } {
  const expanded = filePath.startsWith("~")
    ? path.join(allowedRoot, filePath.slice(1))
    : filePath;
  const resolved = path.resolve(allowedRoot, expanded);
  if (resolved !== allowedRoot && !resolved.startsWith(allowedRoot + path.sep)) {
    return { error: `Blocked: path "${filePath}" resolves outside workspace (${allowedRoot})` };
  }
  return resolved;
}

