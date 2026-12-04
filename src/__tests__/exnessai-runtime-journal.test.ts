import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import {
  appendJournalEntry,
  countJournalEntries,
  initializeJournalChain,
  journalEntryHash,
  readJournalChainId,
  readJournalEntries,
  readJournalHead,
} from "../exnessai-runtime/journal/chain.js";
import { journalVerifies, verifyJournal } from "../exnessai-runtime/journal/verify.js";
import { JOURNAL_GENESIS_HASH } from "../exnessai-runtime/protocol.js";
import {
  buildChainId,
  generateChainId,
  parseChainId,
} from "../exnessai-runtime/journal/chain-id.js";

const AT = 4_000_000;

function genesisDetail(chainId: string = generateChainId(1, AT)) {
  return { chainId, epoch: 1, previousEpoch: null, previousInstanceId: null };
}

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
  const dir = mkdtempSync(join(tmpdir(), "exnessai-journal-"));
  tempDirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  openStores.push(store);
  return { store, dir };
}

function appendThree(store: FenceStore) {
  const a = appendJournalEntry(store, {
    atUtc: AT,
    type: "COORDINATOR_TERM_STARTED",
    subject: "coordinator-1",
    detail: genesisDetail(),
  });
  const b = appendJournalEntry(store, {
    atUtc: AT + 1,
    type: "LEASE_GRANTED",
    subject: "worker-a",
    detail: { leaseId: "lease-1", generation: 1 },
  });
  const c = appendJournalEntry(store, {
    atUtc: AT + 2,
    type: "COMMAND_ACCEPTED",
    subject: "lease-1",
    detail: { commandSeq: 1, msgId: "m-1" },
  });
  return { a, b, c };
}

