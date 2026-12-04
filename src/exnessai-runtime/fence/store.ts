/**
 * Durable fence store.
 *
 * Option B gives the coordinator the only durable state: epoch, leases,
 * command-sequence high-water marks, dispatch intent and the security journal.
 * The worker holds none of this and cannot mint any of it, so a message is
 * either validated against state the worker cannot forge, or rejected.
 *
 * The store is a single writer per database file. Concurrency between
 * transactions is handled with `BEGIN IMMEDIATE`, which takes the write lock at
 * the start rather than at first write; a nested call becomes a savepoint so a
 * composed operation (guard → replay → journal) is one atomic unit.
 *
 * Nothing here implements process or OS isolation. `ck` between two processes
 * sharing one file is not prevented by this module; Stage 9 is not
 * implemented and is not claimed.
 */

import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { fault } from "../errors.js";
import { JOURNAL_GENESIS_HASH } from "../protocol.js";
import { verifyJournal } from "../journal/verify.js";

/** Raised in a `fence_meta` row. A mismatch is a migration, never a silent upgrade. */
export const FENCE_SCHEMA_VERSION = 2;

export const FENCE_TABLES = Object.freeze([
  "fence_meta",
  "coordinator_term",
  "lease",
  "replay",
  "idempotency",
  "journal_entry",
  "journal_head",
  "quarantine_state",
  "quarantine_evidence",
] as const);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS fence_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS coordinator_term (
  singleton              INTEGER PRIMARY KEY CHECK (singleton = 1),
  coordinator_instance_id TEXT NOT NULL,
  epoch                   INTEGER NOT NULL CHECK (epoch >= 1),
  started_at_utc          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lease (
  lease_id                TEXT PRIMARY KEY,
  service_id              TEXT NOT NULL,
  generation              INTEGER NOT NULL CHECK (generation >= 1),
  coordinator_instance_id TEXT NOT NULL,
  coordinator_epoch       INTEGER NOT NULL CHECK (coordinator_epoch >= 1),
  granted_at_utc          INTEGER NOT NULL,
  expires_at_utc          INTEGER NOT NULL,
  revoked_at_utc          INTEGER,
  UNIQUE (service_id, generation)
);

CREATE TABLE IF NOT EXISTS replay (
  lease_id     TEXT NOT NULL,
  command_seq  INTEGER NOT NULL CHECK (command_seq >= 1),
  msg_id       TEXT NOT NULL,
  seen_at_utc  INTEGER NOT NULL,
  PRIMARY KEY (lease_id, command_seq),
  UNIQUE (msg_id),
  FOREIGN KEY (lease_id) REFERENCES lease (lease_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS idempotency (
  service_id      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation       TEXT NOT NULL,
  payload_digest  TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('PENDING', 'COMPLETED', 'INDETERMINATE')),
  dispatch_id     TEXT NOT NULL,
  attempt         INTEGER NOT NULL CHECK (attempt >= 1),
  result_json     TEXT,
  result_digest   TEXT,
  created_at_utc  INTEGER NOT NULL,
  updated_at_utc  INTEGER NOT NULL,
  PRIMARY KEY (service_id, idempotency_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS journal_entry (
  seq          INTEGER PRIMARY KEY CHECK (seq >= 1),
  prev_hash    TEXT NOT NULL,
  entry_hash   TEXT NOT NULL,
  at_utc       INTEGER NOT NULL,
  entry_type   TEXT NOT NULL,
  subject      TEXT NOT NULL,
  detail       TEXT NOT NULL,
  hash_scheme  INTEGER NOT NULL DEFAULT 2 CHECK (hash_scheme IN (1, 2))
);

CREATE TABLE IF NOT EXISTS journal_head (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  seq       INTEGER NOT NULL CHECK (seq >= 0),
  head_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quarantine_state (
  singleton       INTEGER PRIMARY KEY CHECK (singleton = 1),
  status          TEXT NOT NULL CHECK (status IN ('CLEAR', 'QUARANTINED')),
  reason          TEXT,
  at_utc          INTEGER,
  snapshot_path   TEXT,
  head_seq        INTEGER,
  row_count       INTEGER,
  alert_code      TEXT,
  evidence_digest TEXT
);

CREATE TABLE IF NOT EXISTS quarantine_evidence (
  seq           INTEGER PRIMARY KEY,
  entry_hash    TEXT NOT NULL,
  observed_json TEXT NOT NULL
);
`;

export interface FenceStoreOptions {
  readonly path: string;
}

/**
 * Thin, explicit wrapper. There is no global singleton and no module-level
 * connection: a caller must hold the handle to reach the state.
 */
export class FenceStore {
  readonly db: BetterSqlite3.Database;
  readonly path: string;
  private depth = 0;
  /**
   * Set when opening an already-quarantined database, and when this connection
   * activates quarantine. It is derived from durable state on every open; it is
   * not a substitute for the durable quarantine row.
   */
  private readOnly = false;

  constructor(options: FenceStoreOptions) {
    if (typeof options.path !== "string" || options.path.trim().length === 0) {
      throw fault("SCHEMA_VERSION_MISMATCH", "fence store path is required");
    }
    this.path = options.path;
    this.db = new Database(options.path);
    this.db.pragma("busy_timeout = 5000");

    // Classify durable state before any schema, migration, or head write.
    // `query_only` is a transient connection guard for this window, not a
    // durable lock; the refusal to continue is what protects the store.
    this.db.pragma("query_only = ON");
    try {
      const state = this.classifyExisting();
      if (state === "QUARANTINED") {
        // Leave `query_only` ON and perform no initialization writes. The handle
        // stays usable for read-only inspection and quarantine reporting.
        this.readOnly = true;
        return;
      }
      this.db.pragma("query_only = OFF");
      this.configureConnection();
      this.initialise(state);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * Distinguish a brand-new database from an existing one without writing.
   * Existing stores are verified before initialization; an existing store that
   * cannot be classified or whose journal is corrupt fails closed.
   */
  private classifyExisting(): "NEW" | "CLEAN" | "QUARANTINED" {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];

    if (tables.length === 0) return "NEW";

    const names = new Set(tables.map((row) => row.name));
    if (!names.has("fence_meta")) {
      throw fault("SCHEMA_VERSION_MISMATCH", "existing database is not a fence store");
    }

    const version = this.readSchemaVersion();
    if (version === null) {
      throw fault("SCHEMA_VERSION_MISMATCH", "existing fence store has no schema version");
    }
    if (version !== "1" && version !== String(FENCE_SCHEMA_VERSION)) {
      throw fault(
        "SCHEMA_VERSION_MISMATCH",
        `store schema ${version} does not match ${FENCE_SCHEMA_VERSION}`,
      );
    }

    if (version === String(FENCE_SCHEMA_VERSION)) {
      // Current-schema stores always have an explicit quarantine row. A
      // missing table or row is ambiguous history and must fail closed; it is
      // never silently treated as CLEAR or repaired on open.
      if (!names.has("quarantine_state")) {
        throw fault(
          "JOURNAL_CORRUPT",
          "existing fence store is missing the quarantine state table; refusing to treat it as clear",
        );
      }
      const row = this.db
        .prepare("SELECT status FROM quarantine_state WHERE singleton = 1")
        .get() as { status: "CLEAR" | "QUARANTINED" } | undefined;
      if (row === undefined) {
        throw fault(
          "JOURNAL_CORRUPT",
          "existing fence store is missing the quarantine state row; refusing to repair it",
        );
      }
      if (row.status === "QUARANTINED") return "QUARANTINED";
    } else if (names.has("quarantine_state")) {
      // A v1 store predates D4 and may have no table; if it does carry a
      // persisted QUARANTINED row, that row stays authoritative.
      const row = this.db
        .prepare("SELECT status FROM quarantine_state WHERE singleton = 1")
        .get() as { status: "CLEAR" | "QUARANTINED" } | undefined;
      if (row?.status === "QUARANTINED") return "QUARANTINED";
    }

    // A legitimate store always carries both journal tables. Missing tables are
    // ambiguous history, not a clean database to reinitialize.
    if (!names.has("journal_head") || !names.has("journal_entry")) {
      throw fault("JOURNAL_CORRUPT", "existing fence store is missing journal tables");
    }

    return "CLEAN";
  }

  private readSchemaVersion(): string | null {
    const row = this.db
      .prepare("SELECT value FROM fence_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  private configureConnection(): void {
    // D7: one writer owns the file for the connection lifetime. `locking_mode`
    // must be set before `journal_mode`; both are per-connection. This is not
    // filesystem ACL security and does not stop another process that can open
    // the same path — see the module header.
    this.db.pragma("locking_mode = EXCLUSIVE");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("foreign_keys = ON");
  }

  private initialise(state: "NEW" | "CLEAN"): void {
    this.immediate(() => {
      let migratedFromV1 = false;
      if (state === "CLEAN") {
        if (this.readSchemaVersion() === "1") {
          this.migrateV1ToV2();
          migratedFromV1 = true;
        }
        // Verify before any schema or head write. For a v1 store the additive
        // migration runs first; a verification failure rolls it back with this
        // transaction, so a corrupt journal is not silently upgraded.
        verifyJournal(this);
      }

      this.db.exec(SCHEMA_SQL);

      const versionRow = this.db
        .prepare("SELECT value FROM fence_meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;

      if (versionRow === undefined) {
        this.db
          .prepare("INSERT INTO fence_meta (key, value) VALUES ('schema_version', ?)")
          .run(String(FENCE_SCHEMA_VERSION));
      } else if (versionRow.value === "1") {
        this.migrateV1ToV2();
        migratedFromV1 = true;
      } else if (versionRow.value !== String(FENCE_SCHEMA_VERSION)) {
        throw fault(
          "SCHEMA_VERSION_MISMATCH",
          `store schema ${versionRow.value} does not match ${FENCE_SCHEMA_VERSION}`,
        );
      }

      this.initialiseQuarantineState(state, migratedFromV1);

      const head = this.db
        .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
        .get() as { seq: number; head_hash: string } | undefined;

      if (head === undefined) {
        this.db
          .prepare("INSERT INTO journal_head (singleton, seq, head_hash) VALUES (1, 0, ?)")
          .run(JOURNAL_GENESIS_HASH);
      } else if (head.seq < 0 || head.head_hash.length !== JOURNAL_GENESIS_HASH.length) {
        throw fault("JOURNAL_CORRUPT", "journal head row is malformed");
      }
    });
  }

  /**
   * Quarantine-state initialization contract.
   *
   * - NEW: the store is genuinely new, so an explicit CLEAR singleton row is
   *   created in the same transaction that creates the schema.
   * - v1 migration: the schema predates D4, so no quarantine evidence could
   *   exist; the migration creates the row once.
   * - existing current-schema store: the row must already exist. It is never
   *   recreated, because a deleted row is ambiguous and may be evidence of
   *   tampering. `classifyExisting` already rejects this case; this is the
   *   in-transaction backstop.
   */
  private initialiseQuarantineState(
    state: "NEW" | "CLEAN",
    migratedFromV1: boolean,
  ): void {
    if (state === "NEW" || migratedFromV1) {
      this.db
        .prepare(
          `INSERT INTO quarantine_state (singleton, status)
           VALUES (1, 'CLEAR')
           ON CONFLICT (singleton) DO NOTHING`,
        )
        .run();
      return;
    }

    const row = this.db
      .prepare("SELECT status FROM quarantine_state WHERE singleton = 1")
      .get() as { status: "CLEAR" | "QUARANTINED" } | undefined;
    if (row === undefined) {
      throw fault(
        "JOURNAL_CORRUPT",
        "existing fence store is missing the quarantine state row; refusing to repair it",
      );
    }
  }

  /** True when this handle was opened from, or later locked by, quarantine. */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * Called when this handle must stop writing (quarantine or integrity failure).
   *
   * The in-process flag is set first so `immediate()` refuses writes even if
   * SQLite refuses the connection-level pragma; the flag is the authoritative
   * refusal for this handle. `PRAGMA query_only = ON` is then requested so a
   * direct SQL write through the same connection also fails. Repeated calls are
   * harmless.
   *
   * This does not stop code that can reach `store.db` and reset the pragma.
   * Handle encapsulation (F-06) is out of scope.
   */
  markReadOnly(): void {
    this.readOnly = true;
    try {
      this.db.pragma("query_only = ON");
    } catch {
      // The in-process flag still blocks `immediate()`. We deliberately do not
      // mask the original integrity fault with a secondary pragma failure.
    }
  }

  /**
   * D1 migration. Existing rows keep scheme 1 and therefore keep their exact
   * historical hashes; only rows written after this migration use scheme 2.
   * The column is added with a default, so no row is rewritten.
   */
  private migrateV1ToV2(): void {
    const columns = this.db.prepare("PRAGMA table_info(journal_entry)").all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === "hash_scheme")) {
      this.db.exec(
        "ALTER TABLE journal_entry ADD COLUMN hash_scheme INTEGER NOT NULL DEFAULT 1",
      );
    }
    this.db
      .prepare("UPDATE fence_meta SET value = ? WHERE key = 'schema_version'")
      .run(String(FENCE_SCHEMA_VERSION));
  }

  /**
   * Run `fn` inside one write transaction.
   *
   * The first entry takes `BEGIN IMMEDIATE`; nested entries take a named
   * savepoint. The depth counter exists because better-sqlite3's own
   * `transaction()` wrapper refuses to nest, and relying on its behaviour would
   * make composition order-dependent.
   */
  immediate<T>(fn: () => T): T {
    if (this.readOnly) {
      throw fault(
        "JOURNAL_CORRUPT",
        "fence store is read-only: journal quarantine or integrity failure is active",
      );
    }
    const nested = this.depth > 0 || this.db.inTransaction;
    const savepoint = `fence_sp_${this.depth}`;

    if (nested) {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    } else {
      this.db.exec("BEGIN IMMEDIATE");
    }
    this.depth += 1;

    try {
      const result = fn();
      this.depth -= 1;
      if (nested) {
        this.db.exec(`RELEASE ${savepoint}`);
      } else {
        this.db.exec("COMMIT");
      }
      return result;
    } catch (error) {
      this.depth -= 1;
      if (nested) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          // A savepoint that was already released cannot be rolled back; the
          // original fault remains the meaningful failure.
        }
      } else {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // SQLite may already have rolled back after a hard constraint fault.
        }
      }
      throw error;
    }
  }

  /** Read-only helper; still inside no transaction, so the caller decides atomicity. */
  read<T>(fn: () => T): T {
    return fn();
  }

  close(): void {
    this.db.close();
  }
}

export function openFenceStore(path: string): FenceStore {
  return new FenceStore({ path });
}

export function fenceStoreIntegrity(store: FenceStore): string {
  const rows = store.db.pragma("integrity_check") as { integrity_check: string }[];
  return rows.length > 0 ? rows[0]!.integrity_check : "unknown";
}

export type SqliteConstraintKind =
  | "PRIMARYKEY"
  | "UNIQUE"
  | "FOREIGNKEY"
  | "CHECK"
  | "NOTNULL"
  | "OTHER";

const SQLITE_CONSTRAINT_CODES: ReadonlySet<string> = new Set([
  "SQLITE_CONSTRAINT",
  "SQLITE_CONSTRAINT_PRIMARYKEY",
  "SQLITE_CONSTRAINT_UNIQUE",
  "SQLITE_CONSTRAINT_FOREIGNKEY",
  "SQLITE_CONSTRAINT_CHECK",
  "SQLITE_CONSTRAINT_NOTNULL",
  "SQLITE_CONSTRAINT_TRIGGER",
]);

/**
 * Classify a SQLite constraint violation using the extended result code. Any
 * other error (busy, I/O, corrupt) returns `null` so callers can rethrow it
 * untouched rather than disguising an infrastructure failure as a policy
 * conflict.
 */
export function sqliteConstraintKind(error: unknown): SqliteConstraintKind | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== "string" || !SQLITE_CONSTRAINT_CODES.has(code)) {
    return null;
  }
  switch (code) {
    case "SQLITE_CONSTRAINT_PRIMARYKEY":
      return "PRIMARYKEY";
    case "SQLITE_CONSTRAINT_UNIQUE":
      return "UNIQUE";
    case "SQLITE_CONSTRAINT_FOREIGNKEY":
      return "FOREIGNKEY";
    case "SQLITE_CONSTRAINT_CHECK":
      return "CHECK";
    case "SQLITE_CONSTRAINT_NOTNULL":
      return "NOTNULL";
    default:
      return "OTHER";
  }
}

export function isSqliteConstraintViolation(error: unknown): boolean {
  return sqliteConstraintKind(error) !== null;
}

/**
 * Column names named by SQLite's constraint message, e.g.
 * `["replay.msg_id"]`. Empty when the violation does not name a column.
 */
export function sqliteConstraintTargets(error: unknown): readonly string[] {
  if (!isSqliteConstraintViolation(error)) return [];
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return [];
  const match = /constraint failed: (.+)$/m.exec(message);
  if (match === null || match[1] === undefined) return [];
  return Object.freeze(
    match[1]
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );
}

export function isUniqueViolation(error: unknown): boolean {
  const kind = sqliteConstraintKind(error);
  return kind === "UNIQUE" || kind === "PRIMARYKEY";
}
