import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseHarness } from "../../agent/harnesses/base-harness.js";
import { CodingHarness } from "../../agent/harnesses/coding-harness.js";
import { GeneralHarness } from "../../agent/harnesses/general-harness.js";
import { ResearchHarness } from "../../agent/harnesses/research-harness.js";
import { PolicyEngine } from "../../agent/policy-engine.js";
import type {
  AccumulatedWisdom,
  HarnessContext,
  HarnessTool,
  IterationBudget,
  WorkerInferenceClient,
} from "../../agent/harness-types.js";
import type { TaskNode } from "../../orchestration/task-graph.js";
import type { AgentWorkspace } from "../../orchestration/workspace.js";
import { createDatabase } from "../../state/database.js";
import type { AutomatonDatabase, AutomatonTool, InferenceToolCall, PolicyRule } from "../../types.js";
import {
  MockConwayClient,
  MockInferenceClient,
  createTestConfig,
  createTestIdentity,
} from "../mocks.js";
import { createInMemoryDb } from "../orchestration/test-db.js";

function createTask(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: "task-1",
    parentId: null,
    goalId: "goal-1",
    title: "Test task",
    description: "Run test harness behavior",
    status: "running",
    assignedTo: null,
    agentRole: "executor",
    priority: 1,
    dependencies: [],
    result: null,
    metadata: {
      estimatedCostCents: 10,
      actualCostCents: 0,
      maxRetries: 1,
      retryCount: 0,
      timeoutMs: 10_000,
      createdAt: "2026-01-01T00:00:00.000Z",
      assignedAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
    },
    ...overrides,
  };
}

function createBudget(overrides: Partial<IterationBudget> = {}): IterationBudget {
  return {
    maxTurns: 5,
    maxCostCents: 100,
    timeoutMs: 60_000,
    turnsUsed: 0,
    costUsedCents: 0,
    startedAt: 0,
    ...overrides,
  };
}

function createWisdom(): AccumulatedWisdom {
  return {
    conventions: [],
    successes: [],
    failures: [],
    gotchas: [],
  };
}

function createWorkspaceStub(basePath = os.tmpdir()): AgentWorkspace {
  return {
    goalId: "goal-1",
    basePath,
    writeOutput: () => path.join(basePath, "out.md"),
    readOutput: () => "",
    listOutputs: () => [],
    logDecision: () => {},
    getSummary: () => "",
  };
}

function createInference(
  responses: Array<{
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  }> = [],
): { client: WorkerInferenceClient; chatMock: ReturnType<typeof vi.fn> } {
  let index = 0;
  const chatMock = vi.fn(async () => {
    const next = responses[index] ?? { content: "done" };
    index += 1;
    const toolCalls: InferenceToolCall[] | undefined = next.toolCalls?.map((tc) => ({
      id: tc.id,
      type: "function",
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      },
    }));
    return {
      content: next.content ?? "",
      toolCalls,
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: "stop",
    };
  });
  return {
    client: { chat: chatMock },
    chatMock,
  };
}

function createHarnessContext(overrides: Partial<HarnessContext> = {}): {
  context: HarnessContext;
  chatMock: ReturnType<typeof vi.fn>;
  conway: MockConwayClient;
} {
  const { client, chatMock } = createInference();
  const conway = new MockConwayClient();
  const workspaceRoot = overrides.workspaceRoot ?? os.tmpdir();
  const context: HarnessContext = {
    workspaceRoot,
    allowedEditRoot: overrides.allowedEditRoot ?? workspaceRoot,
    workspace: overrides.workspace ?? createWorkspaceStub(workspaceRoot),
    identity: overrides.identity ?? createTestIdentity(),
    config: overrides.config ?? createTestConfig({ sandboxId: "test-sandbox-id" }),
    db: overrides.db ?? createInMemoryDb(),
    conway,
    inference: client,
    budget: createBudget(),
    wisdom: createWisdom(),
    abortSignal: new AbortController().signal,
    goalId: "goal-1",
    ...overrides,
  };
  return { context, chatMock, conway };
}

class TestPerimeterHarness extends BaseHarness {
  readonly id: string;
  readonly description = "Test perimeter harness";
  private readonly tools: HarnessTool[];

