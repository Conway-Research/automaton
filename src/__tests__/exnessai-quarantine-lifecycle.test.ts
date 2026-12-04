import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { beginCoordinatorTerm, readCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import {
  admitOperation,
  completeOperation,
  markIndeterminate,
  readIdempotencyRecord,
} from "../exnessai-runtime/fence/idempotency.js";
import { grantLease, readLease, revokeServiceLeases } from "../exnessai-runtime/fence/lease.js";
import { readReplayHighWater, recordCommandSequence } from "../exnessai-runtime/fence/replay.js";
import {
  readQuarantineState,
  verifyOrQuarantineJournal,
} from "../exnessai-runtime/journal/a7-trust.js";
import {
  appendJournalEntry,
  initializeJournalChain,
  readJournalChainId,
} from "../exnessai-runtime/journal/chain.js";
import {
  createJournalQuarantineService,
  resolvePhysicalFileIdentity,
  samePhysicalFile,
  type JournalQuarantineService,
  type QuarantineAlertEvent,
} from "../exnessai-runtime/journal/quarantine-service.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";
import {
  readGatewayLatch,
  submitProtectedOrder,
  triggerEmergencyLatch,
  type BrokerTransport,
} from "../exnessai-runtime/gateway.js";

const dirs: string[] = [];
const stores: FenceStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed by a restart test.
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newStore(prefix = "exnessai-d4-"): { store: FenceStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  stores.push(store);
  beginCoordinatorTerm(store, "coordinator-d4-test", 1_000_000);
  return { store, dir };
}

function tamperJournal(store: FenceStore): void {
  store.db
    .prepare("UPDATE journal_entry SET detail = '{\"tampered\":true}' WHERE seq = 1")
    .run();
}

function journalEntryCount(store: FenceStore): number {
  return (store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry").get() as { n: number }).n;
}

function grantTestLease(store: FenceStore) {
  return grantLease(store, {
    serviceId: "worker-a",
    coordinatorInstanceId: "coordinator-d4-test",
    coordinatorEpoch: 1,
    nowUtc: 1_001_000,
    ttlMs: 60_000,
    maxLeaseMs: 60_000,
  });
}

function admitTestOperation(store: FenceStore, idempotencyKey = "op-key-1") {
  return admitOperation(store, {
    serviceId: "exnessai-gw",
    idempotencyKey,
    operation: "health",
    payloadDigest: "0".repeat(64),
    handlerClass: "READ_ONLY_REPEATABLE",
    nowUtc: 1_001_000,
    retryAfterMs: 30_000,
  });
}

function transportSpy(): {
  readonly transport: BrokerTransport;
  readonly checkCalls: () => number;
  readonly sendCalls: () => number;
} {
  let checks = 0;
  let sends = 0;
  return {
    transport: {
      orderCheck: async (req) => {
        checks += 1;
        return { retcode: 0, slConfirmedDecimal: req.slDecimal };
      },
      orderSend: async () => {
        sends += 1;
        return { retcode: 10009, ticket: "TKT-D4-UNEXPECTED" };
      },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    },
    checkCalls: () => checks,
    sendCalls: () => sends,
  };
}

const baseSubmission = {
  serviceId: "exnessai-gw",
  idempotencyKey: "ord-d4-001",
  isDemoAccount: true,
  openPositionsCount: 0,
  nowUtc: 1_001_000,
  economics: {
    symbol: "XAUUSD",
    direction: "BUY" as const,
    volumeLotsDecimal: "0.01",
    volumeMinDecimal: "0.01",
    volumeStepDecimal: "0.01",
    entryPriceDecimal: "2650.00",
    stopLossDecimal: "2649.00",
    takeProfitDecimal: "2652.00",
    bidDecimal: "2649.90",
    askDecimal: "2650.00",
    tickSizeDecimal: "0.01",
    tickValueUsdDecimal: "1.000000",
    contractSizeDecimal: "100",
    roundTurnCommissionUsdDecimal: "0.070000",
    slippageAllowanceUsdDecimal: "0.030000",
    swapUsdDecimal: "0.000000",
    quoteTimestampMs: 1_000_000,
    nowMs: 1_001_000,
    fxConversion: { kind: "IDENTITY" as const },
  },
};

/**
 * Test-scoped trust injection. The production default remains the frozen
 * `RISK_POLICY_TRUST` with `executionPermitted: false`.
 */
const TEST_TRUST = Object.freeze({
  executionPermitted: true,
  productionExecutionGateway: false,
});

function submitWithTestTrust(
  store: FenceStore,
  transport: BrokerTransport,
  input: Parameters<typeof submitProtectedOrder>[2],
  onAlert?: Parameters<typeof submitProtectedOrder>[3],
  quarantineService?: Parameters<typeof submitProtectedOrder>[4],
) {
  return submitProtectedOrder(store, transport, input, onAlert, quarantineService, TEST_TRUST);
}

describe("D4 journal quarantine lifecycle and gateway isolation", () => {
  it("leaves a valid journal unquarantined", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });

    const result = service.check();
    expect(result.ok).toBe(true);
    expect(service.inspect().status).toBe("CLEAR");
    expect(existsSync(join(dir, "journal.corrupt"))).toBe(false);
  });

  it("activates quarantine on an invalid journal and persists explicit state", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    tamperJournal(store);

    const result = service.check();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state.status).toBe("QUARANTINED");
      expect(String(result.cause)).toMatch(/JOURNAL_CORRUPT/);
    }
    expect(readQuarantineState(store).status).toBe("QUARANTINED");
    expect(readQuarantineState(store).alertCode).toBe("ALERT_JOURNAL_QUARANTINED");
  });

  it("captures adjacent evidence and an evidence digest", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    tamperJournal(store);

    expect(service.check().ok).toBe(false);
    const state = service.inspect();
    expect(state.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);

    const evidence = service.evidence();
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence[0]!.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence[0]!.observedJson).toContain("\"seq\":1");
  });

  it("fails safely when the forensic snapshot cannot be written", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "missing-parent", "journal.corrupt"),
    });
    tamperJournal(store);

    const result = service.check();
    expect(result.ok).toBe(false);
    expect(service.inspect().status).toBe("QUARANTINED");
    expect(service.evidence().length).toBeGreaterThan(0);
    expect(existsSync(join(dir, "missing-parent", "journal.corrupt"))).toBe(false);
  });

  it("invokes an injected alert sink with a non-delivery descriptor", () => {
    const { store, dir } = newStore();
    const alerts: QuarantineAlertEvent[] = [];
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
      alertSink: {
        notify: (event) => {
          alerts.push(event);
        },
      },
    });
    tamperJournal(store);

    const result = service.check();
    expect(result.ok).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      alertCode: "ALERT_JOURNAL_QUARANTINED",
      delivery: "PENDING_UNAVAILABLE",
    });
    expect(alerts[0]!.quarantineEventId).toMatch(/^QRN-/);
    expect(alerts[0]!.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(alerts[0]!.chainId).toBe(readJournalChainId(store));
    expect(alerts[0]!.reason).toMatch(/JOURNAL_CORRUPT/);
  });

  it("does not erase quarantine evidence when the alert sink throws", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
      alertSink: {
        notify: () => {
          throw new Error("alert transport unavailable");
        },
      },
    });
    tamperJournal(store);

    expect(() => service.check()).not.toThrow();
    expect(service.inspect().status).toBe("QUARANTINED");
    expect(service.evidence().length).toBeGreaterThan(0);
  });

  it("rejects a protected submission after an existing quarantine", async () => {
    const { store, dir } = newStore();
    tamperJournal(store);
    expect(() =>
      verifyOrQuarantineJournal(store, join(dir, "journal.corrupt")),
    ).toThrow(/JOURNAL_CORRUPT/);

    const spy = transportSpy();
    const result = await submitWithTestTrust(store, spy.transport, baseSubmission);
    expect(result).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "JOURNAL_QUARANTINED",
    });
    expect(result.latch.status).toBe("LOCKED");
    expect(result.latch.entriesBlocked).toBe(true);
    expect(spy.checkCalls()).toBe(0);
    expect(spy.sendCalls()).toBe(0);
  });

  it("detects journal corruption before protected submission without a pre-existing quarantine row", async () => {
    const { store } = newStore();
    tamperJournal(store);
    expect(readQuarantineState(store).status).toBe("CLEAR");

    const spy = transportSpy();
    const result = await submitWithTestTrust(store, spy.transport, baseSubmission);
    expect(result).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "JOURNAL_QUARANTINED",
    });
    expect(spy.checkCalls()).toBe(0);
    expect(spy.sendCalls()).toBe(0);
    expect(readQuarantineState(store).status).toBe("QUARANTINED");
    expect(existsSync(`${store.path}.journal.corrupt`)).toBe(true);
  });

  it("prevents the emergency latch path from appending to a compromised journal", () => {
    const { store } = newStore();
    tamperJournal(store);
    const before = journalEntryCount(store);

    expect(() =>
      triggerEmergencyLatch(store, {
        serviceId: "exnessai-gw",
        nowUtc: 1_001_000,
        reasonCode: "TEST_LATCH",
        detail: "test only",
        rawEvidence: { synthetic: true },
      }),
    ).toThrow(/JOURNAL_CORRUPT/);

    expect(journalEntryCount(store)).toBe(before);
    expect(readQuarantineState(store).status).toBe("QUARANTINED");

    const latch = readGatewayLatch(store);
    expect(latch.status).toBe("LOCKED");
    expect(latch.entriesBlocked).toBe(true);
    expect(latch.alertId).toBe("ALERT_JOURNAL_QUARANTINED");
  });

  it("preserves quarantine across close and reopen", async () => {
    const { store, dir } = newStore();
    tamperJournal(store);
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(service.check().ok).toBe(false);

    const dbPath = store.path;
    store.close();

    const reopened = openFenceStore(dbPath);
    stores.push(reopened);
    const reopenedService = createJournalQuarantineService(reopened, {
      snapshotPath: join(dir, "journal-reopened.corrupt"),
    });
    const result = reopenedService.check();
    expect(result.ok).toBe(false);
    expect(reopenedService.inspect().status).toBe("QUARANTINED");
    expect(reopenedService.inspect().reason).toMatch(/JOURNAL_CORRUPT/);

    const spy = transportSpy();
    const blocked = await submitWithTestTrust(reopened, spy.transport, {
      ...baseSubmission,
      idempotencyKey: "ord-d4-reopened",
    });
    expect(blocked).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "JOURNAL_QUARANTINED",
    });
    expect(spy.sendCalls()).toBe(0);
  });

  it("exposes no release, clear, acknowledge, or reset operation", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect("release" in service).toBe(false);
    expect("clear" in service).toBe(false);
    expect("acknowledge" in service).toBe(false);
    expect("reset" in service).toBe(false);
  });
});

