import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { UnsignedEnvelope } from "../exnessai-runtime/envelope.js";
import { signEnvelope } from "../exnessai-runtime/envelope.js";
import { beginCoordinatorTerm, readCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import {
  assertHandlerPermitted,
  guardCommand,
  handlerClassForOperation,
} from "../exnessai-runtime/fence/guard.js";
import {
  assertLeaseSatisfies,
  grantLease,
  readLease,
  revokeServiceLeases,
} from "../exnessai-runtime/fence/lease.js";
import { readReplayHighWater, recordCommandSequence } from "../exnessai-runtime/fence/replay.js";
import {
  FENCE_SCHEMA_VERSION,
  fenceStoreIntegrity,
  isSqliteConstraintViolation,
  openFenceStore,
  sqliteConstraintKind,
  sqliteConstraintTargets,
  type FenceStore,
} from "../exnessai-runtime/fence/store.js";
import { countJournalEntries } from "../exnessai-runtime/journal/chain.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";
import {
  assertCoordinatorInstanceId,
  isValidCoordinatorInstanceId,
} from "../exnessai-runtime/identity.js";
import {
  COMMAND_PURPOSE,
  JOURNAL_GENESIS_HASH,
  PROTOCOL_VERSION,
  type RuntimeTolerances,
} from "../exnessai-runtime/protocol.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");

const TOLERANCES: RuntimeTolerances = {
  maxLeaseMs: 60_000,
  maxEnvelopeLifetimeMs: 30_000,
  clockSkewAllowanceMs: 5_000,
  maxForwardStepMs: 60_000,
  guardStartupDeadlineMs: 10_000,
};

const AT = 1_000_000;
const GUARD_NOW = AT + 2_000;

const openStores: FenceStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed by the test
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newStore(): { store: FenceStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "exnessai-fence-"));
  tempDirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  openStores.push(store);
  return { store, dir };
}

function startTerm(store: FenceStore) {
  return beginCoordinatorTerm(store, "coordinator-1", AT);
}

function grant(store: FenceStore, term: ReturnType<typeof startTerm>, serviceId = "worker-a") {
  return grantLease(store, {
    serviceId,
    coordinatorInstanceId: term.coordinatorInstanceId,
    coordinatorEpoch: term.epoch,
    nowUtc: AT,
    ttlMs: 60_000,
    maxLeaseMs: TOLERANCES.maxLeaseMs,
  });
}

function baseUnsigned(
  term: ReturnType<typeof startTerm>,
  lease: { leaseId: string; serviceId: string; generation: number },
  overrides: Partial<UnsignedEnvelope> = {},
): UnsignedEnvelope {
  return {
    v: PROTOCOL_VERSION,
    purpose: COMMAND_PURPOSE,
    msgId: "msg-1",
    sessionId: "c".repeat(64),
    serviceId: lease.serviceId,
    coordinatorInstanceId: term.coordinatorInstanceId,
    coordinatorEpoch: term.epoch,
    leaseId: lease.leaseId,
    leaseGeneration: lease.generation,
    commandSeq: 1,
    operation: "health",
    issuedAtUtc: AT,
    expiresAtUtc: AT + 10_000,
    idempotencyKey: "idem-1",
    payload: { ping: 1 },
    ...overrides,
  };
}

function envelope(
  term: ReturnType<typeof startTerm>,
  lease: { leaseId: string; serviceId: string; generation: number },
  overrides: Partial<UnsignedEnvelope> = {},
) {
  return signEnvelope(baseUnsigned(term, lease, overrides), privateKey);
}

