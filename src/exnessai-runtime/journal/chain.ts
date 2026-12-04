/**
 * Hash-chained security journal.
 *
 * Every authority-relevant event is appended inside the same database
 * transaction as the state change it describes, so an operator cannot observe a
 * new lease with no grant entry, or a completed dispatch with no completion
 * entry.
 *
 * The chain is append-only by construction: `seq` is the primary key, each row
 * stores its predecessor's hash, and `journal_head` must equal the last row.
 * A rewritten history is detectable, not prevented — prevention would require
 * an external witness, which this batch does not implement.
 *
 * The hash covers the exact stored detail text, not a re-serialisation of a
 * parsed value, so verification is byte-exact.
 */

import { canonicalize } from "../canonical.js";
import { fault, RuntimeFault } from "../errors.js";
import { JOURNAL_GENESIS_HASH } from "../protocol.js";
import type { FenceStore } from "../fence/store.js";
import { generateChainId, parseChainId } from "./chain-id.js";
import {
  JOURNAL_CHAIN_ID_KEY,
  JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED,
  journalEntryHash,
  parseGenesisDetail,
  readJournalChainId,
  readJournalHead,
  type JournalEntry,
  type JournalEntryType,
  type JournalHashScheme,
} from "./hash.js";
import { verifyJournal } from "./verify.js";

/**
 * Backward-compatible re-export surface. Existing callers import these from
 * `chain.js`; the implementations now live in the leaf `hash.js` module so
 * `verify.ts` can use them without importing `chain.ts`.
 */
export {
  JOURNAL_CHAIN_ID_KEY,
  JOURNAL_ENTRY_TYPES,
  JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED,
  JOURNAL_HASH_SCHEME_LEGACY,
  journalEntryHash,
  parseGenesisDetail,
  readJournalChainId,
  readJournalEntries,
  readJournalHead,
  type JournalEntry,
  type JournalEntryType,
  type JournalGenesisDetail,
  type JournalHashScheme,
  type JournalHead,
} from "./hash.js";

/**
 * Write-once primitive. The caller must already hold the guarded write
 * transaction; this helper performs no quarantine or integrity check itself.
 * A second, different value is a conflict, not an update: the identity binds
 * every receipt and manifest issued for this journal, so silently re-keying it
 * would invalidate that evidence.
 */
function writeJournalChainId(store: FenceStore, candidate: string): string {
  const existing = readJournalChainId(store);
  if (existing !== null) {
    if (existing !== candidate) {
      throw fault(
        "JOURNAL_CORRUPT",
        `chain identity is write-once: stored ${existing} cannot be replaced by ${candidate}`,
      );
    }
    return existing;
  }
  store.db
    .prepare("INSERT INTO fence_meta (key, value) VALUES (?, ?)")
    .run(JOURNAL_CHAIN_ID_KEY, candidate);
  return candidate;
}

/**
 * Persist the chain identity once, under the same guard as `appendJournalEntry`.
 *
 * This function is exported and can be called directly, so it cannot assume the
 * caller checked quarantine or journal integrity. Both checks run inside
 * `store.immediate`; a nested call (from `appendJournalEntry` or a coordinator
 * term) becomes a savepoint, so a failure rolls back only this step within the
 * caller's atomic unit.
 */
export function initializeJournalChain(store: FenceStore, chainId: string): string {
  const candidate = parseChainId(chainId).value;
  return store.immediate(() => {
    assertJournalWritable(store);
    verifyJournalForAppend(store);
    return writeJournalChainId(store, candidate);
  });
}

/**
 * Return the persisted chain ID, generating and pinning one when absent. The
 * read is guarded as well: an existing identity must not be handed out from a
 * quarantined or corrupt store merely because no write appears necessary.
 */
export function ensureJournalChain(store: FenceStore, epoch: number, atUtc: number): string {
  return store.immediate(() => {
    assertJournalWritable(store);
    verifyJournalForAppend(store);
    const existing = readJournalChainId(store);
    if (existing !== null) return existing;
    return writeJournalChainId(store, generateChainId(epoch, atUtc));
  });
}

export interface AppendJournalInput {
  readonly atUtc: number;
  readonly type: JournalEntryType;
  readonly subject: string;
  /** Any canonicalisable value. Stored as canonical JSON text. */
  readonly detail: unknown;
}

/**
 * SQLite constraint detection local to this module. Keeping it here (rather
 * than importing the store helper) lets the store import `verifyJournal`
 * without a runtime module cycle.
 */
function isConstraintViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT");
}