describe("D4 guarded journal append integrity", () => {
  it("rejects an append on a corrupt, unquarantined journal", () => {
    const { store } = newStore();
    const before = journalEntryCount(store);
    tamperJournal(store);
    expect(readQuarantineState(store).status).toBe("CLEAR");

    expect(() =>
      appendJournalEntry(store, {
        atUtc: 1_001_000,
        type: "OPERATION_ADMITTED",
        subject: "worker-a",
        detail: { synthetic: true },
      }),
    ).toThrow(/JOURNAL_CORRUPT/);

    expect(journalEntryCount(store)).toBe(before);
  });

  it("rechecks integrity at append time instead of trusting an earlier clean check", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(service.check().ok).toBe(true);

    // The authoritative state changes after the clean check.
    tamperJournal(store);

    expect(() =>
      appendJournalEntry(store, {
        atUtc: 1_001_000,
        type: "OPERATION_ADMITTED",
        subject: "worker-a",
        detail: { synthetic: true },
      }),
    ).toThrow(/JOURNAL_CORRUPT/);
  });

  it("performs the integrity check and insert inside one write transaction", () => {
    const { store } = newStore();
    const originalPrepare = store.db.prepare.bind(store.db);
    let verifiedInsideTransaction = false;
    let insertedInsideTransaction = false;

    Object.defineProperty(store.db, "prepare", {
      configurable: true,
      value: (sql: string) => {
        if (sql.includes("FROM journal_entry") && sql.includes("ORDER BY seq")) {
          verifiedInsideTransaction = store.db.inTransaction;
        }
        if (sql.includes("INSERT INTO journal_entry")) {
          insertedInsideTransaction = store.db.inTransaction;
        }
        return originalPrepare(sql);
      },
    });

    appendJournalEntry(store, {
      atUtc: 1_001_000,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { synthetic: true },
    });

    expect(verifiedInsideTransaction).toBe(true);
    expect(insertedInsideTransaction).toBe(true);
  });

  it("does not let a stale clean check authorize an admission append", async () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const clean = service.check();
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;

    // Simulate a competing writer changing authoritative state after the
    // gateway's check but before the admission transaction.
    (service as unknown as { check: () => typeof clean }).check = () => clean;
    tamperJournal(store);

    const spy = transportSpy();
    await expect(
      submitWithTestTrust(store, spy.transport, baseSubmission, undefined, service),
    ).rejects.toThrow(/JOURNAL_CORRUPT/);

    expect(spy.checkCalls()).toBe(0);
    expect(spy.sendCalls()).toBe(0);
    expect(readIdempotencyRecord(store, "exnessai-gw", "ord-d4-001")).toBeNull();
  });
});

