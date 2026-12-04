import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { beginCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import { grantLease } from "../exnessai-runtime/fence/lease.js";
import {
  hasSeenMessage,
  readReplayHighWater,
  recordCommandSequence,
} from "../exnessai-runtime/fence/replay.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import { countJournalEntries } from "../exnessai-runtime/journal/chain.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";

const AT = 2_000_000;

const openStores: FenceStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newStore(): { store: FenceStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "exnessai-replay-"));
  tempDirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  openStores.push(store);
  return { store, dir };
}

function setup() {
  const { store, dir } = newStore();
  const term = beginCoordinatorTerm(store, "coordinator-1", AT);
  const lease = grantLease(store, {
    serviceId: "worker-a",
    coordinatorInstanceId: term.coordinatorInstanceId,
    coordinatorEpoch: term.epoch,
    nowUtc: AT,
    ttlMs: 60_000,
    maxLeaseMs: 60_000,
  });
  return { store, dir, lease };
}

function consume(store: FenceStore, leaseId: string, commandSeq: number, msgId: string) {
  return recordCommandSequence(store, { leaseId, commandSeq, msgId, seenAtUtc: AT + commandSeq });
}

describe("command sequence replay defence", () => {
  it("accepts a strictly increasing sequence", () => {
    const { store, lease } = setup();

    expect(consume(store, lease.leaseId, 1, "m-1").commandSeq).toBe(1);
    expect(consume(store, lease.leaseId, 2, "m-2").commandSeq).toBe(2);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(2);
    expect(hasSeenMessage(store, "m-1")).toBe(true);
    expect(hasSeenMessage(store, "m-9")).toBe(false);
  });

  it("rejects a repeated or regressing sequence", () => {
    const { store, lease } = setup();

    consume(store, lease.leaseId, 5, "m-5");
    expect(() => consume(store, lease.leaseId, 5, "m-5b")).toThrowError(/STALE_SEQUENCE/);
    expect(() => consume(store, lease.leaseId, 3, "m-3")).toThrowError(/STALE_SEQUENCE/);
    expect(() => consume(store, lease.leaseId, 0, "m-0")).toThrowError(/STALE_SEQUENCE/);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(5);
  });

  it("accepts gaps so a dropped message does not stall the lease", () => {
    const { store, lease } = setup();

    consume(store, lease.leaseId, 1, "m-1");
    consume(store, lease.leaseId, 4, "m-4");
    expect(() => consume(store, lease.leaseId, 3, "m-3")).toThrowError(/STALE_SEQUENCE/);
    consume(store, lease.leaseId, 5, "m-5");
    expect(readReplayHighWater(store, lease.leaseId)).toBe(5);
  });

  it("rejects a consumed message id under a fresh sequence", () => {
    const { store, lease } = setup();

    consume(store, lease.leaseId, 1, "m-1");
    expect(() => consume(store, lease.leaseId, 2, "m-1")).toThrowError(/REPLAY_REJECTED/);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(1);
    expect(countJournalEntries(store)).toBe(3); // term + lease + one command
  });

  it("keeps sequence state per lease", () => {
    const { store } = setup();
    const term = beginCoordinatorTerm(store, "coordinator-2", AT + 1);
    const other = grantLease(store, {
      serviceId: "worker-b",
      coordinatorInstanceId: term.coordinatorInstanceId,
      coordinatorEpoch: term.epoch,
      nowUtc: AT + 1,
      ttlMs: 60_000,
      maxLeaseMs: 60_000,
    });

    const first = grantLease(store, {
      serviceId: "worker-c",
      coordinatorInstanceId: term.coordinatorInstanceId,
      coordinatorEpoch: term.epoch,
      nowUtc: AT + 1,
      ttlMs: 60_000,
      maxLeaseMs: 60_000,
    });

    consume(store, other.leaseId, 10, "m-10");
    consume(store, first.leaseId, 1, "m-11");
    expect(readReplayHighWater(store, other.leaseId)).toBe(10);
    expect(readReplayHighWater(store, first.leaseId)).toBe(1);
  });

  it("persists the high-water mark across a restart", () => {
    const { store, dir, lease } = setup();
    consume(store, lease.leaseId, 7, "m-7");
    store.close();

    const reopened = openFenceStore(join(dir, "fence.db"));
    openStores.push(reopened);

    expect(readReplayHighWater(reopened, lease.leaseId)).toBe(7);
    expect(() =>
      recordCommandSequence(reopened, {
        leaseId: lease.leaseId,
        commandSeq: 7,
        msgId: "m-7b",
        seenAtUtc: AT + 100,
      }),
    ).toThrowError(/STALE_SEQUENCE/);
    expect(() => verifyJournal(reopened)).not.toThrow();
  });
});
