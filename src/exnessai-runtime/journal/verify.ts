/**
 * Journal verification.
 *
 * Verification is a full walk, not a spot check: every link must hash to its
 * stored value, every `prevHash` must equal its predecessor, sequence numbers
 * must be contiguous from 1, and the head row must name the final entry. Any
 * disagreement is `JOURNAL_CORRUPT`; a head that is internally consistent but
 * names the wrong row is `HEAD_MISMATCH`.
 *
 * This detects accidental corruption and naive truncation/rewriting. It does
 * not detect an attacker who can rewrite the whole file and the head row
 * together, because there is no external witness in this batch.
 */

import { fault } from "../errors.js";
import { JOURNAL_GENESIS_HASH } from "../protocol.js";
import {
  journalEntryHash,
  parseGenesisDetail,
  readJournalChainId,
  readJournalEntries,
  readJournalHead,
  type JournalEntryType,
  type JournalHashScheme,
} from "./hash.js";
import type { FenceStore } from "../fence/store.js";

export type JournalVerificationState = "UNINITIALISED" | "VERIFIED";

/**
 * Evidence about one journal chain at the instant of verification.
 *
 * `chainId` is the persisted write-once identity the scan was performed
 * against (null for a legacy scheme-1 journal that predates D2). Consumers must
 * treat a verification as bound to that identity, not to a bare head tuple: two
 * different chains can share a sequence number, and an empty journal shares the
 * genesis head with every other empty journal.
 */
export interface JournalVerification {
  readonly state: JournalVerificationState;
  readonly entries: number;
  readonly headSeq: number;
  readonly headHash: string;
  readonly chainId: string | null;
}

function assertScheme(value: number): JournalHashScheme {
  if (value !== 1 && value !== 2) {
    throw fault("JOURNAL_CORRUPT", `journal row carries unknown hash scheme ${value}`);
  }
  return value;
}

export function verifyJournal(store: FenceStore): JournalVerification {
  return store.read(() => {
    const head = readJournalHead(store);
    const entries = readJournalEntries(store, 1, Number.MAX_SAFE_INTEGER);
    // Read the persisted identity even for an empty journal: a malformed
    // identity is corruption, and consumers need to know which chain was (not)
    // initialised rather than inferring it from the genesis head.
    const storedChainId = readJournalChainId(store);

    if (entries.length === 0) {
      if (head.seq !== 0 || head.headHash !== JOURNAL_GENESIS_HASH) {
        throw fault("HEAD_MISMATCH", "empty journal head is not the genesis value");
      }
      // An empty journal is a known, explicit state — never "silently valid".
      return Object.freeze({
        state: "UNINITIALISED" as const,
        entries: 0,
        headSeq: 0,
        headHash: JOURNAL_GENESIS_HASH,
        chainId: storedChainId,
      });
    }

    const genesis = entries[0]!;
    if (genesis.type !== "COORDINATOR_TERM_STARTED") {
      throw fault(
        "JOURNAL_CORRUPT",
        `genesis entry must be COORDINATOR_TERM_STARTED, not ${genesis.type}`,
      );
    }
    if (assertScheme(genesis.scheme) === 2) {
      const detail = parseGenesisDetail(genesis.detail);
      if (storedChainId === null) {
        throw fault("JOURNAL_CORRUPT", "genesis exists but the write-once chain identity is missing");
      }
      if (storedChainId !== detail.chainId) {
        throw fault(
          "JOURNAL_CORRUPT",
          `genesis chain ID ${detail.chainId} does not match persisted chain identity ${storedChainId}`,
        );
      }
    }
    // Scheme-1 rows predate D3. They are verified byte-exactly with the legacy
    // hash and are not retroactively required to carry chain metadata.

    let expectedSeq = 1;
    let expectedPrev = JOURNAL_GENESIS_HASH;

    for (const entry of entries) {
      if (entry.seq !== expectedSeq) {
        throw fault("JOURNAL_CORRUPT", `journal sequence gap at ${entry.seq}`);
      }
      if (entry.prevHash !== expectedPrev) {
        throw fault("JOURNAL_CORRUPT", `journal link broken at seq ${entry.seq}`);
      }

      const recomputed = journalEntryHash({
        prevHash: entry.prevHash,
        seq: entry.seq,
        atUtc: entry.atUtc,
        type: entry.type as JournalEntryType,
        subject: entry.subject,
        detail: entry.detail,
        scheme: assertScheme(entry.scheme),
      });

      if (recomputed !== entry.hash) {
        throw fault("JOURNAL_CORRUPT", `journal hash mismatch at seq ${entry.seq}`);
      }

      expectedPrev = entry.hash;
      expectedSeq += 1;
    }

    const last = entries[entries.length - 1]!;
    if (head.seq !== last.seq) {
      throw fault("HEAD_MISMATCH", `head seq ${head.seq} does not match last entry ${last.seq}`);
    }
    if (head.headHash !== last.hash) {
      throw fault("HEAD_MISMATCH", "head hash does not match the last journal entry");
    }

    return Object.freeze({
      state: "VERIFIED" as const,
      entries: entries.length,
      headSeq: head.seq,
      headHash: head.headHash,
      chainId: storedChainId,
    });
  });
}

/**
 * Report whether the journal verifies without throwing. The boolean is for
 * diagnostics only; a caller that needs to act must call `verifyJournal` and
 * let the fault propagate.
 */
export function journalVerifies(store: FenceStore): boolean {
  try {
    verifyJournal(store);
    return true;
  } catch {
    return false;
  }
}