describe("D4 secondary append paths", () => {
  it("rejects beginCoordinatorTerm and leaves the committed term unchanged", () => {
    const { store } = newStore();
    tamperJournal(store);
    const before = readCoordinatorTerm(store);

    expect(() => beginCoordinatorTerm(store, "coordinator-d4-second", 1_100_000)).toThrow(
      /JOURNAL_CORRUPT/,
    );
    expect(readCoordinatorTerm(store)).toEqual(before);
  });

  it("rejects grantLease without inserting a lease", () => {
    const { store } = newStore();
    tamperJournal(store);

    expect(() => grantTestLease(store)).toThrow(/JOURNAL_CORRUPT/);
    const count = store.db.prepare("SELECT COUNT(*) AS n FROM lease").get() as { n: number };
    expect(count.n).toBe(0);
  });

  it("rejects revokeServiceLeases without revoking the lease", () => {
    const { store } = newStore();
    const lease = grantTestLease(store);
    tamperJournal(store);

    expect(() => revokeServiceLeases(store, "worker-a", 1_002_000)).toThrow(/JOURNAL_CORRUPT/);
    expect(readLease(store, lease.leaseId)?.revokedAtUtc).toBeNull();
  });

  it("rejects admitOperation without inserting intent", () => {
    const { store } = newStore();
    tamperJournal(store);

    expect(() => admitTestOperation(store)).toThrow(/JOURNAL_CORRUPT/);
    expect(readIdempotencyRecord(store, "exnessai-gw", "op-key-1")).toBeNull();
  });

  it("rejects command-sequence recording without consuming a sequence", () => {
    const { store } = newStore();
    const lease = grantTestLease(store);
    tamperJournal(store);

    expect(() =>
      recordCommandSequence(store, {
        leaseId: lease.leaseId,
        commandSeq: 1,
        msgId: "m-1",
        seenAtUtc: 1_002_000,
      }),
    ).toThrow(/JOURNAL_CORRUPT/);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(0);
  });

  it("rejects markIndeterminate and leaves the intent pending", () => {
    const { store } = newStore();
    const admission = admitTestOperation(store);
    tamperJournal(store);

    expect(() =>
      markIndeterminate(store, {
        serviceId: "exnessai-gw",
        idempotencyKey: "op-key-1",
        dispatchId: admission.record.dispatchId,
        nowUtc: 1_002_000,
      }),
    ).toThrow(/JOURNAL_CORRUPT/);
    expect(readIdempotencyRecord(store, "exnessai-gw", "op-key-1")?.state).toBe("PENDING");
  });

  it("rejects completeOperation and leaves the intent pending", () => {
    const { store } = newStore();
    const admission = admitTestOperation(store);
    tamperJournal(store);

    expect(() =>
      completeOperation(store, {
        serviceId: "exnessai-gw",
        idempotencyKey: "op-key-1",
        dispatchId: admission.record.dispatchId,
        resultJson: '{"ok":true}',
        nowUtc: 1_002_000,
      }),
    ).toThrow(/JOURNAL_CORRUPT/);
    expect(readIdempotencyRecord(store, "exnessai-gw", "op-key-1")?.state).toBe("PENDING");
  });
});