/**
 * Durable quarantine gate for every journal append. A missing quarantine table
 * is not treated as "clear": an existing store without the D4 schema is
 * ambiguous and must fail closed.
 */
function assertJournalWritable(store: FenceStore): void {
  const table = store.db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'quarantine_state'",
    )
    .get() as { present: number } | undefined;
  if (table === undefined) {
    throw fault("JOURNAL_CORRUPT", "quarantine state table is missing; refusing journal append");
  }

  const row = store.db
    .prepare("SELECT status, alert_code, reason FROM quarantine_state WHERE singleton = 1")
    .get() as
    | { status: "CLEAR" | "QUARANTINED"; alert_code: string | null; reason: string | null }
    | undefined;
  if (row === undefined) {
    // An initialized store always carries the singleton row (see the store
    // initialization contract). Its absence on an append is ambiguous history,
    // not a licence to assume CLEAR.
    throw fault(
      "JOURNAL_CORRUPT",
      "quarantine state row is missing; refusing journal append",
    );
  }
  if (row.status === "QUARANTINED") {
    throw fault(
      "JOURNAL_CORRUPT",
      `journal is quarantined (${row.alert_code ?? "no alert code"}): ${row.reason ?? "unknown reason"}`,
    );
  }
}

/**
 * Re-verify the complete chain at append time. A prior check (for example the
 * gateway's pre-submit check) is not evidence about this transaction; only this
 * read is. Any verification fault is normalized to `JOURNAL_CORRUPT` so callers
 * have one append-rejection code.
 */
function verifyJournalForAppend(store: FenceStore): void {
  try {
    verifyJournal(store);
  } catch (error) {
    if (error instanceof RuntimeFault && error.code === "JOURNAL_CORRUPT") {
      throw error;
    }
    if (error instanceof RuntimeFault) {
      throw fault("JOURNAL_CORRUPT", `journal integrity check failed: ${error.message}`);
    }
    throw error;
  }
}

/**
 * The only journal append primitive. The quarantine check, authoritative chain
 * verification, and insert all run inside one `BEGIN IMMEDIATE` transaction
 * (or a savepoint in the caller's transaction), so a competing writer cannot
 * change the authoritative state between the check and the append.
 */
export function appendJournalEntry(store: FenceStore, input: AppendJournalInput): JournalEntry {
  if (!Number.isSafeInteger(input.atUtc) || input.atUtc < 0) {
    throw fault("JOURNAL_CORRUPT", "journal entry timestamp is invalid");
  }
  if (typeof input.subject !== "string" || input.subject.length === 0) {
    throw fault("JOURNAL_CORRUPT", "journal entry subject is required");
  }

  return store.immediate(() => {
    assertJournalWritable(store);
    verifyJournalForAppend(store);

    const head = readJournalHead(store);
    const seq = head.seq + 1;
    const prevHash = head.seq === 0 ? JOURNAL_GENESIS_HASH : head.headHash;
    const detail = canonicalize(input.detail);
    const scheme: JournalHashScheme = JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED;

    if (seq === 1) {
      if (input.type !== "COORDINATOR_TERM_STARTED") {
        throw fault(
          "JOURNAL_CORRUPT",
          `the first journal entry must be COORDINATOR_TERM_STARTED, not ${input.type}`,
        );
      }
      const genesis = parseGenesisDetail(detail);
      initializeJournalChain(store, genesis.chainId);
    }

    const hash = journalEntryHash({
      prevHash,
      seq,
      atUtc: input.atUtc,
      type: input.type,
      subject: input.subject,
      detail,
      scheme,
    });

    try {
      store.db
        .prepare(
          `INSERT INTO journal_entry (seq, prev_hash, entry_hash, at_utc, entry_type, subject, detail, hash_scheme)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(seq, prevHash, hash, input.atUtc, input.type, input.subject, detail, scheme);
    } catch (error) {
      if (isConstraintViolation(error)) {
        throw fault("JOURNAL_CORRUPT", "journal sequence was extended concurrently");
      }
      throw error;
    }

    store.db
      .prepare("UPDATE journal_head SET seq = ?, head_hash = ? WHERE singleton = 1")
      .run(seq, hash);

    return Object.freeze({
      seq,
      prevHash,
      hash,
      atUtc: input.atUtc,
      type: input.type,
      subject: input.subject,
      detail,
      scheme,
    });
  });
}

export function countJournalEntries(store: FenceStore): number {
  const row = store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry").get() as { n: number };
  return row.n;
}
