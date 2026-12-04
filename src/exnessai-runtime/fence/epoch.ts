/**
 * Coordinator term and durable epoch.
 *
 * Epoch is the authority for "which coordinator incarnation may act". It is
 * stored in the same database as the leases it protects, and it only increases.
 * Holding a pre-existing named mutex, or winning a race at startup, is never
 * evidence that this term owns the durable state — the committed row is.
 *
 * A restart begins a new term with `epoch + 1`. The previous term's leases are
 * fenced by that increment even before they are explicitly revoked, because
 * every lease carries the epoch it was granted under.
 */

import { fault } from "../errors.js";
import { assertCoordinatorInstanceId } from "../identity.js";
import { appendJournalEntry, ensureJournalChain, readJournalChainId } from "../journal/chain.js";
import type { FenceStore } from "./store.js";

export interface CoordinatorTerm {
  readonly coordinatorInstanceId: string;
  readonly epoch: number;
  readonly startedAtUtc: number;
}

function assertTimestamp(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw fault("STALE_EPOCH", `${name} is not a valid timestamp`);
  }
}

export function readCoordinatorTerm(store: FenceStore): CoordinatorTerm {
  const row = store.db
    .prepare(
      "SELECT coordinator_instance_id, epoch, started_at_utc FROM coordinator_term WHERE singleton = 1",
    )
    .get() as
    | { coordinator_instance_id: string; epoch: number; started_at_utc: number }
    | undefined;

  if (row === undefined) {
    throw fault("STALE_EPOCH", "no coordinator term has been established");
  }

  return Object.freeze({
    coordinatorInstanceId: row.coordinator_instance_id,
    epoch: row.epoch,
    startedAtUtc: row.started_at_utc,
  });
}

/**
 * Commit a new term. Returns the committed term, which is the only value a
 * caller may use to authenticate itself afterwards; an in-memory guess is not
 * authority.
 */
export function beginCoordinatorTerm(
  store: FenceStore,
  coordinatorInstanceId: string,
  atUtc: number,
): CoordinatorTerm {
  assertCoordinatorInstanceId(coordinatorInstanceId);
  assertTimestamp(atUtc, "atUtc");

  return store.immediate(() => {
    const previous = store.db
      .prepare(
        "SELECT coordinator_instance_id, epoch FROM coordinator_term WHERE singleton = 1",
      )
      .get() as { coordinator_instance_id: string; epoch: number } | undefined;

    const epoch = previous === undefined ? 1 : previous.epoch + 1;

    // The first term establishes the genesis row, which must be bound to the
    // write-once chain identity. Later terms reuse the persisted identity.
    const chainId =
      previous === undefined
        ? ensureJournalChain(store, 1, atUtc)
        : readJournalChainId(store) ?? ensureJournalChain(store, epoch, atUtc);

    store.db
      .prepare(
        `INSERT INTO coordinator_term (singleton, coordinator_instance_id, epoch, started_at_utc)
         VALUES (1, ?, ?, ?)
         ON CONFLICT (singleton) DO UPDATE SET
           coordinator_instance_id = excluded.coordinator_instance_id,
           epoch = excluded.epoch,
           started_at_utc = excluded.started_at_utc`,
      )
      .run(coordinatorInstanceId, epoch, atUtc);

    appendJournalEntry(store, {
      atUtc,
      type: "COORDINATOR_TERM_STARTED",
      subject: coordinatorInstanceId,
      detail: {
        chainId,
        epoch,
        previousEpoch: previous?.epoch ?? null,
        previousInstanceId: previous?.coordinator_instance_id ?? null,
      },
    });

    return Object.freeze({ coordinatorInstanceId, epoch, startedAtUtc: atUtc });
  });
}

/**
 * A presented epoch must equal the committed epoch exactly. Behind means a
 * superseded coordinator; ahead means an uncommitted claim. There is no
 * "close enough" and no automatic catch-up.
 */
export function assertEpochCurrent(term: CoordinatorTerm, presentedEpoch: number): void {
  if (!Number.isSafeInteger(presentedEpoch) || presentedEpoch < 1) {
    throw fault("STALE_EPOCH", "presented epoch is not a positive integer");
  }
  if (presentedEpoch < term.epoch) {
    throw fault("STALE_EPOCH", `epoch ${presentedEpoch} predates committed epoch ${term.epoch}`);
  }
  if (presentedEpoch > term.epoch) {
    throw fault("FUTURE_EPOCH", `epoch ${presentedEpoch} exceeds committed epoch ${term.epoch}`);
  }
}

export function assertInstanceCurrent(term: CoordinatorTerm, presentedInstanceId: string): void {
  if (presentedInstanceId !== term.coordinatorInstanceId) {
    throw fault("WRONG_INSTANCE", "presented instance is not the current term owner");
  }
}
