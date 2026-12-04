import { afterEach, describe, expect, it } from "vitest";
import type { AutomatonDatabase } from "../types.js";
import { createDatabase } from "../state/database.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import { readJournalEntries } from "../exnessai-runtime/journal/chain.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";
import type {
  GateState,
  MandatoryGateId,
  ResearchScorecard,
} from "../research-contract/contract.js";
import {
  runReadOnlyResearchCycle,
  type ResearchCycleResult,
  type ResearchCycleRunnerInput,
} from "../research-contract/research-cycle-runner.js";

const ALL_PASS: Record<MandatoryGateId, GateState> = {
  structure: "PASS",
  strategy: "PASS",
  confirmation: "PASS",
  entry: "PASS",
  stopAndRR: "PASS",
  eventRisk: "PASS",
  dataQuality: "PASS",
  conflictTolerance: "PASS",
};

const passingPolicy = {
  evaluate: (tolerance: unknown) => ({
    toleranceStatus: "VALID",
    state: "PASS",
    toleranceValue: tolerance,
  }),
};

const testTolerance = Object.freeze({
  dimension: "test_fixture",
  unit: "test_fixture",
  value: 1,
});

function scorecard(value: number): ResearchScorecard {
  return {
    structure: value,
    strategy: value,
    confirmation: value,
    entry: value,
    stopAndRR: value,
    eventRisk: value,
    dataQuality: value,
  };
}

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consistency: "CONSISTENT",
    environment: "DEMO",
    openPositions: 0,
    pendingEntryOrders: 0,
    ...overrides,
  };
}

type RoleKey =
  | "research.market_scanner"
  | "research.timing"
  | "research.strategy"
  | "research.news_macro"
  | "research.risk_portfolio"
  | "research.master_synth";

interface CandidateSpec {
  readonly candidateId: string;
  readonly instrumentId: "GOLD" | "SILVER" | "EURUSD";
  readonly brokerSymbol: "XAUUSD" | "XAGUSD" | "EURUSD";
  readonly direction: "BUY" | "SELL";
  readonly entryPrice: number;
  readonly stopLoss: number;
  readonly targetPrice: number;
  readonly rewardRisk: number;
  readonly plannedRiskCents: number;
  readonly scores: ResearchScorecard;
  readonly riskVeto?: boolean;
}

function makeBundle(spec: CandidateSpec): Record<string, unknown> {
  const gates = { ...ALL_PASS };
  const evidence = (role: string): string[] => [`${spec.candidateId}:${role}`];

  return {
    "research.market_scanner": {
      role: "research.market_scanner",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      entryPrice: spec.entryPrice,
      dataQualityGate: gates.dataQuality,
      dataQualityScore: spec.scores.dataQuality,
      evidenceIds: evidence("scanner"),
    },
    "research.timing": {
      role: "research.timing",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      structureGate: gates.structure,
      structureScore: spec.scores.structure,
      confirmationGate: gates.confirmation,
      confirmationScore: spec.scores.confirmation,
      entryGate: gates.entry,
      entryScore: spec.scores.entry,
      evidenceIds: evidence("timing"),
    },
    "research.strategy": {
      role: "research.strategy",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      strategyGate: gates.strategy,
      strategyScore: spec.scores.strategy,
      evidenceIds: evidence("strategy"),
    },
    "research.news_macro": {
      role: "research.news_macro",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      eventRiskGate: gates.eventRisk,
      eventRiskScore: spec.scores.eventRisk,
      evidenceIds: evidence("news"),
    },
    "research.risk_portfolio": {
      role: "research.risk_portfolio",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      stopLoss: spec.stopLoss,
      targetPrice: spec.targetPrice,
      rewardRisk: spec.rewardRisk,
      plannedRiskCents: spec.plannedRiskCents,
      stopAndRRGate: spec.riskVeto ? "FAIL" : gates.stopAndRR,
      stopAndRRScore: spec.scores.stopAndRR,
      conflictTolerance: testTolerance,
      conflictObservation: { source: "test" },
      portfolioVerification: "BROKER_VERIFIED",
      veto: spec.riskVeto ?? false,
      vetoReason: spec.riskVeto ? "INDEPENDENT_RISK_VETO" : null,
      evidenceIds: evidence("risk"),
    },
    "research.master_synth": {
      role: "research.master_synth",
      candidateId: spec.candidateId,
      instrumentId: spec.instrumentId,
      brokerSymbol: spec.brokerSymbol,
      direction: spec.direction,
      synthesisConfirmed: true,
      evidenceIds: evidence("synth"),
    },
  };
}

