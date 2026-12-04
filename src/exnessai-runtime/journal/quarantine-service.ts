/**
 * D4 repository-level journal quarantine boundary.
 *
 * This module is the only supported entry point for production-path journal
 * verification. It wraps the low-level A-7 `verifyOrQuarantineJournal` helper
 * with an injected alert sink and explicit inspection helpers.
 *
 * It deliberately exposes no release, clear, acknowledge, or reset operation.
 * Quarantine remains locked until a separately approved recovery design exists.
 * A journal integrity failure is a hard failure, never a warning.
 *
 * Notification is a descriptor only. No transport, delivery guarantee, or
 * external channel is implemented or claimed.
 */

import { realpathSync, statSync } from "node:fs";
import { fault } from "../errors.js";
import type { FenceStore } from "../fence/store.js";
import { readJournalChainId } from "./chain.js";
import {
  QUARANTINE_ALERT_CODE,
  readQuarantineState,
  verifyOrQuarantineJournal,
  type QuarantineState,
} from "./a7-trust.js";
import type { JournalVerification } from "./verify.js";

/** Notification delivery is always pending: this module cannot deliver alerts. */
export const QUARANTINE_ALERT_DELIVERY = "PENDING_UNAVAILABLE" as const;

export type QuarantineAlertDelivery = typeof QUARANTINE_ALERT_DELIVERY;

/**
 * Injectable alert sink. Implementations are responsible for their own
 * transport. A throwing implementation cannot erase persisted quarantine
 * evidence; the service treats notification as best effort.
 */
export interface QuarantineAlertSink {
  notify(event: QuarantineAlertEvent): void;
}

export interface QuarantineAlertEvent {
  readonly alertCode: string;
  readonly quarantineEventId: string;
  readonly chainId: string | null;
  readonly detectedAtUtc: number;
  readonly evidenceDigest: string | null;
  readonly reason: string;
  readonly delivery: QuarantineAlertDelivery;
}

export interface QuarantineEvidenceRecord {
  readonly seq: number;
  readonly entryHash: string;
  readonly observedJson: string;
}

export type JournalQuarantineCheck =
  | {
      readonly ok: true;
      readonly verification: JournalVerification;
    }
  | {
      readonly ok: false;
      readonly state: QuarantineState;
      readonly cause: unknown;
      readonly alert: QuarantineAlertEvent;
    };

export interface JournalQuarantineServiceOptions {
  /**
   * Forensic snapshot path. Defaults to a sibling of the fence database so a
   * production caller cannot forget to supply one.
   */
  readonly snapshotPath?: string;
  readonly alertSink?: QuarantineAlertSink | null;
  readonly adjacentRows?: number;
}

/**
 * Default snapshot path. It is derived from the store path rather than from a
 * process-wide location so multiple stores cannot overwrite one another.
 */
export function defaultQuarantineSnapshotPath(store: FenceStore): string {
  return `${store.path}.journal.corrupt`;
}

function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

function readChainIdSafely(store: FenceStore): string | null {
  try {
    return readJournalChainId(store);
  } catch {
    return null;
  }
}

/**
 * Physical identity of a file-backed database.
 *
 * `canonicalPath` is the real path after resolving symbolic links and
 * junctions. `device`/`inode` are the filesystem's stable identity when one is
 * available: on Windows these come from the volume serial number and the NTFS
 * file index. They are `null` when the filesystem cannot supply a non-zero
 * value; in that case only canonical-path equality is relied upon.
 */
export interface PhysicalFileIdentity {
  readonly canonicalPath: string;
  readonly device: string | null;
  readonly inode: string | null;
}

type StoreIdentity =
  | { readonly kind: "memory" }
  | { readonly kind: "file"; readonly file: PhysicalFileIdentity }
  | { readonly kind: "unknown" };

