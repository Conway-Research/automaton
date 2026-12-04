/**
 * Phase 4B read-only research cycle runner.
 *
 * This module composes the existing Phase 3B specialist pipeline with the
 * coordinator binders and optional memory/journal persistence. It performs no
 * broker connection and issues no execution authority. Every returned object
 * carries `authorizesExecution: false` and `executionPermitted: false`.
 *
 * The caller supplies untrusted candidate bundles. Bundles and the declared
 * account observation are bounded before evaluation; any malformed, unbounded,
 * or missing input is forced through the coordinator's fail-closed path.
 */

import type BetterSqlite3 from "better-sqlite3";
import { evaluateCandidateDecision } from "../exnessai-coordinator/decision.js";
import type { CandidateDecision } from "../exnessai-coordinator/types.js";
import { KnowledgeStore } from "../memory/knowledge-store.js";
import { EventStream, estimateTokens } from "../memory/event-stream.js";
import { EpisodicMemoryManager } from "../memory/episodic.js";
import { ProceduralMemoryManager } from "../memory/procedural.js";
import { SemanticMemoryManager } from "../memory/semantic.js";
import type { FenceStore } from "../exnessai-runtime/fence/store.js";
import {
  appendJournalEntry,
  readJournalHead,
  type JournalEntry,
} from "../exnessai-runtime/journal/chain.js";
import { generateChainId } from "../exnessai-runtime/journal/chain-id.js";
import type {
  ConflictTolerancePolicy,
  ScoredCandidate,
} from "./contract.js";
import {
  buildSpecialistEvidenceJournalRecord,
  formatSpecialistDecisionSummary,
  runSpecialistPipeline,
  type SpecialistDecisionSummary,
  type SpecialistPipelineResult,
} from "./specialist-pipeline.js";
import { isBoundedJsonShape } from "./validation.js";

export interface ResearchCycleRunnerInput {
  /** Untrusted specialist bundles. Each must be a bounded JSON shape. */
  readonly bundles: readonly unknown[];
  /** Untrusted declared account observation, validated by the coordinator. */
  readonly observation: unknown;
  /** Test/policy seam used by the existing specialist pipeline. */
  readonly conflictTolerancePolicy?: ConflictTolerancePolicy | null;
  readonly runId?: string;
  /** Optional application database used only for memory persistence. */
  readonly db?: BetterSqlite3.Database;
  /** Optional hash-chained journal store. */
  readonly journalStore?: FenceStore;
  readonly clockMs?: number;
  readonly agentAddress?: string;
  readonly sessionId?: string;
  readonly journalActor?: string;
  readonly journalSubject?: string;
}

export interface ResearchCycleMemoryIds {
  readonly marketKnowledgeId: string | null;
  readonly marketEventId: string | null;
  readonly strategySemanticId: string | null;
  readonly strategyProcedureId: string | null;
  readonly tradeEpisodicId: string | null;
  readonly tradeEventId: string | null;
  readonly operationalKnowledgeId: string | null;
  readonly operationalEventId: string | null;
}

export type ResearchCycleDecision = CandidateDecision & {
  readonly executionPermitted: false;
};

export type ResearchCycleSummary = SpecialistDecisionSummary & {
  readonly executionPermitted: false;
};

export interface ResearchCycleResult {
  readonly runId: string;
  readonly decision: ResearchCycleDecision;
  readonly summary: ResearchCycleSummary;
  readonly rankedCandidates: readonly ScoredCandidate[];
  readonly reviewStatus: SpecialistPipelineResult["reviewStatus"];
  readonly reasonCodes: readonly string[];
  readonly rejectionCodes: readonly string[];
  readonly memoryIds: ResearchCycleMemoryIds;
  readonly memoryErrors: readonly string[];
  readonly journalEntry: JournalEntry | null;
  readonly journalError: string | null;
  readonly failClosed: boolean;
  readonly authorizesExecution: false;
  readonly executionPermitted: false;
}

const DEFAULT_AGENT_ADDRESS = "research.cycle.runner";
const DEFAULT_JOURNAL_ACTOR = "research.cycle.runner";
const MAX_IDENTIFIER_LENGTH = 2_000;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

function boundedIdentifier(value: unknown, fallback: string): string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_IDENTIFIER_LENGTH
    ? value
    : fallback;
}

function boundedClock(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Date.now();
}

function decisionCandidateId(
  pipelineResult: SpecialistPipelineResult,
): string {
  return pipelineResult.selected?.candidateId
    ?? pipelineResult.runResult.candidates[0]?.candidateId
    ?? pipelineResult.assemblies.find((assembly) => assembly.candidateId !== null)?.candidateId
    ?? "unknown";
}

