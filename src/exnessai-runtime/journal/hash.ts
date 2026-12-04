/**
 * Shared journal hash, genesis, and read primitives.
 *
 * This is a leaf module: it imports canonicalisation, errors, protocol tags,
 * the chain-id parser, and a type-only fence-store reference. It deliberately
 * does not import `chain.ts` or `verify.ts`, so verification can use the hash
 * and read helpers without a runtime module cycle.
 *
 * The hash covers the exact stored detail text, not a re-serialisation of a
 * parsed value, so verification is byte-exact.
 */

import { canonicalize, sha256Hex } from "../canonical.js";
import { fault } from "../errors.js";
import { DOMAIN_TAGS } from "../protocol.js";
import type { FenceStore } from "../fence/store.js";
import { parseChainId } from "./chain-id.js";

/**
 * D1 journal hash schemes.
 *
 * Scheme 1 is the historical, unprefixed canonical-JSON hash. Scheme 2
 * prefixes the canonical payload with a domain tag. Rows carry the scheme they
 * were written under, so a migration never rewrites history: legacy rows keep
 * verifying with scheme 1 while every new row uses scheme 2.
 */
export const JOURNAL_HASH_SCHEME_LEGACY = 1;
export const JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED = 2;
export type JournalHashScheme =
  | typeof JOURNAL_HASH_SCHEME_LEGACY
  | typeof JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED;

/** Key under which the write-once chain identity is persisted. */
export const JOURNAL_CHAIN_ID_KEY = "journal_chain_id";

export const JOURNAL_ENTRY_TYPES = Object.freeze([
  "COORDINATOR_TERM_STARTED",
  "LEASE_GRANTED",
  "LEASE_REVOKED",
  "COMMAND_ACCEPTED",
  "OPERATION_ADMITTED",
  "OPERATION_REDISPATCHED",
  "OPERATION_COMPLETED",
  "OPERATION_INDETERMINATE",
  "CLOCK_ROLLBACK_BLOCKED",
  "CLOCK_BASELINE_ACKNOWLEDGED",
] as const);

export type JournalEntryType = (typeof JOURNAL_ENTRY_TYPES)[number];

export interface JournalEntry {
  readonly seq: number;
  readonly prevHash: string;
  readonly hash: string;
  readonly atUtc: number;
  readonly type: JournalEntryType;
  readonly subject: string;
  readonly detail: string;
  readonly scheme: JournalHashScheme;
}

export interface JournalHead {
  readonly seq: number;
  readonly headHash: string;
}

/** Validated genesis payload. The first row must carry exactly these facts. */
export interface JournalGenesisDetail {
  readonly chainId: string;
  readonly epoch: 1;
  readonly previousEpoch: null;
  readonly previousInstanceId: null;
}

export function readJournalChainId(store: FenceStore): string | null {
  const row = store.db
    .prepare("SELECT value FROM fence_meta WHERE key = ?")
    .get(JOURNAL_CHAIN_ID_KEY) as { value: string } | undefined;
  if (row === undefined) return null;
  return parseChainId(row.value).value;
}

/**
 * Validate the genesis row. Genesis is not "whatever was written first": it is
 * a coordinator-term start bound to the write-once chain identity at epoch 1.
 */
export function parseGenesisDetail(detail: string): JournalGenesisDetail {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    throw fault("JOURNAL_CORRUPT", "genesis detail is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw fault("JOURNAL_CORRUPT", "genesis detail must be an object");
  }
  const record = parsed as Record<string, unknown>;
  const chainId = parseChainId(record.chainId).value;
  if (parseChainId(chainId).epoch !== 1) {
    throw fault("JOURNAL_CORRUPT", "genesis chain ID must be bound to epoch 1");
  }
  if (record.epoch !== 1) {
    throw fault("JOURNAL_CORRUPT", "genesis detail must record epoch 1");
  }
  if (record.previousEpoch !== null) {
    throw fault("JOURNAL_CORRUPT", "genesis detail must record previousEpoch null");
  }
  if (record.previousInstanceId !== null) {
    throw fault("JOURNAL_CORRUPT", "genesis detail must record previousInstanceId null");
  }
  return Object.freeze({
    chainId,
    epoch: 1,
    previousEpoch: null,
    previousInstanceId: null,
  });
}

export function readJournalHead(store: FenceStore): JournalHead {
  const row = store.db
    .prepare("SELECT seq, head_hash FROM journal_head WHERE singleton = 1")
    .get() as { seq: number; head_hash: string } | undefined;

  if (row === undefined) {
    throw fault("JOURNAL_CORRUPT", "journal head is missing");
  }
  return Object.freeze({ seq: row.seq, headHash: row.head_hash });
}

/** Deterministic hash of one chain link. Exported so verification cannot drift. */
export function journalEntryHash(input: {
  readonly prevHash: string;
  readonly seq: number;
  readonly atUtc: number;
  readonly type: JournalEntryType;
  readonly subject: string;
  readonly detail: string;
  readonly scheme?: JournalHashScheme;
}): string {
  const payload = canonicalize({
    prevHash: input.prevHash,
    seq: input.seq,
    atUtc: input.atUtc,
    type: input.type,
    subject: input.subject,
    detail: input.detail,
  });
  const scheme = input.scheme ?? JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED;
  if (scheme === JOURNAL_HASH_SCHEME_LEGACY) {
    return sha256Hex(payload);
  }
  if (scheme === JOURNAL_HASH_SCHEME_DOMAIN_SEPARATED) {
    return sha256Hex(
      Buffer.concat([
        Buffer.from(DOMAIN_TAGS.JOURNAL_ENTRY_V2, "utf8"),
        Buffer.from(payload, "utf8"),
      ]),
    );
  }
  throw fault("JOURNAL_CORRUPT", `unsupported journal hash scheme ${String(scheme)}`);
}

export function readJournalEntries(
  store: FenceStore,
  fromSeq = 1,
  limit = 1000,
): readonly JournalEntry[] {
  const rows = store.db
    .prepare(
      `SELECT seq, prev_hash, entry_hash, at_utc, entry_type, subject, detail, hash_scheme
         FROM journal_entry WHERE seq >= ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(fromSeq, limit) as {
    seq: number;
    prev_hash: string;
    entry_hash: string;
    at_utc: number;
    entry_type: string;
    subject: string;
    detail: string;
    hash_scheme: number;
  }[];

  return Object.freeze(
    rows.map((row) =>
      Object.freeze({
        seq: row.seq,
        prevHash: row.prev_hash,
        hash: row.entry_hash,
        atUtc: row.at_utc,
        type: row.entry_type as JournalEntryType,
        subject: row.subject,
        detail: row.detail,
        scheme: row.hash_scheme as JournalHashScheme,
      }),
    ),
  );
}