describe("durable fence store", () => {
  it("creates the schema and seeds the journal head", () => {
    const { store } = newStore();

    const version = store.db
      .prepare("SELECT value FROM fence_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(version.value).toBe(String(FENCE_SCHEMA_VERSION));

    const head = store.db
      .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
      .get() as { seq: number; head_hash: string };
    expect(head).toEqual({ seq: 0, head_hash: JOURNAL_GENESIS_HASH });
    expect(fenceStoreIntegrity(store)).toBe("ok");
  });

  it("rejects a store written by a different schema version", () => {
    const { store, dir } = newStore();
    const path = join(dir, "fence.db");
    store.close();

    const raw = new Database(path);
    raw.prepare("UPDATE fence_meta SET value = '99' WHERE key = 'schema_version'").run();
    raw.close();

    expect(() => openFenceStore(path)).toThrowError(/SCHEMA_VERSION_MISMATCH/);
  });

  it("rolls back a rejected composition without partial writes", () => {
    const { store } = newStore();
    expect(() =>
      store.immediate(() => {
        store.db
          .prepare("INSERT INTO fence_meta (key, value) VALUES ('probe', 'x')")
          .run();
        throw new Error("abort");
      }),
    ).toThrowError(/abort/);

    const row = store.db.prepare("SELECT value FROM fence_meta WHERE key = 'probe'").get();
    expect(row).toBeUndefined();
  });
});

describe("coordinator epoch", () => {
  it("commits a new term and increments the epoch", () => {
    const { store } = newStore();
    const first = startTerm(store);
    expect(first.epoch).toBe(1);

    const second = beginCoordinatorTerm(store, "coordinator-2", AT + 1_000);
    expect(second.epoch).toBe(2);
    expect(readCoordinatorTerm(store)).toEqual(second);

    expect(countJournalEntries(store)).toBe(2);
    expect(() => verifyJournal(store)).not.toThrow();
  });

  it("reports an absent term as stale rather than inventing one", () => {
    const { store } = newStore();
    expect(() => readCoordinatorTerm(store)).toThrowError(/STALE_EPOCH/);
  });
});

describe("lease fencing", () => {
  it("revokes the service's prior lease and increments only that service", () => {
    const { store } = newStore();
    const term = startTerm(store);

    const first = grant(store, term);
    const second = grant(store, term);
    const other = grant(store, term, "worker-b");

    expect(first.generation).toBe(1);
    expect(second.generation).toBe(2);
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(other.generation).toBe(1);
    expect(readLease(store, first.leaseId)?.revokedAtUtc).toBe(AT);
    expect(readLease(store, second.leaseId)?.revokedAtUtc).toBeNull();
    expect(readLease(store, other.leaseId)?.revokedAtUtc).toBeNull();
  });

  it("refuses a lease lifetime above the approved maximum", () => {
    const { store } = newStore();
    const term = startTerm(store);
    expect(() =>
      grantLease(store, {
        serviceId: "worker-a",
        coordinatorInstanceId: term.coordinatorInstanceId,
        coordinatorEpoch: term.epoch,
        nowUtc: AT,
        ttlMs: TOLERANCES.maxLeaseMs + 1,
        maxLeaseMs: TOLERANCES.maxLeaseMs,
      }),
    ).toThrowError(/LIFETIME_EXCEEDED/);
  });

  it("refuses to grant under a superseded epoch or foreign instance", () => {
    const { store } = newStore();
    const term = startTerm(store);
    beginCoordinatorTerm(store, "coordinator-2", AT + 1);

    const base = {
      serviceId: "worker-a",
      nowUtc: AT + 2,
      ttlMs: 1_000,
      maxLeaseMs: TOLERANCES.maxLeaseMs,
    };
    // A stale epoch presented by the *current* instance is still stale.
    expect(() =>
      grantLease(store, {
        ...base,
        coordinatorInstanceId: "coordinator-2",
        coordinatorEpoch: term.epoch,
      }),
    ).toThrowError(/STALE_EPOCH/);

    // A superseded instance presenting the current epoch is not the owner.
    expect(() =>
      grantLease(store, {
        ...base,
        coordinatorInstanceId: term.coordinatorInstanceId,
        coordinatorEpoch: 2,
      }),
    ).toThrowError(/WRONG_INSTANCE/);

    expect(() =>
      grantLease(store, {
        ...base,
        coordinatorInstanceId: "coordinator-2",
        coordinatorEpoch: 3,
      }),
    ).toThrowError(/FUTURE_EPOCH/);
  });

  it("rejects stale, expired, foreign and unknown lease presentations", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const first = grant(store, term);
    const second = grant(store, term);

    const expectation = {
      serviceId: second.serviceId,
      coordinatorInstanceId: second.coordinatorInstanceId,
      coordinatorEpoch: second.coordinatorEpoch,
      leaseGeneration: second.generation,
    };

    expect(() => assertLeaseSatisfies(null, expectation, AT)).toThrowError(/UNKNOWN_LEASE/);
    expect(() =>
      assertLeaseSatisfies({ ...second, serviceId: "worker-b" }, expectation, AT),
    ).toThrowError(/LEASE_SERVICE_MISMATCH/);
    expect(() =>
      assertLeaseSatisfies(second, { ...expectation, leaseGeneration: 1 }, AT),
    ).toThrowError(/STALE_LEASE/);
    expect(() =>
      assertLeaseSatisfies(second, { ...expectation, leaseGeneration: 3 }, AT),
    ).toThrowError(/FUTURE_LEASE/);
    expect(() => assertLeaseSatisfies(second, expectation, second.expiresAtUtc)).toThrowError(
      /LEASE_EXPIRED/,
    );
    expect(() =>
      assertLeaseSatisfies({ ...second, revokedAtUtc: AT + 1 }, expectation, AT),
    ).toThrowError(/LEASE_REVOKED/);
  });

  it("revokes only live leases and journals the revocation", () => {
    const { store } = newStore();
    const term = startTerm(store);
    grant(store, term);
    grant(store, term);

    expect(revokeServiceLeases(store, "worker-a", AT + 10)).toBe(1);
    expect(revokeServiceLeases(store, "worker-a", AT + 20)).toBe(0);
    expect(() => verifyJournal(store)).not.toThrow();
  });
});