const goldSpec: CandidateSpec = {
  candidateId: "gold-1",
  instrumentId: "GOLD",
  brokerSymbol: "XAUUSD",
  direction: "BUY",
  entryPrice: 2000,
  stopLoss: 1990,
  targetPrice: 2030,
  rewardRisk: 3,
  plannedRiskCents: 100,
  scores: scorecard(4),
};

const silverSpec: CandidateSpec = {
  candidateId: "silver-1",
  instrumentId: "SILVER",
  brokerSymbol: "XAGUSD",
  direction: "BUY",
  entryPrice: 25,
  stopLoss: 24,
  targetPrice: 28,
  rewardRisk: 3,
  plannedRiskCents: 150,
  scores: scorecard(3),
};

const euroSpec: CandidateSpec = {
  candidateId: "eur-1",
  instrumentId: "EURUSD",
  brokerSymbol: "EURUSD",
  direction: "SELL",
  entryPrice: 1.1,
  stopLoss: 1.11,
  targetPrice: 1.08,
  rewardRisk: 2,
  plannedRiskCents: 200,
  scores: scorecard(2),
};

const databases: AutomatonDatabase[] = [];
const stores: FenceStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed by the test
    }
  }
  for (const db of databases.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test
    }
  }
});

function newDb(): AutomatonDatabase {
  const db = createDatabase(":memory:");
  databases.push(db);
  return db;
}

function newStore(): FenceStore {
  const store = openFenceStore(":memory:");
  stores.push(store);
  return store;
}

function runCycle(overrides: Partial<ResearchCycleRunnerInput> = {}): ResearchCycleResult {
  return runReadOnlyResearchCycle({
    bundles: [makeBundle(goldSpec)],
    observation: observation(),
    conflictTolerancePolicy: passingPolicy,
    runId: "cycle-default",
    ...overrides,
  });
}

function count(db: AutomatonDatabase, sql: string): number {
  const row = db.raw.prepare(sql).get() as { c: number };
  return row.c;
}

function eventCounts(db: AutomatonDatabase): Record<string, number> {
  const rows = db.raw
    .prepare("SELECT type, COUNT(*) AS c FROM event_stream GROUP BY type")
    .all() as Array<{ type: string; c: number }>;
  return Object.fromEntries(rows.map((row) => [row.type, row.c]));
}