interface MemorySnapshotInput {
  readonly runId: string;
  readonly decision: ResearchCycleDecision;
  readonly summary: ResearchCycleSummary;
  readonly rankedCandidates: readonly ScoredCandidate[];
  readonly reviewStatus: SpecialistPipelineResult["reviewStatus"];
  readonly reasonCodes: readonly string[];
  readonly rejectionCodes: readonly string[];
}

function buildMemorySnapshot(input: MemorySnapshotInput): Record<string, unknown> {
  return {
    runId: input.runId,
    decision: input.decision.decision,
    reviewStatus: input.reviewStatus,
    candidateId: input.summary.candidateId,
    brokerSymbol: input.summary.brokerSymbol,
    direction: input.summary.direction,
    entryPrice: input.summary.entryPrice,
    stopLoss: input.summary.stopLoss,
    targetPrice: input.summary.targetPrice,
    rewardRisk: input.summary.rewardRisk,
    totalScore: input.summary.totalScore,
    evidenceIds: [...input.summary.evidenceIds],
    reasonCodes: [...input.reasonCodes],
    rejectionCodes: [...input.rejectionCodes],
    rankedCandidates: input.rankedCandidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      instrumentId: candidate.instrumentId,
      brokerSymbol: candidate.brokerSymbol,
      direction: candidate.direction,
      totalScore: candidate.totalScore,
      tier: candidate.tier,
    })),
    authorizesExecution: false as const,
    executionPermitted: false as const,
    authorization: "NOT_ISSUED" as const,
  };
}

function boundedSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  if (isBoundedJsonShape(snapshot)) return snapshot;
  return {
    runId: String(snapshot.runId ?? "unknown").slice(0, MAX_IDENTIFIER_LENGTH),
    decision: typeof snapshot.decision === "string" ? snapshot.decision : "BLOCKED",
    authorizesExecution: false as const,
    executionPermitted: false as const,
    authorization: "NOT_ISSUED" as const,
  };
}