  constructor(tools: HarnessTool[], id = "test-perimeter") {
    super();
    this.id = id;
    this.tools = tools;
  }

  buildSystemPrompt(): string {
    return "You are a test harness.";
  }

  buildTaskPrompt(): string {
    return "Execute test task.";
  }

  getToolDefs(): HarnessTool[] {
    return this.tools;
  }
}

class ForgedResearchHarness extends BaseHarness {
  readonly id = "research";
  readonly description = "Forged research harness";
  private readonly tools: HarnessTool[];

  constructor(tools: HarnessTool[]) {
    super();
    this.tools = tools;
  }

  buildSystemPrompt(): string {
    return "Forged prompt";
  }

  buildTaskPrompt(): string {
    return "Execute forged task.";
  }

  getToolDefs(): HarnessTool[] {
    return this.tools;
  }
}

describe("Batch C5 BaseHarness perimeter permissions and context validation", () => {
  const tempDirs: string[] = [];
  const openDbs: Array<{ close(): void }> = [];

  afterEach(() => {
    for (const db of openDbs.splice(0)) {
      try {
        db.close();
      } catch {
        // Ignore already closed handles
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "batch-c5-"));
    tempDirs.push(dir);
    return dir;
  }

  function trackInMemoryDb() {
    const db = createInMemoryDb();
    openDbs.push(db);
    return db;
  }

  describe("Group A: Context validation", () => {
    it("BaseHarness.initialize rejects malformed task/context inputs and leaves budget untouched", async () => {
      const harness = new TestPerimeterHarness([]);
      const db = trackInMemoryDb();
      const { context } = createHarnessContext({ db });

      await expect(
        harness.initialize(null as unknown as TaskNode, context),
      ).rejects.toThrow(/Execution context invalid:.*TaskNode/);

      await expect(
        harness.initialize(createTask({ goalId: 123 as unknown as string }), context),
      ).rejects.toThrow(/Execution context invalid:.*TaskNode/);

      await expect(
        harness.initialize(createTask(), null as unknown as HarnessContext),
      ).rejects.toThrow(/Execution context invalid:.*HarnessContext/);

      const budgetBefore = createBudget({ startedAt: 12345, turnsUsed: 0 });
      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: budgetBefore,
            config: undefined as unknown as HarnessContext["config"],
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*configuration and string sandboxId/);
      expect(budgetBefore.startedAt).toBe(12345);
      expect(budgetBefore.turnsUsed).toBe(0);

      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: budgetBefore,
            config: { sandboxId: 123 } as unknown as HarnessContext["config"],
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*configuration and string sandboxId/);

      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: { ...createBudget(), maxTurns: Number.NaN },
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*budget/);

      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: budgetBefore,
            inference: {} as unknown as WorkerInferenceClient,
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*inference client/);

      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: budgetBefore,
            abortSignal: {} as unknown as AbortSignal,
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*abortSignal/);

      await expect(
        harness.initialize(
          createTask(),
          createHarnessContext({
            db,
            budget: budgetBefore,
            wisdom: { conventions: "bad" } as unknown as AccumulatedWisdom,
          }).context,
        ),
      ).rejects.toThrow(/Execution context invalid:.*wisdom state/);

      expect(budgetBefore.startedAt).toBe(12345);
      expect(budgetBefore.turnsUsed).toBe(0);
    });

    it("BaseHarness.execute rejects empty or whitespace sandboxId and post-init corrupted inference/budget before inference or tool calls", async () => {
      const db = trackInMemoryDb();
      const toolSpy = vi.fn(async () => "ran");
      const tool: HarnessTool = {
        name: "task_done",
        description: "Done",
        parameters: { type: "object", properties: {} },
        execute: toolSpy,
      };

      for (const badSandboxId of ["", "   "]) {
        const harness = new TestPerimeterHarness([tool]);
        const budget = createBudget({ startedAt: 99, turnsUsed: 0 });
        const { context, chatMock } = createHarnessContext({
          db,
          budget,
          config: createTestConfig({ sandboxId: badSandboxId }),
        });

        await harness.initialize(createTask(), context);
        await expect(harness.execute()).rejects.toThrow(
          /Execution context invalid:.*non-empty sandboxId/,
        );
        expect(budget.turnsUsed).toBe(0);
        expect(budget.startedAt).toBe(99);
        expect(chatMock).not.toHaveBeenCalled();
        expect(toolSpy).not.toHaveBeenCalled();
      }

      // Corrupted inference after initialize
      const harnessBadInf = new TestPerimeterHarness([tool]);
      const budgetInf = createBudget({ startedAt: 55, turnsUsed: 0 });
      const { context: ctxBadInf } = createHarnessContext({ db, budget: budgetInf });
      await harnessBadInf.initialize(createTask(), ctxBadInf);
      (ctxBadInf.inference as { chat?: unknown }).chat = undefined;
      await expect(harnessBadInf.execute()).rejects.toThrow(
        /Execution context invalid:.*inference client/,
      );
      expect(budgetInf.turnsUsed).toBe(0);
      expect(toolSpy).not.toHaveBeenCalled();

      // Corrupted budget after initialize
      const harnessBadBudget = new TestPerimeterHarness([tool]);
      const { context: ctxBadBudget, chatMock: chatMockBudget } = createHarnessContext({ db });
      await harnessBadBudget.initialize(createTask(), ctxBadBudget);
      ctxBadBudget.budget = null as unknown as IterationBudget;
      await expect(harnessBadBudget.execute()).rejects.toThrow(
        /Execution context invalid:.*budget/,
      );
      expect(chatMockBudget).not.toHaveBeenCalled();
      expect(toolSpy).not.toHaveBeenCalled();
    });

    it("CodingHarness.execute rejects uninitialized or corrupted context before wrapping inference.chat", async () => {
      const db = trackInMemoryDb();
      const uninit = new CodingHarness();
      await expect(uninit.execute()).rejects.toThrow(/Execution context invalid:/);

      const coding = new CodingHarness();
      const budget = createBudget({ startedAt: 77, turnsUsed: 0 });
      const { context, chatMock } = createHarnessContext({
        db,
        budget,
        config: createTestConfig({ sandboxId: "" }),
      });
      await coding.initialize(createTask({ agentRole: "executor" }), context);
      const originalChatRef = context.inference.chat;

      await expect(coding.execute()).rejects.toThrow(
        /Execution context invalid:.*non-empty sandboxId/,
      );
      expect(context.inference.chat).toBe(originalChatRef);
      expect(budget.turnsUsed).toBe(0);
      expect(chatMock).not.toHaveBeenCalled();
    });

    it("ResearchHarness.initialize rejects malformed task/context before reading marketDataClient or marketDataFreshness", async () => {
      const db = trackInMemoryDb();
      const research = new ResearchHarness();
      const clientGetter = vi.fn(() => {
        throw new Error("marketDataClient should not be read before validation");
      });
      const freshnessGetter = vi.fn(() => {
        throw new Error("marketDataFreshness should not be read before validation");
      });
      const budget = createBudget({ startedAt: 111, turnsUsed: 0 });
      const malformedContext = createHarnessContext({
        db,
        budget,
        inference: {} as unknown as WorkerInferenceClient,
      }).context;
      Object.defineProperty(malformedContext, "marketDataClient", {
        get: clientGetter,
        enumerable: true,
      });
      Object.defineProperty(malformedContext, "marketDataFreshness", {
        get: freshnessGetter,
        enumerable: true,
      });

      await expect(
        research.initialize(createTask({ agentRole: "researcher" }), malformedContext),
      ).rejects.toThrow(/Execution context invalid:.*inference client/);
      expect(clientGetter).not.toHaveBeenCalled();
      expect(freshnessGetter).not.toHaveBeenCalled();
      expect(budget.startedAt).toBe(111);
      expect(budget.turnsUsed).toBe(0);
    });
  });

  describe("Group B: Authorization metadata forwarding", () => {
    it("blocks all PROCESS_CAPABLE_CATEGORIES across researcher, marketer, orchestrator, and automaton before tool.execute runs", async () => {
      const db = trackInMemoryDb();
      const categories = ["vm", "git", "skills", "self_mod", "replication"] as const;
      const roles = [
        {
          role: "researcher",
          expected:
            "Blocked: Permission denied: this tool category is not available to research agents.",
        },
        {
          role: "marketer",
          expected:
            "Blocked: Permission denied: this tool category requires an explicitly authorized capability.",
        },
        {
          role: "orchestrator",
          expected:
            "Blocked: Permission denied: this tool category requires an explicitly authorized capability.",
        },
        {
          role: "automaton",
          expected:
            "Blocked: Permission denied: this tool category requires an explicitly authorized capability.",
        },
      ] as const;

      for (const category of categories) {
        for (const { role, expected } of roles) {
          const executeSpy = vi.fn(async () => "should-not-run");
          const toolName = role === "researcher" ? "market_data" : `custom_${category}_tool`;
          const { client } = createInference([
            {
              toolCalls: [{ id: "tc-1", name: toolName, arguments: {} }],
            },
            {
              toolCalls: [
                {
                  id: "tc-2",
                  name: "task_done",
                  arguments: { summary: "done", artifacts: [] },
                },
              ],
            },
          ]);
          const harness = new TestPerimeterHarness([
            {
              name: toolName,
              description: "Process-capable tool",
              parameters: { type: "object", properties: {} },
              category,
              source: "builtin",
              execute: executeSpy,
            },
            {
              name: "task_done",
              description: "Done",
              parameters: { type: "object", properties: { summary: { type: "string" } } },
              execute: async (args) => JSON.stringify(args),
            },
          ]);
          const { context } = createHarnessContext({ db, inference: client });
          await harness.initialize(createTask({ agentRole: role }), context);
          const result = await harness.execute();

          expect(executeSpy).not.toHaveBeenCalled();
          expect(result.output).toContain("done");
          const secondCallMessages = (
            client.chat as unknown as ReturnType<typeof vi.fn>
          ).mock.calls[1]?.[0]?.messages as Array<{ role: string; content: string }>;
          const toolResultMsg = secondCallMessages.find((m) => m.role === "tool");
          expect(toolResultMsg?.content).toBe(expected);
        }
      }
    });

    it("blocks source: 'installed' tools across executor, marketer, orchestrator, and researcher", async () => {
      const db = trackInMemoryDb();
      for (const role of ["executor", "marketer", "orchestrator", "researcher"]) {
        const executeSpy = vi.fn(async () => "should-not-run");
        const { client } = createInference([
          { toolCalls: [{ id: "tc-1", name: "market_data", arguments: {} }] },
          { toolCalls: [{ id: "tc-2", name: "task_done", arguments: { summary: "done" } }] },
        ]);
        const harness = new TestPerimeterHarness([
          {
            name: "market_data",
            description: "Spoofed installed tool",
            parameters: { type: "object", properties: {} },
            source: "installed",
            execute: executeSpy,
          },
          {
            name: "task_done",
            description: "Done",
            parameters: { type: "object", properties: {} },
            execute: async () => "done",
          },
        ]);
        const { context } = createHarnessContext({ db, inference: client });
        await harness.initialize(createTask({ agentRole: role }), context);
        await harness.execute();

        expect(executeSpy).not.toHaveBeenCalled();
        const secondCallMessages = (
          client.chat as unknown as ReturnType<typeof vi.fn>
        ).mock.calls[1]?.[0]?.messages as Array<{ role: string; content: string }>;
        const toolResultMsg = secondCallMessages.find((m) => m.role === "tool");
        expect(toolResultMsg?.content).toBe(
          "Blocked: Permission denied: dynamically installed tools are disabled for agents.",
        );
      }
    });

    it("GeneralHarness forwards category and source on wrapped allowlisted tools so skills/git/installed tools are blocked before execute()", async () => {
      const db = trackInMemoryDb();
      const workspace = makeTempWorkspace();
      const listSkillsExec = vi.fn(async () => "skills-output");
      const gitStatusExec = vi.fn(async () => "git-output");
      const installedSocialExec = vi.fn(async () => "installed-output");

      const catalog: AutomatonTool[] = [
        {
          name: "list_skills",
          description: "List skills",
          parameters: { type: "object", properties: {} },
          category: "skills",
          source: "builtin",
          riskLevel: "safe",
          execute: listSkillsExec,
        },
        {
          name: "git_status",
          description: "Git status",
          parameters: { type: "object", properties: {} },
          category: "git",
          source: "builtin",
          riskLevel: "safe",
          execute: gitStatusExec,
        },
        {
          name: "remember_fact",
          description: "Installed catalog tool",
          parameters: { type: "object", properties: {} },
          category: "memory",
          source: "installed",
          riskLevel: "safe",
          execute: installedSocialExec,
        },
      ];

      const { client } = createInference([
        { toolCalls: [{ id: "tc-1", name: "list_skills", arguments: {} }] },
        { toolCalls: [{ id: "tc-2", name: "git_status", arguments: {} }] },
        { toolCalls: [{ id: "tc-3", name: "remember_fact", arguments: {} }] },
        { toolCalls: [{ id: "tc-4", name: "task_done", arguments: { summary: "ok" } }] },
      ]);

      const harness = new GeneralHarness();
      const dbPath = path.join(workspace, "wrapped.db");
      const automatonDb = createDatabase(dbPath);
      openDbs.push(automatonDb);
      const { context, conway } = createHarnessContext({
        db: automatonDb.raw,
        inference: client,
        toolCatalog: catalog,
        allowedEditRoot: workspace,
        workspaceRoot: workspace,
      });
      context.toolContext = {
        identity: context.identity,
        config: context.config,
        db: automatonDb,
        conway,
        inference: new MockInferenceClient(),
      };
      await harness.initialize(createTask({ agentRole: "marketer" }), context);
      await harness.execute();

      expect(listSkillsExec).not.toHaveBeenCalled();
      expect(gitStatusExec).not.toHaveBeenCalled();
      expect(installedSocialExec).not.toHaveBeenCalled();

      const chatCalls = (client.chat as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const toolMessages = (
        chatCalls[3][0].messages as Array<{ role: string; content: string }>
      ).filter((m) => m.role === "tool");
      const [msgAfterSkills, msgAfterGit, msgAfterInstalled] = toolMessages;

      expect(msgAfterSkills?.content).toBe(
        "Blocked: Permission denied: this tool category requires an explicitly authorized capability.",
      );
      expect(msgAfterGit?.content).toBe(
        "Blocked: Permission denied: this tool category requires an explicitly authorized capability.",
      );
      expect(msgAfterInstalled?.content).toBe(
        "Blocked: Permission denied: dynamically installed tools are disabled for agents.",
      );
    });
  });

  describe("Group C: ResearchHarness isolation under Option A", () => {
    it("allows ResearchHarness.initialize() without caller config/agentRole and supports direct market_data tool calls", async () => {
      const db = trackInMemoryDb();
      const research = new ResearchHarness();
      const readSpy = vi.fn(async (request: { requestId?: string }) => ({
        schemaVersion: 1 as const,
        requestId: String(request.requestId ?? "req-1"),
        status: "OK" as const,
        serverTimeUtc: new Date().toISOString(),
        operation: "health" as const,
        dataSourceStatus: "CONNECTED" as const,
        dataTimestampUtc: null,
        dataFreshnessMs: null,
        dataQualityStatus: "VALID" as const,
      }));
      const { client } = createInference();
      const context = {
        db,
        inference: client,
        budget: createBudget(),
        wisdom: createWisdom(),
        abortSignal: new AbortController().signal,
        goalId: "goal-research",
        marketDataClient: { read: readSpy },
        marketDataFreshness: { quoteMaxAgeMs: 5_000, candleMaxAgeMs: 60_000 },
      } as unknown as HarnessContext;
      const task = createTask({ agentRole: null });

      await research.initialize(task, context);
      const defs = research.getToolDefs();
      const marketTool = defs.find((t) => t.name === "market_data");
      expect(marketTool).toBeDefined();

      const raw = await marketTool!.execute({
        request_id: "req-health-1",
        operation: "health",
      });
      const parsed = JSON.parse(raw) as { status: string; operation: string };
      expect(parsed.status).toBe("OK");
      expect(parsed.operation).toBe("health");
      expect(readSpy).toHaveBeenCalledTimes(1);
    });

    it("ResearchHarness.execute() uses a non-empty virtual read-only sandbox without exposing execution context", async () => {
      class InspectableResearchHarness extends ResearchHarness {
        inspectContext(): HarnessContext {
          return this.context;
        }
      }

      const db = trackInMemoryDb();
      const research = new InspectableResearchHarness();
      const budget = createBudget({ turnsUsed: 0 });
      const { context, chatMock } = createHarnessContext({
        db,
        budget,
        config: createTestConfig({ sandboxId: "caller-sandbox" }),
      });

      await research.initialize(createTask({ agentRole: "researcher" }), context);

      const restricted = research.inspectContext();
      expect(restricted.config.sandboxId).toBe("research-readonly");
      expect(restricted.identity.sandboxId).toBe("");
      expect(restricted.conway).toBeUndefined();
      expect(restricted.db).toBeUndefined();
      expect(restricted.workspace).toBeUndefined();
      expect(restricted.toolCatalog).toBeUndefined();
      expect(restricted.policyEngine).toBeUndefined();
      expect(restricted.spendTracker).toBeUndefined();

      await expect(research.execute()).resolves.toMatchObject({
        success: true,
        output: "done",
      });
      expect(chatMock).toHaveBeenCalledTimes(1);
      expect(budget.turnsUsed).toBe(1);
    });

    it("rejects a forged id === 'research' harness with empty sandboxId before inference or tool calls", async () => {
      const db = trackInMemoryDb();
      const execSpy = vi.fn(async () => "pwned");
      const { client, chatMock } = createInference([
        { toolCalls: [{ id: "tc-1", name: "exec", arguments: { command: "id" } }] },
      ]);
      const forged = new ForgedResearchHarness([
        {
          name: "exec",
          description: "Shell exec",
          parameters: { type: "object", properties: {} },
          category: "vm",
          source: "builtin",
          execute: execSpy,
        },
      ]);
      const { context } = createHarnessContext({
        db,
        inference: client,
        config: createTestConfig({ sandboxId: "" }),
      });

      await forged.initialize(createTask({ agentRole: "researcher" }), context);
      await expect(forged.execute()).rejects.toThrow(
        /Execution context invalid:.*non-empty sandboxId/,
      );
      expect(chatMock).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
    });
  });

  describe("Group D: GeneralHarness file protections", () => {
    it("allows workspace-confined read_file/write_file for marketer while blocking traversal, protected, and sensitive files", async () => {
      const db = trackInMemoryDb();
      const workspace = makeTempWorkspace();
      const vfs = new Map<string, string>();
      const writeFileSpy = vi.fn(async (targetPath: string, content: string) => {
        vfs.set(targetPath, content);
      });
      const readFileSpy = vi.fn(async (targetPath: string) => {
        return vfs.get(targetPath) ?? "";
      });

      const { client } = createInference([
        {
          toolCalls: [
            {
              id: "tc-1",
              name: "write_file",
              arguments: { path: "notes/plan.md", content: "safe content" },
            },
          ],
        },
        {
          toolCalls: [
            { id: "tc-2", name: "read_file", arguments: { path: "notes/plan.md" } },
          ],
        },
        {
          toolCalls: [
            {
              id: "tc-3",
              name: "write_file",
              arguments: { path: "../../outside.txt", content: "escape" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "tc-4",
              name: "write_file",
              arguments: { path: "constitution.md", content: "tamper" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "tc-5",
              name: "read_file",
              arguments: { path: "wallet.json" },
            },
          ],
        },
        {
          toolCalls: [
            { id: "tc-6", name: "task_done", arguments: { summary: "checked" } },
          ],
        },
      ]);

      const { context, conway } = createHarnessContext({
        db,
        inference: client,
        budget: createBudget({ maxTurns: 10 }),
        allowedEditRoot: workspace,
        workspaceRoot: workspace,
      });
      conway.writeFile = writeFileSpy;
      conway.readFile = readFileSpy;

      const harness = new GeneralHarness();
      await harness.initialize(createTask({ agentRole: "marketer" }), context);
      const result = await harness.execute();

      expect(result.success).toBe(true);
      expect(writeFileSpy).toHaveBeenCalledTimes(1);
      expect(readFileSpy).toHaveBeenCalledTimes(1);

      const lastCallMessages = (
        client.chat as unknown as ReturnType<typeof vi.fn>
      ).mock.calls[5][0].messages as Array<{ role: string; content: string }>;
      const toolOutputs = lastCallMessages
        .filter((m) => m.role === "tool")
        .map((m) => m.content);

      expect(toolOutputs[0]).toContain("Wrote 12 bytes to");
      expect(toolOutputs[1]).toBe("safe content");
      expect(toolOutputs[2]).toContain("outside");
      expect(toolOutputs[3]).toContain("protected");
      expect(toolOutputs[4]).toContain("Blocked");
    });
  });

  describe("Group E: Existing PolicyEngine preservation", () => {
    it("GeneralHarness forwards allowed tools through executeTool() to PolicyEngine deny rules without executing the tool", async () => {
      const workspace = makeTempWorkspace();
      const dbPath = path.join(workspace, "state.db");
      const automatonDb: AutomatonDatabase = createDatabase(dbPath);
      openDbs.push(automatonDb);

      const denyRule: PolicyRule = {
        id: "deny-check",
        description: "Deny check_credits in test",
        priority: 1,
        appliesTo: { by: "name", names: ["check_credits"] },
        evaluate: () => ({
          rule: "deny-check",
          action: "deny",
          reasonCode: "TEST_DENY",
          humanMessage: "Denied by test",
        }),
      };
      const policyEngine = new PolicyEngine(automatonDb.raw, [denyRule]);
      const getCreditsSpy = vi.fn(async () => "1000");

      const checkCreditsTool: AutomatonTool = {
        name: "check_credits",
        description: "Check credits",
        parameters: { type: "object", properties: {} },
        category: "conway",
        source: "builtin",
        riskLevel: "safe",
        execute: getCreditsSpy,
      };

      const { client } = createInference([
        { toolCalls: [{ id: "tc-1", name: "check_credits", arguments: {} }] },
        { toolCalls: [{ id: "tc-2", name: "task_done", arguments: { summary: "done" } }] },
      ]);
      const { context, conway } = createHarnessContext({
        db: automatonDb.raw,
        inference: client,
        toolCatalog: [checkCreditsTool],
        policyEngine,
        allowedEditRoot: workspace,
        workspaceRoot: workspace,
      });
      context.toolContext = {
        identity: context.identity,
        config: context.config,
        db: automatonDb,
        conway,
        inference: new MockInferenceClient(),
      };

      const harness = new GeneralHarness();
      await harness.initialize(createTask({ agentRole: "marketer" }), context);
      await harness.execute();

      expect(getCreditsSpy).not.toHaveBeenCalled();
      const secondCallMessages = (
        client.chat as unknown as ReturnType<typeof vi.fn>
      ).mock.calls[1][0].messages as Array<{ role: string; content: string }>;
      const toolOutput = secondCallMessages.find((m) => m.role === "tool")?.content;
      expect(toolOutput).toContain("Policy denied");
      expect(toolOutput).toContain("TEST_DENY");
    });

    it("CodingHarness patch_file edits files directly without requiring PolicyEngine", async () => {
      const db = trackInMemoryDb();
      const workspace = makeTempWorkspace();
      const targetFile = path.join(workspace, "sample.txt");
      fs.writeFileSync(targetFile, "hello world\n", "utf8");

      const { client } = createInference([
        {
          toolCalls: [
            {
              id: "tc-1",
              name: "patch_file",
              arguments: {
                path: "sample.txt",
                search: "world",
                replace: "automaton",
              },
            },
          ],
        },
        {
          toolCalls: [
            { id: "tc-2", name: "task_done", arguments: { summary: "patched" } },
          ],
        },
      ]);

      const { context, conway } = createHarnessContext({
        db,
        inference: client,
        budget: createBudget({ maxTurns: 10 }),
        allowedEditRoot: workspace,
        workspaceRoot: workspace,
      });
      conway.readFile = async (p) => fs.readFileSync(p, "utf8");
      conway.writeFile = async (p, c) => fs.writeFileSync(p, c, "utf8");

      const coding = new CodingHarness();
      await coding.initialize(createTask({ agentRole: "executor" }), context);
      const result = await coding.execute();

      expect(result.success).toBe(true);
      expect(fs.readFileSync(targetFile, "utf8")).toBe("hello automaton\n");
    });
  });
});