describe("command guard", () => {
  it("admits a correctly fenced command and consumes its sequence", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);
    const signed = envelope(term, lease);

    const guarded = guardCommand(store, {
      envelope: signed,
      publicKey,
      nowUtc: GUARD_NOW,
      tolerances: TOLERANCES,
    });

    expect(guarded.term.epoch).toBe(1);
    expect(guarded.lease.leaseId).toBe(lease.leaseId);
    expect(guarded.handlerClass).toBe("READ_ONLY_REPEATABLE");
    expect(guarded.replay.commandSeq).toBe(1);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(1);
    expect(() => verifyJournal(store)).not.toThrow();
  });

  it("rejects a replayed sequence and leaves no trace", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);
    const signed = envelope(term, lease);

    guardCommand(store, {
      envelope: signed,
      publicKey,
      nowUtc: GUARD_NOW,
      tolerances: TOLERANCES,
    });

    const journalAfter = countJournalEntries(store);
    expect(() =>
      guardCommand(store, {
        envelope: signed,
        publicKey,
        nowUtc: GUARD_NOW,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/STALE_SEQUENCE/);
    expect(countJournalEntries(store)).toBe(journalAfter);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(1);
  });

  it("rejects a consumed message id presented under a new sequence", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    guardCommand(store, {
      envelope: envelope(term, lease, { commandSeq: 1 }),
      publicKey,
      nowUtc: GUARD_NOW,
      tolerances: TOLERANCES,
    });

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, lease, { commandSeq: 2 }),
        publicKey,
        nowUtc: GUARD_NOW,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/REPLAY_REJECTED/);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(1);
  });

  it("rejects an envelope signed by an unpinned key", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);
    const foreign = generateKeyPairSync("ed25519");
    const signed = signEnvelope(baseUnsigned(term, lease), foreign.privateKey);

    expect(() =>
      guardCommand(store, {
        envelope: signed,
        publicKey,
        nowUtc: GUARD_NOW,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/BAD_SIGNATURE/);
  });

  it("fences on epoch, instance, lease, service and expiry", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    beginCoordinatorTerm(store, "coordinator-2", AT + 1_000);

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, lease),
        publicKey,
        nowUtc: AT + 1_500,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/STALE_EPOCH|WRONG_INSTANCE/);
  });

  it("rejects a command whose lease belongs to another service", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, lease, { serviceId: "worker-b" }),
        publicKey,
        nowUtc: GUARD_NOW,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/LEASE_SERVICE_MISMATCH/);
  });

  it("rejects an unknown lease id", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, { ...lease, leaseId: "lease-does-not-exist" }),
        publicKey,
        nowUtc: GUARD_NOW,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/UNKNOWN_LEASE/);
  });

  it("rejects an expired lease even when the envelope is still live", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const short = grantLease(store, {
      serviceId: "worker-a",
      coordinatorInstanceId: term.coordinatorInstanceId,
      coordinatorEpoch: term.epoch,
      nowUtc: AT,
      ttlMs: 1_000,
      maxLeaseMs: TOLERANCES.maxLeaseMs,
    });

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, short, {
          issuedAtUtc: AT + 500,
          expiresAtUtc: AT + 10_000,
        }),
        publicKey,
        nowUtc: AT + 2_000,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/LEASE_EXPIRED/);
  });

  it("rejects an expired envelope before touching durable state", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);
    const before = countJournalEntries(store);

    expect(() =>
      guardCommand(store, {
        envelope: envelope(term, lease, { issuedAtUtc: AT, expiresAtUtc: AT + 100 }),
        publicKey,
        nowUtc: AT + 5_000,
        tolerances: TOLERANCES,
      }),
    ).toThrowError(/EXPIRED/);
    expect(countJournalEntries(store)).toBe(before);
    expect(readReplayHighWater(store, lease.leaseId)).toBe(0);
  });

  it("resolves handler classes from a closed table and refuses prohibited classes", () => {
    expect(handlerClassForOperation("health")).toBe("READ_ONLY_REPEATABLE");
    expect(handlerClassForOperation("echo-digest")).toBe("DETERMINISTIC_PURE");
    expect(() => handlerClassForOperation("submit-order")).toThrowError(
      /OPERATION_NOT_PERMITTED/,
    );
    expect(() => assertHandlerPermitted("SIDE_EFFECTING")).toThrowError(
      /HANDLER_CLASS_PROHIBITED/,
    );
  });
});