function normaliseCanonicalPath(path: string): string {
  const canonical = realpathSync.native(path);
  // Windows paths are case-insensitive and can use either separator; lower-case
  // the canonical real path so aliases cannot split one file into two identities.
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * Resolve a database path to its physical identity without opening it.
 *
 * Returns `null` when the path cannot be resolved or the filesystem supplies no
 * stable metadata. A `null` result is never treated as "same file": callers
 * reject the comparison instead of guessing.
 */
export function resolvePhysicalFileIdentity(path: string): PhysicalFileIdentity | null {
  let canonicalPath: string;
  try {
    canonicalPath = normaliseCanonicalPath(path);
  } catch {
    return null;
  }

  let device: string | null = null;
  let inode: string | null = null;
  try {
    const stat = statSync(canonicalPath, { bigint: true });
    // A zero device/inode is not a usable identity. This is common on
    // filesystems that do not expose stable per-file metadata.
    if (stat.dev !== 0n && stat.ino !== 0n) {
      device = stat.dev.toString();
      inode = stat.ino.toString();
    }
  } catch {
    return null;
  }

  return Object.freeze({ canonicalPath, device, inode });
}

/**
 * Two resolved identities name the same file only when the canonical path
 * matches, or when the filesystem's device/inode pair matches and both are
 * known non-zero. Missing metadata is a rejection, not an assumption.
 */
export function samePhysicalFile(
  a: PhysicalFileIdentity | null,
  b: PhysicalFileIdentity | null,
): boolean {
  if (a === null || b === null) return false;
  if (a.canonicalPath === b.canonicalPath) return true;
  return (
    a.device !== null &&
    b.device !== null &&
    a.inode !== null &&
    b.inode !== null &&
    a.device === b.device &&
    a.inode === b.inode
  );
}

/**
 * Durable database identity. A file-backed store is identified by the resolved
 * main database path plus filesystem metadata; an in-memory store has no
 * durable identity and is only accepted by object identity.
 */
function storeIdentity(store: FenceStore): StoreIdentity {
  let rawPath: string;
  try {
    const rows = store.db.pragma("database_list") as { name: string; file: string }[];
    const main = rows.find((row) => row.name === "main");
    if (main === undefined) return { kind: "unknown" };
    if (main.file.length === 0) return { kind: "memory" };
    rawPath = main.file;
  } catch {
    return { kind: "unknown" };
  }

  const file = resolvePhysicalFileIdentity(rawPath);
  if (file === null) return { kind: "unknown" };
  return Object.freeze({ kind: "file" as const, file });
}

export class JournalQuarantineService {
  private readonly snapshotPath: string;
  private readonly alertSink: QuarantineAlertSink | null;
  private readonly adjacentRows: number | undefined;
  private lastAlertEventId: string | null = null;

  constructor(
    private readonly store: FenceStore,
    options: JournalQuarantineServiceOptions = {},
  ) {
    this.snapshotPath = options.snapshotPath ?? defaultQuarantineSnapshotPath(store);
    this.alertSink = options.alertSink ?? null;
    this.adjacentRows = options.adjacentRows;
  }

  /** Durable quarantine state. Reading an existing quarantine never clears it. */
  inspect(): QuarantineState {
    return readQuarantineState(this.store);
  }

  /**
   * Refuse to let a service bound to one database authorize work on another.
   *
   * Requirements, in order:
   *  1. The exact same object is accepted (the only identity an in-memory store
   *     can have).
   *  2. Both sides must carry a persisted chain identity, and the identities
   *     must match exactly. A missing identity is ambiguous, not "probably the
   *     same", and fails closed.
   *  3. The physical database must match too: a copied file can carry a copied
   *     chain row, so chain equality alone is not sufficient. Paths are
   *     canonicalised (symlinks, junctions, case, separators) and compared with
   *     filesystem identity where the platform supplies it. If reliable file
   *     identity cannot be established, the comparison is rejected.
   *
   * A clean result from a different store must never be treated as a clean
   * result for this one.
   */
  assertSameStore(store: FenceStore): void {
    if (this.store === store) return;

    const boundChainId = readChainIdSafely(this.store);
    const targetChainId = readChainIdSafely(store);
    if (boundChainId === null || targetChainId === null) {
      throw fault(
        "JOURNAL_CORRUPT",
        "quarantine service store binding is missing a journal chain identity",
      );
    }
    if (boundChainId !== targetChainId) {
      throw fault(
        "JOURNAL_CORRUPT",
        "quarantine service is bound to a different journal identity",
      );
    }

    const bound = storeIdentity(this.store);
    const target = storeIdentity(store);
    if (
      bound.kind !== "file" ||
      target.kind !== "file" ||
      !samePhysicalFile(bound.file, target.file)
    ) {
      throw fault(
        "JOURNAL_CORRUPT",
        "quarantine service is bound to a different fence store",
      );
    }
  }

  /** Persisted adjacent evidence rows captured at quarantine time. */
  evidence(): readonly QuarantineEvidenceRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT seq, entry_hash, observed_json
           FROM quarantine_evidence
          ORDER BY seq ASC`,
      )
      .all() as { seq: number; entry_hash: string; observed_json: string }[];
    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          seq: row.seq,
          entryHash: row.entry_hash,
          observedJson: row.observed_json,
        }),
      ),
    );
  }

  /**
   * Verify the journal, or activate quarantine and report a typed failure.
   *
   * An existing quarantine is authoritative: this method never re-verifies a
   * quarantined journal and never clears the state. A verification failure that
   * cannot even be persisted still returns `ok: false`.
   */
  check(): JournalQuarantineCheck {
    const existing = this.inspect();
    if (existing.status === "QUARANTINED") {
      const cause = fault(
        "JOURNAL_CORRUPT",
        `journal is quarantined (${existing.alertCode ?? "no alert code"}): ${existing.reason ?? "unknown reason"}`,
      );
      return Object.freeze({
        ok: false as const,
        state: existing,
        cause,
        alert: this.buildAlert(existing, cause),
      });
    }

    try {
      const verification = verifyOrQuarantineJournal(this.store, this.snapshotPath, {
        adjacentRows: this.adjacentRows,
      });
      return Object.freeze({ ok: true as const, verification });
    } catch (err) {
      const state = this.inspect();
      const alert = this.buildAlert(state, err);
      this.emitAlert(alert);
      return Object.freeze({
        ok: false as const,
        state,
        cause: err,
        alert,
      });
    }
  }

  /**
   * Verify the journal or throw. The cause is the original integrity fault after
   * quarantine has been persisted and the store has been made read-only.
   */
  verify(): JournalVerification {
    const result = this.check();
    if (!result.ok) {
      throw result.cause instanceof Error
        ? result.cause
        : fault("JOURNAL_CORRUPT", messageOf(result.cause));
    }
    return result.verification;
  }

  private buildAlert(state: QuarantineState, cause: unknown): QuarantineAlertEvent {
    const reason = state.reason ?? messageOf(cause);
    const atUtc = state.atUtc ?? Date.now();
    const evidenceDigest = state.evidenceDigest;
    const alertCode = state.alertCode ?? QUARANTINE_ALERT_CODE;
    const eventId = `QRN-${atUtc}-${(evidenceDigest ?? "NOEVIDENCE").slice(0, 12)}`;
    return Object.freeze({
      alertCode,
      quarantineEventId: eventId,
      chainId: readChainIdSafely(this.store),
      detectedAtUtc: atUtc,
      evidenceDigest,
      reason,
      delivery: QUARANTINE_ALERT_DELIVERY,
    });
  }

  /**
   * Best-effort notification. A sink exception is intentionally swallowed:
   * the durable quarantine state and evidence are the security outcome.
   */
  private emitAlert(alert: QuarantineAlertEvent): void {
    if (this.lastAlertEventId === alert.quarantineEventId) return;
    this.lastAlertEventId = alert.quarantineEventId;
    if (this.alertSink === null) return;
    try {
      this.alertSink.notify(alert);
    } catch {
      // Alert delivery is not a security control; persisted quarantine remains.
    }
  }
}

export function createJournalQuarantineService(
  store: FenceStore,
  options: JournalQuarantineServiceOptions = {},
): JournalQuarantineService {
  return new JournalQuarantineService(store, options);
}