describe("ExnessAI Phase 4B read-only research cycle runner", () => {
  it("runs a full REVIEW_ONLY cycle, persists four memory domains, and verifies the journal", () => {
    const db = newDb();
    const store = newStore();
    const result = runCycle({
      bundles: [
        makeBundle(goldSpec),
        makeBundle(silverSpec),
        makeBundle(euroSpec),
      ],
      db: db.raw,
      journalStore: store,
      runId: "cycle-full",
      clockMs: 1_700_000_000_000,
    });

    expect(result.reviewStatus).toBe("RECOMMEND_REVIEW");
    expect(result.decision.decision).toBe("REVIEW_ONLY");
    expect(result.summary.candidateId).toBe("gold-1");
    expect(result.summary.brokerSymbol).toBe("XAUUSD");
    expect(result.summary.direction).toBe("BUY");
    expect(result.summary.authorizesExecution).toBe(false);
    expect(result.summary.executionPermitted).toBe(false);
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.executionPermitted).toBe(false);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
    expect(result.failClosed).toBe(false);

    expect(result.rankedCandidates.map((candidate) => candidate.brokerSymbol))
      .toEqual(["XAUUSD", "XAGUSD", "EURUSD"]);
    expect(result.rankedCandidates.map((candidate) => candidate.tier))
      .toEqual(["WATCHLIST", "WATCHLIST", "WATCHLIST"]);

    expect(result.memoryErrors).toEqual([]);
    expect(result.memoryIds.marketKnowledgeId).not.toBeNull();
    expect(result.memoryIds.marketEventId).not.toBeNull();
    expect(result.memoryIds.strategySemanticId).not.toBeNull();
    expect(result.memoryIds.strategyProcedureId).not.toBeNull();
    expect(result.memoryIds.tradeEpisodicId).not.toBeNull();
    expect(result.memoryIds.tradeEventId).not.toBeNull();
    expect(result.memoryIds.operationalKnowledgeId).not.toBeNull();
    expect(result.memoryIds.operationalEventId).toBeNull();

    expect(count(db, "SELECT COUNT(*) AS c FROM knowledge_store WHERE category = 'market'"))
      .toBe(1);
    expect(count(db, "SELECT COUNT(*) AS c FROM knowledge_store WHERE category = 'operational'"))
      .toBe(1);
    expect(count(db, "SELECT COUNT(*) AS c FROM semantic_memory WHERE category = 'domain'"))
      .toBe(1);
    expect(count(db, "SELECT COUNT(*) AS c FROM procedural_memory WHERE name LIKE 'research-cycle:%'"))
      .toBe(1);
    expect(count(db, "SELECT COUNT(*) AS c FROM episodic_memory WHERE classification = 'strategic'"))
      .toBe(1);

    const procedure = db.raw
      .prepare("SELECT success_count AS successCount, failure_count AS failureCount FROM procedural_memory WHERE name = ?")
      .get("research-cycle:cycle-full") as { successCount: number; failureCount: number };
    expect(procedure).toEqual({ successCount: 1, failureCount: 0 });

    const events = eventCounts(db);
    expect(events.market_signal).toBe(1);
    expect(events.action).toBe(1);
    expect(events.error).toBeUndefined();

    expect(result.journalError).toBeNull();
    expect(result.journalEntry?.seq).toBe(2);
    expect(result.journalEntry?.type).toBe("OPERATION_COMPLETED");

    const verification = verifyJournal(store);
    expect(verification.state).toBe("VERIFIED");
    expect(verification.entries).toBe(2);
    expect(verification.headSeq).toBe(2);

    const entries = readJournalEntries(store);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.type).toBe("COORDINATOR_TERM_STARTED");
    expect(entries[1]?.type).toBe("OPERATION_COMPLETED");

    const detail = JSON.parse(entries[1]!.detail) as Record<string, unknown>;
    expect(detail.authorizesExecution).toBe(false);
    expect(detail.executionPermitted).toBe(false);
    expect(detail.authorization).toBe("NOT_ISSUED");
  });

  it("records an operational error and never authorizes on an independent risk veto", () => {
    const db = newDb();
    const result = runCycle({
      bundles: [makeBundle({
        ...goldSpec,
        candidateId: "veto-1",
        riskVeto: true,
      })],
      db: db.raw,
      runId: "cycle-veto",
      clockMs: 1_700_000_000_000,
    });

    expect(result.decision.decision).toBe("NO_SELECTION");
    expect(result.summary.candidateId).toBeNull();
    expect(result.rankedCandidates).toHaveLength(0);
    expect(result.rejectionCodes).toContain("SPECIALIST_RISK_VETO");
    expect(result.failClosed).toBe(true);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.executionPermitted).toBe(false);

    expect(result.memoryIds.operationalKnowledgeId).not.toBeNull();
    expect(result.memoryIds.operationalEventId).not.toBeNull();
    expect(count(db, "SELECT COUNT(*) AS c FROM knowledge_store WHERE category = 'operational'"))
      .toBe(1);

    const events = eventCounts(db);
    expect(events.market_signal).toBe(1);
    expect(events.action).toBe(1);
    expect(events.error).toBe(1);
  });

  it("records an operational error and never authorizes when the account is blocked", () => {
    const db = newDb();
    const result = runCycle({
      observation: observation({ openPositions: 1 }),
      db: db.raw,
      runId: "cycle-blocked",
      clockMs: 1_700_000_000_000,
    });

    expect(result.decision.decision).toBe("BLOCKED");
    expect(result.decision.reasons).toContain("POSITION_LIMIT_REACHED");
    expect(result.failClosed).toBe(true);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.executionPermitted).toBe(false);

    expect(result.memoryIds.operationalKnowledgeId).not.toBeNull();
    expect(result.memoryIds.operationalEventId).not.toBeNull();

    const events = eventCounts(db);
    expect(events.error).toBe(1);
  });

  it("fails closed on an unbounded bundle without authorizing execution", () => {
    const bundle = makeBundle(goldSpec);
    (bundle["research.timing"] as Record<string, unknown>).evidenceIds = [
      "x".repeat(2_001),
    ];

    const result = runCycle({
      bundles: [bundle],
      runId: "cycle-unbounded",
    });

    expect(result.failClosed).toBe(true);
    expect(result.decision.decision).toBe("BLOCKED");
    expect(result.rankedCandidates).toHaveLength(0);
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.executionPermitted).toBe(false);
  });

  it("reports a journal fail-closed error instead of throwing or authorizing", () => {
    const store = newStore();
    store.markReadOnly();

    const result = runCycle({
      journalStore: store,
      runId: "cycle-journal-closed",
      clockMs: 1_700_000_000_000,
    });

    expect(result.journalEntry).toBeNull();
    expect(result.journalError).toMatch(/read-only|quarantine/i);
    expect(result.decision.decision).toBe("REVIEW_ONLY");
    expect(result.authorizesExecution).toBe(false);
    expect(result.executionPermitted).toBe(false);
    expect(result.decision.authorizesExecution).toBe(false);
    expect(result.decision.executionPermitted).toBe(false);
  });
});