describe("sqlite constraint classification", () => {
  it("distinguishes primary-key, unique, foreign-key and infrastructure failures", () => {
    const unique = Object.assign(new Error("UNIQUE constraint failed: replay.msg_id"), {
      code: "SQLITE_CONSTRAINT_UNIQUE",
    });
    expect(sqliteConstraintKind(unique)).toBe("UNIQUE");
    expect(sqliteConstraintTargets(unique)).toEqual(["replay.msg_id"]);
    expect(isSqliteConstraintViolation(unique)).toBe(true);

    const primary = Object.assign(
      new Error("UNIQUE constraint failed: replay.lease_id, replay.command_seq"),
      { code: "SQLITE_CONSTRAINT_PRIMARYKEY" },
    );
    expect(sqliteConstraintKind(primary)).toBe("PRIMARYKEY");
    expect(sqliteConstraintTargets(primary)).toEqual(["replay.lease_id", "replay.command_seq"]);

    const foreign = Object.assign(new Error("FOREIGN KEY constraint failed"), {
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });
    expect(sqliteConstraintKind(foreign)).toBe("FOREIGNKEY");
    expect(sqliteConstraintTargets(foreign)).toEqual([]);

    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    expect(sqliteConstraintKind(busy)).toBeNull();
    expect(isSqliteConstraintViolation(busy)).toBe(false);

    expect(sqliteConstraintKind(new Error("disk I/O error"))).toBeNull();
    expect(sqliteConstraintKind(undefined)).toBeNull();
  });

  it("classifies the real constraint errors raised by the fence tables", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    const capture = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (caught) {
        return caught;
      }
      throw new Error("expected a constraint violation");
    };

    const foreign = capture(() =>
      store.db
        .prepare(
          "INSERT INTO replay (lease_id, command_seq, msg_id, seen_at_utc) VALUES ('missing', 1, 'm-1', ?)",
        )
        .run(AT),
    );
    expect(sqliteConstraintKind(foreign)).toBe("FOREIGNKEY");

    store.db
      .prepare(
        "INSERT INTO replay (lease_id, command_seq, msg_id, seen_at_utc) VALUES (?, 1, 'm-1', ?)",
      )
      .run(lease.leaseId, AT);
    const duplicateMsg = capture(() =>
      store.db
        .prepare(
          "INSERT INTO replay (lease_id, command_seq, msg_id, seen_at_utc) VALUES (?, 2, 'm-1', ?)",
        )
        .run(lease.leaseId, AT),
    );
    expect(sqliteConstraintKind(duplicateMsg)).toBe("UNIQUE");
    expect(sqliteConstraintTargets(duplicateMsg)).toEqual(["replay.msg_id"]);

    const duplicateGeneration = capture(() =>
      store.db
        .prepare(
          `INSERT INTO lease (
             lease_id, service_id, generation, coordinator_instance_id,
             coordinator_epoch, granted_at_utc, expires_at_utc, revoked_at_utc
           ) VALUES ('other-lease', ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          lease.serviceId,
          lease.generation,
          term.coordinatorInstanceId,
          term.epoch,
          AT,
          AT + 1_000,
        ),
    );
    expect(sqliteConstraintKind(duplicateGeneration)).toBe("UNIQUE");
    expect(sqliteConstraintTargets(duplicateGeneration)).toEqual([
      "lease.service_id",
      "lease.generation",
    ]);

    const duplicateJournalSeq = capture(() =>
      store.db
        .prepare(
          `INSERT INTO journal_entry (seq, prev_hash, entry_hash, at_utc, entry_type, subject, detail)
           VALUES (1, 'p', 'h', ?, 'LEASE_GRANTED', 's', '{}')`,
        )
        .run(AT),
    );
    expect(sqliteConstraintKind(duplicateJournalSeq)).toBe("PRIMARYKEY");
    expect(sqliteConstraintTargets(duplicateJournalSeq)).toContain("journal_entry.seq");

    const insertIntent = () =>
      store.db
        .prepare(
          `INSERT INTO idempotency (
             service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
             attempt, result_json, result_digest, created_at_utc, updated_at_utc
           ) VALUES ('worker-z', 'key-z', 'health', ?, 'PENDING', 'dispatch-x', 1, NULL, NULL, ?, ?)`,
        )
        .run("0".repeat(64), AT, AT);
    insertIntent();
    const duplicateIntent = capture(insertIntent);
    expect(isSqliteConstraintViolation(duplicateIntent)).toBe(true);
    expect(sqliteConstraintTargets(duplicateIntent)).toEqual([
      "idempotency.service_id",
      "idempotency.idempotency_key",
    ]);
  });

  it("maps a duplicate message id to REPLAY_REJECTED and keeps the high-water mark", () => {
    const { store } = newStore();
    const term = startTerm(store);
    const lease = grant(store, term);

    recordCommandSequence(store, {
      leaseId: lease.leaseId,
      commandSeq: 1,
      msgId: "duplicate-msg",
      seenAtUtc: AT,
    });
    expect(() =>
      recordCommandSequence(store, {
        leaseId: lease.leaseId,
        commandSeq: 2,
        msgId: "duplicate-msg",
        seenAtUtc: AT + 1,
      }),
    ).toThrowError(/REPLAY_REJECTED/);

    expect(readReplayHighWater(store, lease.leaseId)).toBe(1);
    expect(countJournalEntries(store)).toBe(3);
  });

  it("maps a replay row without a lease to UNKNOWN_LEASE", () => {
    const { store } = newStore();
    expect(() =>
      recordCommandSequence(store, {
        leaseId: "lease-does-not-exist",
        commandSeq: 1,
        msgId: "msg-1",
        seenAtUtc: AT,
      }),
    ).toThrowError(/UNKNOWN_LEASE/);
  });
});

describe("coordinator instance identifiers", () => {
  it("accepts the established identifier form and rejects everything else", () => {
    expect(isValidCoordinatorInstanceId("coordinator-1")).toBe(true);
    expect(isValidCoordinatorInstanceId("coord.1_a")).toBe(true);

    for (const bad of ["", "a", "ab", "-leading", "has space", "x".repeat(65)]) {
      expect(isValidCoordinatorInstanceId(bad)).toBe(false);
      expect(() => assertCoordinatorInstanceId(bad)).toThrowError(/IDENTITY_INVALID/);
    }
  });

  it("refuses to begin a term for a malformed coordinator id", () => {
    const { store } = newStore();

    expect(() => beginCoordinatorTerm(store, "has space", AT)).toThrowError(
      /IDENTITY_INVALID/,
    );
    expect(() => readCoordinatorTerm(store)).toThrowError(/STALE_EPOCH/);
    expect(countJournalEntries(store)).toBe(0);
  });

  it("refuses to grant a lease under a malformed coordinator id", () => {
    const { store } = newStore();
    const term = startTerm(store);

    expect(() =>
      grantLease(store, {
        serviceId: "worker-a",
        coordinatorInstanceId: "x",
        coordinatorEpoch: term.epoch,
        nowUtc: AT,
        ttlMs: 1_000,
        maxLeaseMs: TOLERANCES.maxLeaseMs,
      }),
    ).toThrowError(/IDENTITY_INVALID/);

    const count = store.db.prepare("SELECT COUNT(*) AS n FROM lease").get() as { n: number };
    expect(count.n).toBe(0);
  });
});
