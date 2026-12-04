/**
 * Replay defence.
 *
 * Replay protection is the durable command sequence, not wall-clock expiry.
 * An envelope may still be inside its lifetime and still be a replay; only the
 * committed high-water mark can tell the difference.
 *
 * Per lease, `commandSeq` must strictly increase. Gaps are accepted: a dropped
 * message consumes a sequence number that never arrives, and refusing gaps
 * would turn one lost packet into a permanent stall. Duplicate `msgId` is
 * rejected independently, so a re-signed copy with a fresh sequence cannot be
 * replayed either.
 */

import { fault } from "../errors.js";
import { appendJournalEntry } from "../journal/chain.js";
import {
  isSqliteConstraintViolation,
  sqliteConstraintKind,
  sqliteConstraintTargets,
  type FenceStore,
} from "./store.js";

export interface ReplayRecord {
  readonly leaseId: string;
  readonly commandSeq: number;
  readonly msgId: string;
  readonly seenAtUtc: number;
}

export function readReplayHighWater(store: FenceStore, leaseId: string): number {
  const row = store.db
    .prepare("SELECT MAX(command_seq) AS high_water FROM replay WHERE lease_id = ?")
    .get(leaseId) as { high_water: number | null };
  return row.high_water ?? 0;
}

export function hasSeenMessage(store: FenceStore, msgId: string): boolean {
  const row = store.db.prepare("SELECT 1 AS seen FROM replay WHERE msg_id = ?").get(msgId) as
    | { seen: number }
    | undefined;
  return row !== undefined;
}

/**
 * Commit one sequence number. Runs inside the caller's transaction via a
 * nested savepoint, so a later failure in the same composition removes it too.
 */
export function recordCommandSequence(
  store: FenceStore,
  input: {
    readonly leaseId: string;
    readonly commandSeq: number;
    readonly msgId: string;
    readonly seenAtUtc: number;
  },
): ReplayRecord {
  if (!Number.isSafeInteger(input.commandSeq) || input.commandSeq < 1) {
    throw fault("STALE_SEQUENCE", "command sequence must be a positive integer");
  }
  if (typeof input.msgId !== "string" || input.msgId.length === 0) {
    throw fault("REPLAY_REJECTED", "message id is required");
  }

  return store.immediate(() => {
    const highWater = readReplayHighWater(store, input.leaseId);
    if (input.commandSeq <= highWater) {
      throw fault(
        "STALE_SEQUENCE",
        `sequence ${input.commandSeq} is not ahead of committed ${highWater}`,
      );
    }

    try {
      store.db
        .prepare(
          "INSERT INTO replay (lease_id, command_seq, msg_id, seen_at_utc) VALUES (?, ?, ?, ?)",
        )
        .run(input.leaseId, input.commandSeq, input.msgId, input.seenAtUtc);
    } catch (error) {
      if (!isSqliteConstraintViolation(error)) {
        throw error;
      }
      const kind = sqliteConstraintKind(error);
      const targets = sqliteConstraintTargets(error);
      if (kind === "FOREIGNKEY") {
        throw fault("UNKNOWN_LEASE", "replay record references an unknown lease");
      }
      if (targets.some((target) => target.endsWith(".msg_id"))) {
        throw fault("REPLAY_REJECTED", "message id has already been consumed");
      }
      if (targets.some((target) => target.endsWith(".command_seq"))) {
        throw fault("STALE_SEQUENCE", "command sequence was consumed concurrently");
      }
      throw fault("REPLAY_REJECTED", "replay record could not be committed");
    }

    appendJournalEntry(store, {
      atUtc: input.seenAtUtc,
      type: "COMMAND_ACCEPTED",
      subject: input.leaseId,
      detail: { commandSeq: input.commandSeq, msgId: input.msgId },
    });

    return Object.freeze({
      leaseId: input.leaseId,
      commandSeq: input.commandSeq,
      msgId: input.msgId,
      seenAtUtc: input.seenAtUtc,
    });
  });
}