function writeMemory(
  db: BetterSqlite3.Database,
  input: MemorySnapshotInput,
  agentAddress: string,
  sessionId: string,
  clockMs: number,
): { ids: ResearchCycleMemoryIds; errors: readonly string[] } {
  const knowledge = new KnowledgeStore(db);
  const events = new EventStream(db);
  const semantic = new SemanticMemoryManager(db);
  const procedural = new ProceduralMemoryManager(db);
  const episodic = new EpisodicMemoryManager(db);

  const errors: string[] = [];
  const snapshot = boundedSnapshot(buildMemorySnapshot(input));
  const content = JSON.stringify(snapshot);
  const tokenCount = estimateTokens(content);
  const verifiedAt = new Date(clockMs).toISOString();
  const runKey = input.runId.slice(0, MAX_IDENTIFIER_LENGTH);
  const procedureName = `research-cycle:${runKey}`;

  let marketKnowledgeId: string | null = null;
  let marketEventId: string | null = null;
  let strategySemanticId: string | null = null;
  let strategyProcedureId: string | null = null;
  let tradeEpisodicId: string | null = null;
  let tradeEventId: string | null = null;
  let operationalKnowledgeId: string | null = null;
  let operationalEventId: string | null = null;

  // Market memory.
  try {
    marketKnowledgeId = knowledge.add({
      category: "market",
      key: `research-cycle:${runKey}:market`,
      content,
      source: agentAddress,
      confidence: 0.5,
      lastVerified: verifiedAt,
      tokenCount,
      expiresAt: null,
    });
  } catch (error) {
    errors.push(`market.knowledge:${describeError(error)}`);
  }

  try {
    marketEventId = events.append({
      type: "market_signal",
      agentAddress,
      goalId: null,
      taskId: null,
      content,
      tokenCount: 0,
      compactedTo: null,
    });
  } catch (error) {
    errors.push(`market.event:${describeError(error)}`);
  }

  // Strategy memory.
  try {
    strategySemanticId = semantic.store({
      category: "domain",
      key: `research-strategy:${runKey}`,
      value: content,
      confidence: 0.5,
      source: agentAddress,
      embeddingKey: null,
    });
  } catch (error) {
    errors.push(`strategy.semantic:${describeError(error)}`);
  }

  try {
    strategyProcedureId = procedural.save({
      name: procedureName,
      description: "Read-only research cycle: assemble, rank, bind, record.",
      steps: [
        {
          order: 1,
          description: "Assemble bounded specialist reports for approved instruments.",
          tool: null,
          argsTemplate: null,
          expectedOutcome: "Candidate assemblies with fail-closed reason codes.",
          onFailure: "Reject the candidate and record an operational error.",
        },
        {
          order: 2,
          description: "Rank survivors and bind the coordinator decision.",
          tool: null,
          argsTemplate: null,
          expectedOutcome: "A non-authorizing decision summary.",
          onFailure: "Return NO_SELECTION/BLOCKED with authorizesExecution false.",
        },
      ],
    });
    procedural.recordOutcome(procedureName, input.decision.decision === "REVIEW_ONLY");
  } catch (error) {
    errors.push(`strategy.procedural:${describeError(error)}`);
  }

  // Trade memory.
  const tradeSummary = input.summary.candidateId !== null
    ? `${input.summary.brokerSymbol ?? "unknown"} ${input.summary.direction ?? "unknown"} ${input.decision.decision}`
    : `No selected trade candidate (${input.decision.decision})`;

  try {
    tradeEpisodicId = episodic.record({
      sessionId,
      eventType: "research_cycle_trade_candidate",
      summary: tradeSummary,
      detail: content,
      outcome: input.decision.decision === "REVIEW_ONLY"
        ? "success"
        : input.decision.decision === "BLOCKED"
          ? "failure"
          : "neutral",
      importance: 0.7,
      embeddingKey: null,
      classification: "strategic",
    });
  } catch (error) {
    errors.push(`trade.episodic:${describeError(error)}`);
  }

  try {
    tradeEventId = events.append({
      type: "action",
      agentAddress,
      goalId: null,
      taskId: null,
      content,
      tokenCount: 0,
      compactedTo: null,
    });
  } catch (error) {
    errors.push(`trade.event:${describeError(error)}`);
  }

  // Operational memory records every cycle. The event stream records an
  // operational error only when the cycle is blocked, vetoed, missing data, or
  // otherwise did not produce a review-only selection.
  const operationalRequired = input.decision.decision !== "REVIEW_ONLY"
    || input.summary.candidateId === null
    || input.rejectionCodes.length > 0;

  const operationalSnapshot = boundedSnapshot({
    ...snapshot,
    operational: {
      required: operationalRequired,
      reasons: [...input.decision.reasons],
      rejectionCodes: [...input.rejectionCodes],
    },
    authorizesExecution: false,
    executionPermitted: false,
    authorization: "NOT_ISSUED",
  });
  const operationalContent = JSON.stringify(operationalSnapshot);

  try {
    operationalKnowledgeId = knowledge.add({
      category: "operational",
      key: `research-cycle:${runKey}:operational`,
      content: operationalContent,
      source: agentAddress,
      confidence: 0.5,
      lastVerified: verifiedAt,
      tokenCount: estimateTokens(operationalContent),
      expiresAt: null,
    });
  } catch (error) {
    errors.push(`operational.knowledge:${describeError(error)}`);
  }

  if (operationalRequired) {
    try {
      operationalEventId = events.append({
        type: "error",
        agentAddress,
        goalId: null,
        taskId: null,
        content: operationalContent,
        tokenCount: 0,
        compactedTo: null,
      });
    } catch (error) {
      errors.push(`operational.event:${describeError(error)}`);
    }
  }

  return {
    ids: Object.freeze({
      marketKnowledgeId,
      marketEventId,
      strategySemanticId,
      strategyProcedureId,
      tradeEpisodicId,
      tradeEventId,
      operationalKnowledgeId,
      operationalEventId,
    }),
    errors: Object.freeze([...errors]),
  };
}

interface JournalResult {
  readonly entry: JournalEntry | null;
  readonly error: string | null;
}

function appendCycleJournal(
  store: FenceStore,
  pipelineResult: SpecialistPipelineResult,
  decision: ResearchCycleDecision,
  summary: ResearchCycleSummary,
  clockMs: number,
  actor: string,
  subject: string,
): JournalResult {
  try {
    let head = readJournalHead(store);

    // A brand-new journal must begin with the coordinator genesis row. If this
    // fails (quarantine, tamper, schema), the fault is reported, not swallowed.
    if (head.seq === 0) {
      appendJournalEntry(store, {
        atUtc: clockMs,
        type: "COORDINATOR_TERM_STARTED",
        subject: "research.cycle.runner",
        detail: {
          chainId: generateChainId(1, clockMs),
          epoch: 1,
          previousEpoch: null,
          previousInstanceId: null,
        },
      });
      head = readJournalHead(store);
    }

    const evidenceRecord = buildSpecialistEvidenceJournalRecord({
      result: pipelineResult,
      seq: head.seq + 1,
      prevHash: head.headHash,
      clockMs,
      kind: "RESEARCH_CYCLE_RUN",
      actor,
    });

    const detail = {
      runId: pipelineResult.runId,
      decision: decision.decision,
      reviewStatus: pipelineResult.reviewStatus,
      candidateId: summary.candidateId,
      brokerSymbol: summary.brokerSymbol,
      direction: summary.direction,
      totalScore: summary.totalScore,
      evidenceIds: [...summary.evidenceIds],
      reasonCodes: [...summary.reasonCodes],
      rejectionCodes: [...summary.rejectionCodes],
      evidenceRecord,
      authorizesExecution: false as const,
      executionPermitted: false as const,
      authorization: "NOT_ISSUED" as const,
    };

    const safeDetail = isBoundedJsonShape(detail)
      ? detail
      : {
        runId: pipelineResult.runId.slice(0, MAX_IDENTIFIER_LENGTH),
        decision: decision.decision,
        authorizesExecution: false as const,
        executionPermitted: false as const,
        authorization: "NOT_ISSUED" as const,
      };

    const entry = appendJournalEntry(store, {
      atUtc: clockMs,
      type: "OPERATION_COMPLETED",
      subject,
      detail: safeDetail,
    });

    return { entry, error: null };
  } catch (error) {
    return { entry: null, error: describeError(error) };
  }
}