describe("D4 store reopen classification", () => {
  it("keeps a reopened quarantined store read-only", () => {
    const { store, dir } = newStore();
    tamperJournal(store);
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(service.check().ok).toBe(false);

    const dbPath = store.path;
    store.close();

    const reopened = openFenceStore(dbPath);
    stores.push(reopened);
    expect(reopened.isReadOnly()).toBe(true);
    expect(readQuarantineState(reopened).status).toBe("QUARANTINED");
    expect(() => reopened.immediate(() => undefined)).toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.db.prepare("DELETE FROM journal_entry").run()).toThrow(/readonly/i);
  });

  it("fails closed on a reopened unquarantined corrupt store without hiding the corruption", () => {
    const { store } = newStore();
    tamperJournal(store);
    const dbPath = store.path;
    store.close();

    expect(() => openFenceStore(dbPath)).toThrow(/JOURNAL_CORRUPT|HEAD_MISMATCH/);

    const raw = new Database(dbPath, { readonly: true });
    const row = raw
      .prepare("SELECT detail FROM journal_entry WHERE seq = 1")
      .get() as { detail: string };
    raw.close();
    expect(row.detail).toBe('{"tampered":true}');
  });
});

describe("D4 gateway latch integrity", () => {
  it("reports VERIFIED only for a fresh verification", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const checked = service.check();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const verified = readGatewayLatch(store, { verification: checked.verification });
    expect(verified.status).toBe("OPEN");
    expect(verified.integrity).toBe("VERIFIED");
    expect(readGatewayLatch(store).integrity).toBe("UNVERIFIED");
  });

  it("does not report an unquarantined corrupt journal as verified", () => {
    const { store } = newStore();
    tamperJournal(store);
    expect(readQuarantineState(store).status).toBe("CLEAR");
    expect(() => verifyJournal(store)).toThrow(/JOURNAL_CORRUPT/);

    const latch = readGatewayLatch(store);
    expect(latch.status).toBe("OPEN");
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("reports a quarantined journal as locked and quarantined", () => {
    const { store, dir } = newStore();
    tamperJournal(store);
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(service.check().ok).toBe(false);

    const latch = readGatewayLatch(store);
    expect(latch.status).toBe("LOCKED");
    expect(latch.entriesBlocked).toBe(true);
    expect(latch.integrity).toBe("QUARANTINED");
  });

  it("fails closed when the quarantine state cannot be read", () => {
    const { store } = newStore();
    store.db.prepare("DROP TABLE quarantine_state").run();

    const latch = readGatewayLatch(store);
    expect(latch.status).toBe("LOCKED");
    expect(latch.entriesBlocked).toBe(true);
    expect(latch.integrity).toBe("UNAVAILABLE");
  });

  it("does not create the gateway schema from a latch read", () => {
    const { store } = newStore();
    const count = () =>
      (
        store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'gateway_latch'",
          )
          .get() as { n: number }
      ).n;
    expect(count()).toBe(0);

    readGatewayLatch(store);
    expect(count()).toBe(0);
  });

  it("cannot report VERIFIED for a fresh uninitialised journal", () => {
    const dir = mkdtempSync(join(tmpdir(), "exnessai-d4-uninit-"));
    dirs.push(dir);
    const store = openFenceStore(join(dir, "fence.db"));
    stores.push(store);

    const verification = verifyJournal(store);
    expect(verification.state).toBe("UNINITIALISED");
    expect(verification.headSeq).toBe(0);

    const latch = readGatewayLatch(store, { verification });
    expect(latch.status).toBe("OPEN");
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("rejects a verification taken from another store at the same sequence", () => {
    const first = newStore("exnessai-d4-latch-a-");
    const second = newStore("exnessai-d4-latch-b-");
    const service = createJournalQuarantineService(first.store, {
      snapshotPath: join(first.dir, "journal.corrupt"),
    });
    const checked = service.check();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    // Both stores are at head sequence 1 but have different chain identities.
    const latch = readGatewayLatch(second.store, { verification: checked.verification });
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("rejects a verification belonging to another chain even when the head tuple matches", () => {
    const { store } = newStore("exnessai-d4-own-chain-");
    const foreign = newStore("exnessai-d4-foreign-chain-");
    const ownChainId = readJournalChainId(store);
    const foreignChainId = readJournalChainId(foreign.store);
    expect(ownChainId).not.toBeNull();
    expect(foreignChainId).not.toBeNull();
    expect(foreignChainId).not.toBe(ownChainId);

    const head = store.db
      .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
      .get() as { seq: number; head_hash: string };

    const verification = {
      state: "VERIFIED" as const,
      entries: 1,
      headSeq: head.seq,
      headHash: head.head_hash,
      chainId: foreignChainId,
    };

    const latch = readGatewayLatch(store, { verification });
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("does not report VERIFIED after a non-head row is tampered post-verification", () => {
    const { store, dir } = newStore();
    appendJournalEntry(store, {
      atUtc: 1_002_000,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { synthetic: true },
    });
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const checked = service.check();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const headBefore = store.db
      .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
      .get();
    tamperJournal(store);
    const headAfter = store.db
      .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
      .get();
    // seq 2 is still the head; only the non-head row changed.
    expect(headAfter).toEqual(headBefore);

    const latch = readGatewayLatch(store, { verification: checked.verification });
    expect(latch.status).toBe("OPEN");
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("does not reuse a verification after the journal advances", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const checked = service.check();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    appendJournalEntry(store, {
      atUtc: 1_002_000,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { synthetic: true },
    });

    const latch = readGatewayLatch(store, { verification: checked.verification });
    expect(latch.integrity).toBe("UNVERIFIED");
  });

  it("performs no write while re-verifying a latch read", () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const checked = service.check();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const before = journalEntryCount(store);
    const latch = readGatewayLatch(store, { verification: checked.verification });
    expect(latch.integrity).toBe("VERIFIED");
    expect(journalEntryCount(store)).toBe(before);
  });
});

describe("D4 quarantine service store binding", () => {
  it("rejects a service bound to a different store before any write", async () => {
    const first = newStore();
    const second = newStore();
    const serviceForFirst = createJournalQuarantineService(first.store, {
      snapshotPath: join(first.dir, "journal.corrupt"),
    });
    expect(serviceForFirst.check().ok).toBe(true);

    const before = journalEntryCount(second.store);
    const spy = transportSpy();
    const result = await submitWithTestTrust(
      second.store,
      spy.transport,
      baseSubmission,
      undefined,
      serviceForFirst,
    );

    expect(result).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "QUARANTINE_SERVICE_STORE_MISMATCH",
    });
    expect(journalEntryCount(second.store)).toBe(before);
    expect(spy.checkCalls()).toBe(0);
    expect(spy.sendCalls()).toBe(0);
  });

  it("rejects a service bound to a different journal chain identity", () => {
    const first = newStore("exnessai-d4-bind-a-");
    const second = newStore("exnessai-d4-bind-b-");
    expect(readJournalChainId(first.store)).not.toBe(readJournalChainId(second.store));

    const service = createJournalQuarantineService(first.store, {
      snapshotPath: join(first.dir, "journal.corrupt"),
    });
    expect(() => service.assertSameStore(second.store)).toThrow(/different journal identity/);
  });

  it("rejects two physical database files that share a chain identity", () => {
    const first = newStore("exnessai-d4-same-chain-a-");
    const chainId = readJournalChainId(first.store);
    expect(chainId).not.toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "exnessai-d4-same-chain-b-"));
    dirs.push(dir);
    const second = openFenceStore(join(dir, "fence.db"));
    stores.push(second);
    initializeJournalChain(second, chainId!);

    // The chain identity is deliberately copied, so only the physical-file
    // identity check can distinguish the two stores.
    expect(readJournalChainId(second)).toBe(chainId);
    const service = createJournalQuarantineService(first.store, {
      snapshotPath: join(first.dir, "journal.corrupt"),
    });
    expect(() => service.assertSameStore(second)).toThrow(/different fence store/);
  });

  it("accepts a symlink alias through the public assertSameStore path", () => {
    const { store, dir } = newStore();
    const alias = join(dir, "fence-alias.db");
    symlinkSync(store.path, alias, "file");

    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });

    // A real second handle cannot be opened while the first connection holds
    // locking_mode=EXCLUSIVE. This view supplies the alias path to the public
    // binding check while delegating chain reads to the existing handle.
    const aliasDb = new Proxy(store.db, {
      get(target, property) {
        if (property === "pragma") {
          return (sql: string, ...args: unknown[]) => {
            if (sql === "database_list") {
              return [{ name: "main", file: alias }];
            }
            return (target.pragma as (...a: unknown[]) => unknown)(sql, ...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const aliasStore = { db: aliasDb } as unknown as FenceStore;

    expect(() => service.assertSameStore(aliasStore)).not.toThrow();
  });

  it("rejects a target store with no chain identity", () => {
    const bound = newStore("exnessai-d4-bind-bound-");
    const dir = mkdtempSync(join(tmpdir(), "exnessai-d4-bind-noid-"));
    dirs.push(dir);
    const target = openFenceStore(join(dir, "fence.db"));
    stores.push(target);
    expect(readJournalChainId(target)).toBeNull();

    const service = createJournalQuarantineService(bound.store, {
      snapshotPath: join(bound.dir, "journal.corrupt"),
    });
    expect(() => service.assertSameStore(target)).toThrow(/missing a journal chain identity/);
  });

  it("rejects a bound store with no chain identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "exnessai-d4-bind-own-noid-"));
    dirs.push(dir);
    const bound = openFenceStore(join(dir, "fence.db"));
    stores.push(bound);
    expect(readJournalChainId(bound)).toBeNull();

    const target = newStore("exnessai-d4-bind-target-");
    const service = createJournalQuarantineService(bound, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(() => service.assertSameStore(target.store)).toThrow(
      /missing a journal chain identity/,
    );
  });

  it("recognises a supported symlink alias and rejects unrelated files", () => {
    const { store, dir } = newStore();
    const alias = join(dir, "fence-alias.db");
    symlinkSync(store.path, alias, "file");

    const realIdentity = resolvePhysicalFileIdentity(store.path);
    const aliasIdentity = resolvePhysicalFileIdentity(alias);
    expect(realIdentity).not.toBeNull();
    expect(aliasIdentity).not.toBeNull();
    expect(samePhysicalFile(realIdentity, aliasIdentity)).toBe(true);
    expect(realIdentity!.canonicalPath).toBe(aliasIdentity!.canonicalPath);
    // Windows supplies volume serial + file index; the alias must resolve to the
    // same physical file, not merely the same string.
    expect(realIdentity!.device).not.toBeNull();
    expect(realIdentity!.inode).not.toBeNull();

    const unrelatedPath = join(dir, "unrelated.db");
    expect(resolvePhysicalFileIdentity(unrelatedPath)).toBeNull();
    expect(samePhysicalFile(realIdentity, null)).toBe(false);

    const other = newStore("exnessai-d4-bind-other-");
    expect(samePhysicalFile(realIdentity, resolvePhysicalFileIdentity(other.store.path))).toBe(
      false,
    );
  });

  it("accepts only the same object for in-memory stores", () => {
    const mem = openFenceStore(":memory:");
    stores.push(mem);
    beginCoordinatorTerm(mem, "coordinator-mem", 1_000);
    const service = createJournalQuarantineService(mem, { snapshotPath: "memory.corrupt" });
    expect(() => service.assertSameStore(mem)).not.toThrow();

    const other = openFenceStore(":memory:");
    stores.push(other);
    beginCoordinatorTerm(other, "coordinator-mem", 1_000);
    expect(() => service.assertSameStore(other)).toThrow(/JOURNAL_CORRUPT/);
  });

  it("keeps a legitimate same-store gateway operation functional", async () => {
    const { store, dir } = newStore();
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const spy = transportSpy();

    const result = await submitWithTestTrust(
      store,
      spy.transport,
      baseSubmission,
      undefined,
      service,
    );
    expect(result.outcome).not.toBe("REJECTED_PRE_SUBMIT");
    expect(spy.checkCalls()).toBe(1);
    expect(spy.sendCalls()).toBe(1);
  });
});

describe("D4 quarantine state initialization contract", () => {
  it("creates an explicit CLEAR row for a genuinely new database", () => {
    const { store } = newStore();
    const row = store.db
      .prepare("SELECT status FROM quarantine_state WHERE singleton = 1")
      .get() as { status: string } | undefined;
    expect(row).toEqual({ status: "CLEAR" });
    expect(readQuarantineState(store).status).toBe("CLEAR");
  });

  it("refuses to reopen an initialized store whose quarantine row was deleted", () => {
    const { store } = newStore();
    const dbPath = store.path;
    store.close();

    const raw = new Database(dbPath);
    raw.prepare("DELETE FROM quarantine_state WHERE singleton = 1").run();
    raw.close();

    expect(() => openFenceStore(dbPath)).toThrow(/missing the quarantine state row/);

    // Reopening must not have silently recreated the row.
    const evidence = new Database(dbPath, { readonly: true });
    const row = evidence
      .prepare("SELECT COUNT(*) AS n FROM quarantine_state")
      .get() as { n: number };
    evidence.close();
    expect(row.n).toBe(0);
  });

  it("fails closed on a guarded append when the quarantine row disappears at runtime", () => {
    const { store } = newStore();
    const before = journalEntryCount(store);
    store.db.prepare("DELETE FROM quarantine_state WHERE singleton = 1").run();

    expect(() =>
      appendJournalEntry(store, {
        atUtc: 1_002_000,
        type: "OPERATION_ADMITTED",
        subject: "worker-a",
        detail: { synthetic: true },
      }),
    ).toThrow(/quarantine state row is missing/);
    expect(journalEntryCount(store)).toBe(before);
  });

  it("keeps a valid clear store usable for guarded operations", () => {
    const { store } = newStore();
    const entry = appendJournalEntry(store, {
      atUtc: 1_002_000,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { synthetic: true },
    });
    expect(entry.seq).toBe(2);
    expect(verifyJournal(store).state).toBe("VERIFIED");
  });

  it("keeps a quarantined database quarantined", () => {
    const { store, dir } = newStore();
    tamperJournal(store);
    const service = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    expect(service.check().ok).toBe(false);
    expect(readQuarantineState(store).status).toBe("QUARANTINED");
  });
});

describe("D4 chain identity initialization guard", () => {
  it("refuses direct initialization against a quarantined store without writing metadata", () => {
    const { store } = newStore();
    const chainId = readJournalChainId(store);
    expect(chainId).not.toBeNull();
    store.db
      .prepare(
        "UPDATE quarantine_state SET status = 'QUARANTINED', reason = 'test' WHERE singleton = 1",
      )
      .run();

    expect(() => initializeJournalChain(store, chainId!)).toThrow(/quarantined/);
    expect(readJournalChainId(store)).toBe(chainId);
  });

  it("refuses direct initialization against a corrupt store even when the identity exists", () => {
    const { store } = newStore();
    appendJournalEntry(store, {
      atUtc: 1_002_000,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { synthetic: true },
    });
    const chainId = readJournalChainId(store);
    const before = journalEntryCount(store);
    tamperJournal(store);

    expect(() => initializeJournalChain(store, chainId!)).toThrow(/JOURNAL_CORRUPT/);
    expect(readJournalChainId(store)).toBe(chainId);
    expect(journalEntryCount(store)).toBe(before);
  });

  it("initializes identity on a valid new store and keeps it write-once", () => {
    const dir = mkdtempSync(join(tmpdir(), "exnessai-d4-init-"));
    dirs.push(dir);
    const store = openFenceStore(join(dir, "fence.db"));
    stores.push(store);

    const reference = newStore("exnessai-d4-init-ref-");
    const chainId = readJournalChainId(reference.store);
    expect(chainId).not.toBeNull();

    expect(initializeJournalChain(store, chainId!)).toBe(chainId);
    expect(readJournalChainId(store)).toBe(chainId);
    expect(initializeJournalChain(store, chainId!)).toBe(chainId);
  });

  it("leaves committed state unchanged when a direct initialization is rejected", () => {
    const { store } = newStore();
    const chainId = readJournalChainId(store);
    const before = journalEntryCount(store);
    store.db
      .prepare(
        "UPDATE quarantine_state SET status = 'QUARANTINED', reason = 'test' WHERE singleton = 1",
      )
      .run();

    expect(() => initializeJournalChain(store, chainId!)).toThrow(/JOURNAL_CORRUPT/);
    expect(readJournalChainId(store)).toBe(chainId);
    expect(journalEntryCount(store)).toBe(before);
  });
});

describe("D4 read-only enforcement", () => {
  it("enables SQLite query_only and keeps the in-process flag", () => {
    const { store } = newStore();
    store.markReadOnly();
    expect(store.isReadOnly()).toBe(true);
    expect(store.db.pragma("query_only", { simple: true })).toBe(1);
  });

  it("rejects direct SQL writes after marking read-only", () => {
    const { store } = newStore();
    store.markReadOnly();
    expect(() => store.db.prepare("DELETE FROM journal_entry").run()).toThrow(/readonly/i);
  });

  it("refuses immediate() writes and tolerates repeated calls", () => {
    const { store } = newStore();
    store.markReadOnly();
    store.markReadOnly();
    expect(store.isReadOnly()).toBe(true);
    expect(() => store.immediate(() => undefined)).toThrow(/read-only/i);
  });

  it("keeps read operations working after marking read-only", () => {
    const { store } = newStore();
    store.markReadOnly();
    expect(readJournalChainId(store)).not.toBeNull();
    expect(verifyJournal(store).state).toBe("VERIFIED");
  });
});

describe("F-07 protected order admission consistency", () => {
  it("never redispatches an existing PENDING order after the retry window elapses", async () => {
    const { store } = newStore();
    let checkCalls = 0;
    let sendCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async (req) => {
        checkCalls += 1;
        return { retcode: 0, slConfirmedDecimal: req.slDecimal };
      },
      orderSend: async () => {
        sendCalls += 1;
        return { retcode: 10009, ticket: "TKT-PENDING" };
      },
      getPosition: async (ticket) => ({
        ticket,
        symbol: "XAUUSD",
        volumeLotsDecimal: "0.01",
        slDecimal: "2649.000000",
        observedAfterMs: 50,
      }),
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };

    const first = await submitWithTestTrust(store, transport, baseSubmission);
    expect(first.outcome).toBe("FILLED_SL_VERIFIED");
    expect(checkCalls).toBe(1);
    expect(sendCalls).toBe(1);

    // Simulate a crash after intent was reserved but before the outcome was
    // recorded. The generic retry window would permit a repeatable operation,
    // but a protected order is side-effecting and must never be redispatched.
    store.db
      .prepare(
        `INSERT INTO idempotency (
           service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
           attempt, result_json, result_digest, created_at_utc, updated_at_utc
         ) VALUES (?, ?, 'order_send_protected', ?, 'PENDING', ?, 1, NULL, NULL, ?, ?)`,
      )
      .run(
        "exnessai-gw",
        "ord-pending",
        "a".repeat(64),
        "ord-pending-dispatch",
        1_001_000,
        1_001_000,
      );

    const replay = await submitWithTestTrust(store, transport, {
      ...baseSubmission,
      idempotencyKey: "ord-pending",
      nowUtc: 1_001_000 + 3_600_000,
    });
    expect(replay).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "DUPLICATE_DISPATCH_PROHIBITED",
    });
    expect(checkCalls).toBe(1);
    expect(sendCalls).toBe(1);
    expect(readIdempotencyRecord(store, "exnessai-gw", "ord-pending")?.state).toBe("PENDING");
  });

  it("rolls back both the idempotency row and journal when the guarded append fails", async () => {
    const { store, dir } = newStore();
    const real = createJournalQuarantineService(store, {
      snapshotPath: join(dir, "journal.corrupt"),
    });
    const before = journalEntryCount(store);

    // Delegate the pre-check, then corrupt the head so the guarded append inside
    // the admission transaction fails. The idempotency insert has already run at
    // that point, so a surviving row would prove the writes were not atomic.
    const tampering = {
      assertSameStore: (target: FenceStore) => real.assertSameStore(target),
      inspect: () => real.inspect(),
      check: () => {
        const result = real.check();
        if (result.ok) {
          store.db
            .prepare("UPDATE journal_head SET head_hash = ? WHERE singleton = 1")
            .run("f".repeat(64));
        }
        return result;
      },
      verify: () => real.verify(),
    } as unknown as JournalQuarantineService;

    await expect(
      submitWithTestTrust(store, transportSpy().transport, baseSubmission, undefined, tampering),
    ).rejects.toThrow(/HEAD_MISMATCH|JOURNAL_CORRUPT/);

    expect(readIdempotencyRecord(store, "exnessai-gw", baseSubmission.idempotencyKey)).toBeNull();
    expect(journalEntryCount(store)).toBe(before);
  });

  it("rejects a malformed admission envelope before any broker call", async () => {
    const { store } = newStore();
    const spy = transportSpy();

    await expect(
      submitWithTestTrust(store, spy.transport, { ...baseSubmission, serviceId: "x" }),
    ).rejects.toThrow(/IDENTITY_INVALID/);
    await expect(
      submitWithTestTrust(store, spy.transport, { ...baseSubmission, idempotencyKey: "" }),
    ).rejects.toThrow(/IDEMPOTENCY_UNKNOWN/);

    expect(spy.checkCalls()).toBe(0);
    expect(spy.sendCalls()).toBe(0);
    expect(readIdempotencyRecord(store, "exnessai-gw", "")).toBeNull();
  });
});