describe("hash-chained journal", () => {
  it("verifies an empty journal as UNINITIALISED, not silently valid", () => {
    const { store } = newStore();
    expect(verifyJournal(store)).toEqual({
      state: "UNINITIALISED",
      entries: 0,
      headSeq: 0,
      headHash: JOURNAL_GENESIS_HASH,
      chainId: null,
    });
    expect(readJournalHead(store).headHash).toBe(JOURNAL_GENESIS_HASH);
  });

  it("chains each entry onto its predecessor", () => {
    const { store } = newStore();
    const { a, b, c } = appendThree(store);

    expect(a.seq).toBe(1);
    expect(a.prevHash).toBe(JOURNAL_GENESIS_HASH);
    expect(b.prevHash).toBe(a.hash);
    expect(c.prevHash).toBe(b.hash);

    const head = readJournalHead(store);
    expect(head).toEqual({ seq: 3, headHash: c.hash });
    expect(verifyJournal(store)).toEqual({
      state: "VERIFIED",
      entries: 3,
      headSeq: 3,
      headHash: c.hash,
      chainId: readJournalChainId(store),
    });
  });

  it("stores canonical detail text and hashes it exactly", () => {
    const { store } = newStore();
    const genesis = appendJournalEntry(store, {
      atUtc: AT,
      type: "COORDINATOR_TERM_STARTED",
      subject: "coordinator-1",
      detail: genesisDetail(),
    });
    const entry = appendJournalEntry(store, {
      atUtc: AT,
      type: "OPERATION_ADMITTED",
      subject: "worker-a",
      detail: { z: 1, a: { y: 2, x: 3 } },
    });

    expect(entry.detail).toBe('{"a":{"x":3,"y":2},"z":1}');
    expect(entry.seq).toBe(2);
    expect(entry.scheme).toBe(2);
    expect(entry.hash).toBe(
      journalEntryHash({
        prevHash: genesis.hash,
        seq: 2,
        atUtc: AT,
        type: "OPERATION_ADMITTED",
        subject: "worker-a",
        detail: entry.detail,
      }),
    );
    expect(readJournalEntries(store)[1]).toEqual(entry);
  });

  it("rejects a first entry that is not the coordinator genesis row", () => {
    const { store } = newStore();
    expect(() =>
      appendJournalEntry(store, {
        atUtc: AT,
        type: "LEASE_GRANTED",
        subject: "worker-a",
        detail: { leaseId: "lease-1" },
      }),
    ).toThrowError(/COORDINATOR_TERM_STARTED/);
    expect(countJournalEntries(store)).toBe(0);
    expect(verifyJournal(store).state).toBe("UNINITIALISED");
  });

  it("rejects a genesis row without a valid chain identity", () => {
    const { store } = newStore();
    expect(() =>
      appendJournalEntry(store, {
        atUtc: AT,
        type: "COORDINATOR_TERM_STARTED",
        subject: "coordinator-1",
        detail: { epoch: 1, previousEpoch: null, previousInstanceId: null },
      }),
    ).toThrowError(/chain ID|JOURNAL_CORRUPT/);
    expect(countJournalEntries(store)).toBe(0);
  });

  it("detects a rewritten detail", () => {
    const { store } = newStore();
    appendThree(store);

    store.db
      .prepare("UPDATE journal_entry SET detail = ? WHERE seq = 2")
      .run('{"leaseId":"lease-9","generation":9}');

    expect(() => verifyJournal(store)).toThrowError(/JOURNAL_CORRUPT/);
    expect(journalVerifies(store)).toBe(false);
  });

  it("detects a rewritten entry type", () => {
    const { store } = newStore();
    appendThree(store);

    store.db
      .prepare("UPDATE journal_entry SET entry_type = 'OPERATION_COMPLETED' WHERE seq = 3")
      .run();

    expect(() => verifyJournal(store)).toThrowError(/JOURNAL_CORRUPT/);
  });

  it("detects a removed middle entry as a sequence gap", () => {
    const { store } = newStore();
    appendThree(store);

    store.db.prepare("DELETE FROM journal_entry WHERE seq = 2").run();

    expect(() => verifyJournal(store)).toThrowError(/JOURNAL_CORRUPT/);
  });

  it("detects a truncated tail through the head row", () => {
    const { store } = newStore();
    appendThree(store);

    store.db.prepare("DELETE FROM journal_entry WHERE seq = 3").run();

    expect(() => verifyJournal(store)).toThrowError(/HEAD_MISMATCH/);
  });

  it("detects a forged head hash", () => {
    const { store } = newStore();
    appendThree(store);

    store.db.prepare("UPDATE journal_head SET head_hash = ? WHERE singleton = 1").run("f".repeat(64));

    expect(() => verifyJournal(store)).toThrowError(/HEAD_MISMATCH/);
  });

  it("reports a concurrent sequence extension as corruption and rolls back", () => {
    const { store } = newStore();
    const { a } = appendThree(store);

    // Simulate a writer that extended the chain but whose head update lost the
    // race: the next append computes seq 2 and collides on the primary key.
    store.db
      .prepare("UPDATE journal_head SET seq = 1, head_hash = ? WHERE singleton = 1")
      .run(a.hash);

    expect(() =>
      appendJournalEntry(store, {
        atUtc: AT + 10,
        type: "COMMAND_ACCEPTED",
        subject: "lease-1",
        detail: { commandSeq: 2, msgId: "m-2" },
      }),
    ).toThrowError(/JOURNAL_CORRUPT/);

    expect(countJournalEntries(store)).toBe(3);
    expect(readJournalHead(store)).toEqual({ seq: 1, headHash: a.hash });
  });

  it("refuses an entry whose detail cannot be canonicalised, changing nothing", () => {
    const { store } = newStore();
    appendThree(store);
    const before = countJournalEntries(store);
    const headBefore = readJournalHead(store);

    expect(() =>
      appendJournalEntry(store, {
        atUtc: AT + 10,
        type: "OPERATION_COMPLETED",
        subject: "worker-a",
        detail: { value: undefined },
      }),
    ).toThrowError(/CANONICALIZE_UNSUPPORTED/);

    expect(countJournalEntries(store)).toBe(before);
    expect(readJournalHead(store)).toEqual(headBefore);
    expect(() => verifyJournal(store)).not.toThrow();
  });

  it("persists and re-verifies after a restart", () => {
    const { store, dir } = newStore();
    const { c } = appendThree(store);
    store.close();

    const reopened = openFenceStore(join(dir, "fence.db"));
    openStores.push(reopened);

    expect(readJournalHead(reopened).headHash).toBe(c.hash);
    expect(verifyJournal(reopened).entries).toBe(3);
  });

  it("verifies a historical scheme-1 row without rewriting it", () => {
    const { store } = newStore();
    const detail = '{"epoch":1}';
    const hash = journalEntryHash({
      prevHash: JOURNAL_GENESIS_HASH,
      seq: 1,
      atUtc: AT,
      type: "COORDINATOR_TERM_STARTED",
      subject: "legacy-coordinator",
      detail,
      scheme: 1,
    });
    store.db
      .prepare(
        `INSERT INTO journal_entry (seq, prev_hash, entry_hash, at_utc, entry_type, subject, detail, hash_scheme)
         VALUES (1, ?, ?, ?, 'COORDINATOR_TERM_STARTED', 'legacy-coordinator', ?, 1)`,
      )
      .run(JOURNAL_GENESIS_HASH, hash, AT, detail);
    store.db.prepare("UPDATE journal_head SET seq = 1, head_hash = ? WHERE singleton = 1").run(hash);

    expect(verifyJournal(store)).toMatchObject({ state: "VERIFIED", entries: 1, headSeq: 1 });
    expect(readJournalEntries(store)[0]?.scheme).toBe(1);
  });

  it("migrates a v1 store without rewriting historical rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "exnessai-journal-v1-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "v1.db");

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE fence_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE journal_entry (
        seq INTEGER PRIMARY KEY CHECK (seq >= 1),
        prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, at_utc INTEGER NOT NULL,
        entry_type TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE TABLE journal_head (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        seq INTEGER NOT NULL CHECK (seq >= 0), head_hash TEXT NOT NULL);
    `);
    legacy.prepare("INSERT INTO fence_meta (key, value) VALUES ('schema_version', '1')").run();
    const detail = '{"epoch":1}';
    const hash = journalEntryHash({
      prevHash: JOURNAL_GENESIS_HASH,
      seq: 1,
      atUtc: AT,
      type: "COORDINATOR_TERM_STARTED",
      subject: "legacy-coordinator",
      detail,
      scheme: 1,
    });
    legacy
      .prepare(
        `INSERT INTO journal_entry (seq, prev_hash, entry_hash, at_utc, entry_type, subject, detail)
         VALUES (1, ?, ?, ?, 'COORDINATOR_TERM_STARTED', 'legacy-coordinator', ?)`,
      )
      .run(JOURNAL_GENESIS_HASH, hash, AT, detail);
    legacy.prepare("INSERT INTO journal_head (singleton, seq, head_hash) VALUES (1, 1, ?)").run(hash);
    legacy.close();

    const migrated = openFenceStore(dbPath);
    openStores.push(migrated);

    const version = migrated.db
      .prepare("SELECT value FROM fence_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(version.value).toBe("2");
    const columns = migrated.db.prepare("PRAGMA table_info(journal_entry)").all() as { name: string }[];
    expect(columns.map((c) => c.name)).toContain("hash_scheme");
    expect(checkRowScheme(migrated)).toBe(1);
    const quarantine = migrated.db
      .prepare("SELECT status FROM quarantine_state WHERE singleton = 1")
      .get() as { status: string } | undefined;
    expect(quarantine).toEqual({ status: "CLEAR" });
    expect(verifyJournal(migrated)).toMatchObject({ state: "VERIFIED", entries: 1 });
  });
});

function checkRowScheme(store: FenceStore): number {
  const row = store.db.prepare("SELECT hash_scheme FROM journal_entry WHERE seq = 1").get() as {
    hash_scheme: number;
  };
  return row.hash_scheme;
}

describe("chain identity (D2)", () => {
  it("uses scheme-2 domain separation while preserving scheme-1 hashes", () => {
    const input = {
      prevHash: JOURNAL_GENESIS_HASH,
      seq: 1,
      atUtc: AT,
      type: "COORDINATOR_TERM_STARTED" as const,
      subject: "coordinator-1",
      detail: '{"a":1}',
    };
    expect(journalEntryHash({ ...input, scheme: 2 })).not.toBe(
      journalEntryHash({ ...input, scheme: 1 }),
    );
    expect(journalEntryHash({ ...input, scheme: 1 })).toBe(
      journalEntryHash({ ...input, scheme: 1 }),
    );
  });

  it("opens the store in exclusive locking mode with WAL", () => {
    const { store } = newStore();
    expect(store.db.pragma("locking_mode", { simple: true })).toBe("exclusive");
    expect(store.db.pragma("journal_mode", { simple: true })).toBe("wal");
  });

  it("builds canonical ULID + lowercase epoch suffix and rejects epoch overflow", () => {
    const ulid = "01JDX8YV9ABCDEF0123456789A";
    expect(generateChainId(1, AT)).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}-[0-9a-f]{8}$/);
    expect(buildChainId(ulid, 1)).toBe(`${ulid}-00000001`);
    expect(buildChainId(ulid, 0xffffffff)).toBe(`${ulid}-ffffffff`);
    expect(() => buildChainId(ulid, 0x100000000)).toThrowError(/STALE_EPOCH/);
    expect(() => buildChainId(ulid, 0)).toThrowError(/STALE_EPOCH/);
    expect(() => generateChainId(1, -1)).toThrowError(/JOURNAL_CORRUPT/);
    expect(() => generateChainId(1, 2 ** 48)).toThrowError(/JOURNAL_CORRUPT/);
  });

  it("rejects malformed chain identifiers", () => {
    expect(() => parseChainId("01JDX8YV9ABCDEF0123456789-00000001")).toThrowError(/JOURNAL_CORRUPT/);
    expect(() => parseChainId("01JDX8YV9ABCDEF012345678IA-00000001")).toThrowError(/JOURNAL_CORRUPT/);
    expect(() => parseChainId("01JDX8YV9ABCDEF0123456789A-0000000A")).toThrowError(/JOURNAL_CORRUPT/);
  });

  it("persists chain identity write-once", () => {
    const { store } = newStore();
    const first = generateChainId(1, AT);
    const second = generateChainId(1, AT + 1);
    expect(initializeJournalChain(store, first)).toBe(first);
    expect(initializeJournalChain(store, first)).toBe(first);
    expect(readJournalChainId(store)).toBe(first);
    expect(() => initializeJournalChain(store, second)).toThrowError(/write-once/);
  });
});