/**
 * Run one read-only research cycle.
 *
 * The function never throws for malformed candidate input, memory failures, or
 * journal fail-closed conditions. It returns a typed, non-authorizing result.
 */
export function runReadOnlyResearchCycle(
  input: ResearchCycleRunnerInput,
): ResearchCycleResult {
  const rawBundles = input?.bundles;
  const bundlesBounded = Array.isArray(rawBundles)
    && rawBundles.every((bundle) => isBoundedJsonShape(bundle));
  const observationBounded = isBoundedJsonShape(input?.observation);
  const failClosedInput = !bundlesBounded || !observationBounded;

  const bundles: readonly unknown[] = failClosedInput ? [] : rawBundles!;
  const observation = failClosedInput ? undefined : input.observation;
  const conflictTolerancePolicy = failClosedInput
    ? null
    : (input?.conflictTolerancePolicy ?? null);

  const pipelineResult = runSpecialistPipeline(bundles, {
    conflictTolerancePolicy,
    observation,
    runId: input?.runId,
  });

  const coordinatorDecision = evaluateCandidateDecision({
    candidateId: decisionCandidateId(pipelineResult),
    reviewStatus: pipelineResult.reviewStatus,
    observation,
  });

  // Force the non-authorizing fields even if an upstream binder changes.
  const decision: ResearchCycleDecision = Object.freeze({
    ...coordinatorDecision,
    authorizesExecution: false as const,
    executionPermitted: false as const,
  });
  const summary: ResearchCycleSummary = Object.freeze({
    ...formatSpecialistDecisionSummary(pipelineResult),
    authorizesExecution: false as const,
    executionPermitted: false as const,
  });

  const rankedCandidates = pipelineResult.runResult.candidates;
  const clockMs = boundedClock(input?.clockMs);
  const agentAddress = boundedIdentifier(input?.agentAddress, DEFAULT_AGENT_ADDRESS);
  const sessionId = boundedIdentifier(input?.sessionId, pipelineResult.runId);

  const memory = input?.db !== undefined
    ? writeMemory(
      input.db,
      {
        runId: pipelineResult.runId,
        decision,
        summary,
        rankedCandidates,
        reviewStatus: pipelineResult.reviewStatus,
        reasonCodes: pipelineResult.reasonCodes,
        rejectionCodes: pipelineResult.rejectionCodes,
      },
      agentAddress,
      sessionId,
      clockMs,
    )
    : {
      ids: Object.freeze({
        marketKnowledgeId: null,
        marketEventId: null,
        strategySemanticId: null,
        strategyProcedureId: null,
        tradeEpisodicId: null,
        tradeEventId: null,
        operationalKnowledgeId: null,
        operationalEventId: null,
      }),
      errors: Object.freeze([] as string[]),
    };

  const journalSubject = boundedIdentifier(
    input?.journalSubject,
    `research-cycle:${pipelineResult.runId}`.slice(0, MAX_IDENTIFIER_LENGTH),
  );
  const journalActor = boundedIdentifier(input?.journalActor, DEFAULT_JOURNAL_ACTOR);
  const journal = input?.journalStore !== undefined
    ? appendCycleJournal(
      input.journalStore,
      pipelineResult,
      decision,
      summary,
      clockMs,
      journalActor,
      journalSubject,
    )
    : { entry: null, error: null };

  return Object.freeze({
    runId: pipelineResult.runId,
    decision,
    summary,
    rankedCandidates,
    reviewStatus: pipelineResult.reviewStatus,
    reasonCodes: Object.freeze([...pipelineResult.reasonCodes]),
    rejectionCodes: Object.freeze([...pipelineResult.rejectionCodes]),
    memoryIds: memory.ids,
    memoryErrors: memory.errors,
    journalEntry: journal.entry,
    journalError: journal.error,
    failClosed: failClosedInput
      || coordinatorDecision.decision !== "REVIEW_ONLY"
      || pipelineResult.selected === null,
    authorizesExecution: false as const,
    executionPermitted: false as const,
  });
}
