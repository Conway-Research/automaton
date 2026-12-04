/**
 * A-7 Formal Journal Domain Separation, Composite Manifests, Trust-Anchor Receipts,
 * Key Rotation Windows, and Malformed Chain Quarantine (Spec Proposal A-7.1–A-7.9).
 *
 * D1 adds an explicit hash scheme to `chain.ts`; this module builds on that and
 * never rewrites a historical row. D2 chain identity, D5 receipt schema and D6
 * key-purpose separation are enforced here. D4 quarantine records explicit
 * state plus adjacent evidence; it is a repository-level mechanism, not a
 * production alert channel.
 */

import { sign, verify, type KeyObject } from "node:crypto";
import { writeFileSync } from "node:fs";
import { canonicalize, sha256Hex, timingSafeEqualHex } from "../canonical.js";
import { fault } from "../errors.js";
import type { FenceStore } from "../fence/store.js";
import {
  readJournalChainId,
  readJournalEntries,
  readJournalHead,
  type JournalEntry,
} from "./chain.js";
import { parseChainId } from "./chain-id.js";
import { verifyJournal, type JournalVerification } from "./verify.js";

export { buildChainId, generateChainId, parseChainId } from "./chain-id.js";

export const A7_DOMAIN_TAGS = Object.freeze({
  JOURNAL_ENTRY: "EXNESSAI/JOURNAL/ENTRY/V2:",
  FENCE_LEASE: "EXNESSAI/FENCE/LEASE/V1:",
  COMMAND: "EXNESSAI/COMMAND/V1:",
  HANDSHAKE: "EXNESSAI/HANDSHAKE/V1:",
  MANIFEST_COMPOSITE: "EXNESSAI/MANIFEST/COMPOSITE/V1:",
  TRUST_RECEIPT: "EXNESSAI/TRUST/RECEIPT/V2:",
} as const);

/** D5: one explicit receipt schema version. */
export const TRUST_RECEIPT_SCHEMA = "exnessai/trust-anchor-receipt/v2" as const;

/** D6: approved key purposes. A key is usable for exactly the purpose it was pinned for. */
export const KEY_PURPOSES = Object.freeze([
  "WITNESS_TRUST_ANCHOR",
  "COORDINATOR_COMMAND",
  "HANDSHAKE",
] as const);

export type KeyPurpose = (typeof KEY_PURPOSES)[number];

/**
 * D5 trust-anchor receipt.
 *
 * The manifest digest binds the journal head and the state manifest digest;
 * `chainId` binds the receipt to one write-once journal identity; `witnessId`
 * and `witnessIdentity` bind it to one pinned witness.
 */
export interface TrustAnchorReceipt {
  readonly $schema: typeof TRUST_RECEIPT_SCHEMA;
  readonly anchorVersion: 2;
  readonly chainId: string;
  readonly manifestDigest: string;
  readonly stateManifestDigest: string;
  readonly sequenceHighWaterMark: number;
  readonly timestampUtc: number;
  readonly witnessId: string;
  readonly witnessIdentity: string;
  readonly keyId: string;
  readonly witnessSignature: string;
}

export interface PinnedWitnessKey {
  readonly keyId: string;
  readonly witnessId: string;
  readonly witnessIdentity: string;
  readonly purpose: KeyPurpose;
  readonly publicKey: KeyObject;
  readonly validFromUtc: number;
  readonly validUntilUtc: number;
}

/** Caller-supplied manifest facts a receipt must match. */
export interface ReceiptExpectation {
  readonly chainId: string;
  readonly manifestDigest: string;
  readonly stateManifestDigest: string;
}

const HEX_64 = /^[0-9a-f]{64}$/;

function requireHex64(value: unknown, name: string): string {
  if (typeof value !== "string" || !HEX_64.test(value)) {
    throw fault("JOURNAL_CORRUPT", `${name} must be 64 lowercase hex characters`);
  }
  return value;
}

/** 4-byte big-endian length-prefixed UTF-8 frame for A-7.7 composite manifest. */
function lengthPrefixUtf8(value: string): Buffer {
  const payload = Buffer.from(value, "utf8");
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([len, payload]);
}

/** A-7.2 domain-separated hash helper. */
export function domainSeparatedSha256(tag: string, canonicalPayload: string): string {
  return sha256Hex(Buffer.concat([Buffer.from(tag, "utf8"), Buffer.from(canonicalPayload, "utf8")]));
}

/** A-7.7 Composite Manifest Digest with 4-byte big-endian length prefixes. */
export function computeCompositeManifestDigest(input: {
  readonly headHash: string;
  readonly headSeq: number;
  readonly stateHash: string;
}): string {
  const headHash = requireHex64(input.headHash, "manifest headHash");
  const stateHash = requireHex64(input.stateHash, "manifest stateHash");
  if (!Number.isSafeInteger(input.headSeq) || input.headSeq < 0) {
    throw fault("JOURNAL_CORRUPT", "manifest headSeq must be non-negative safe integer");
  }
  const framed = Buffer.concat([
    Buffer.from(A7_DOMAIN_TAGS.MANIFEST_COMPOSITE, "utf8"),
    lengthPrefixUtf8(headHash),
    lengthPrefixUtf8(String(input.headSeq)),
    lengthPrefixUtf8(stateHash),
  ]);
  return sha256Hex(framed);
}

function receiptSigningBuffer(receipt: Omit<TrustAnchorReceipt, "witnessSignature">): Buffer {
  const payload = canonicalize({
    $schema: receipt.$schema,
    anchorVersion: receipt.anchorVersion,
    chainId: receipt.chainId,
    manifestDigest: receipt.manifestDigest,
    stateManifestDigest: receipt.stateManifestDigest,
    sequenceHighWaterMark: receipt.sequenceHighWaterMark,
    timestampUtc: receipt.timestampUtc,
    witnessId: receipt.witnessId,
    witnessIdentity: receipt.witnessIdentity,
    keyId: receipt.keyId,
  });
  return Buffer.concat([
    Buffer.from(A7_DOMAIN_TAGS.TRUST_RECEIPT, "utf8"),
    Buffer.from(payload, "utf8"),
  ]);
}

function assertKeyPurpose(purpose: unknown, required: KeyPurpose, name: string): void {
  if (purpose !== required) {
    throw fault(
      "IDENTITY_INVALID",
      `${name} is pinned for purpose ${String(purpose)}, not ${required}`,
    );
  }
}

/** D6: validate a pinned-key record's purpose and shape. */
export function assertPinnedKeyPurpose(key: PinnedWitnessKey, required: KeyPurpose): void {
  if (!(KEY_PURPOSES as readonly string[]).includes(key.purpose)) {
    throw fault("IDENTITY_INVALID", `pinned key ${key.keyId} has an unknown purpose`);
  }
  assertKeyPurpose(key.purpose, required, `pinned key ${key.keyId}`);
}

/** Sign an external Tier 2 Trust-Anchor Receipt (A-7.8). */
export function signTrustAnchorReceipt(
  body: Omit<TrustAnchorReceipt, "witnessSignature">,
  privateKey: KeyObject,
  purpose: KeyPurpose = "WITNESS_TRUST_ANCHOR",
): TrustAnchorReceipt {
  assertKeyPurpose(purpose, "WITNESS_TRUST_ANCHOR", "receipt signing key");
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", "witness signing key must be ed25519 private");
  }
  if (body.$schema !== TRUST_RECEIPT_SCHEMA || body.anchorVersion !== 2) {
    throw fault("JOURNAL_CORRUPT", "trust-anchor receipt schema/version is not v2");
  }
  parseChainId(body.chainId);
  requireHex64(body.manifestDigest, "manifestDigest");
  requireHex64(body.stateManifestDigest, "stateManifestDigest");
  const sig = sign(null, receiptSigningBuffer(body), privateKey).toString("base64url");
  return Object.freeze({ ...body, witnessSignature: sig });
}

/**
 * Verify a Tier 2 external witness receipt + anti-truncation check (A-7.8 /
 * A-7.9). Fails closed on: malformed schema, key purpose substitution,
 * expired/revoked key, signature mismatch, chain mismatch, manifest mismatch,
 * or tail truncation.
 */
export function verifyTrustAnchorReceipt(
  store: FenceStore,
  receipt: TrustAnchorReceipt,
  pinnedKeys: ReadonlyMap<string, PinnedWitnessKey>,
  expected: ReceiptExpectation,
): JournalVerification {
  const verification = verifyJournal(store);

  if (
    receipt === null ||
    typeof receipt !== "object" ||
    receipt.$schema !== TRUST_RECEIPT_SCHEMA ||
    receipt.anchorVersion !== 2
  ) {
    throw fault("JOURNAL_CORRUPT", "trust-anchor receipt is not schema v2");
  }
  const receiptChainId = parseChainId(receipt.chainId).value;
  requireHex64(receipt.manifestDigest, "receipt manifestDigest");
  requireHex64(receipt.stateManifestDigest, "receipt stateManifestDigest");
  if (!Number.isSafeInteger(receipt.sequenceHighWaterMark) || receipt.sequenceHighWaterMark < 1) {
    throw fault("JOURNAL_CORRUPT", "receipt sequenceHighWaterMark must be a positive integer");
  }
  if (typeof receipt.witnessId !== "string" || receipt.witnessId.length === 0) {
    throw fault("JOURNAL_CORRUPT", "receipt witnessId is required");
  }
  if (typeof receipt.witnessIdentity !== "string" || receipt.witnessIdentity.length === 0) {
    throw fault("JOURNAL_CORRUPT", "receipt witnessIdentity is required");
  }

  const pinned = pinnedKeys.get(receipt.keyId);
  if (!pinned || pinned.witnessIdentity !== receipt.witnessIdentity) {
    throw fault("IDENTITY_NOT_PINNED", `witness key ${receipt.keyId} is not pinned`);
  }
  if (pinned.witnessId !== receipt.witnessId) {
    throw fault("IDENTITY_MISMATCH", "receipt witnessId does not match the pinned witness");
  }
  // D6: a command or handshake key may never verify a trust anchor.
  assertPinnedKeyPurpose(pinned, "WITNESS_TRUST_ANCHOR");
  if (pinned.publicKey.type !== "public" || pinned.publicKey.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", "pinned witness key must be ed25519 public");
  }
  // A-7.9: signing timestamp must fall inside key validity window; historical keys remain valid to verify old receipts.
  if (receipt.timestampUtc < pinned.validFromUtc || receipt.timestampUtc >= pinned.validUntilUtc) {
    throw fault("IDENTITY_INACTIVE", `witness key ${receipt.keyId} was not valid at receipt timestamp`);
  }

  const persistedChainId = readJournalChainId(store);
  if (persistedChainId === null) {
    throw fault("JOURNAL_CORRUPT", "journal has no persisted chain identity");
  }
  if (receiptChainId !== persistedChainId || receiptChainId !== parseChainId(expected.chainId).value) {
    throw fault("HEAD_MISMATCH", "receipt chainId does not match the journal and expected chain");
  }

  let signatureValid = false;
  try {
    const sigBuf = Buffer.from(receipt.witnessSignature, "base64url");
    signatureValid = sigBuf.byteLength === 64 && verify(
      null,
      receiptSigningBuffer({
        $schema: receipt.$schema,
        anchorVersion: receipt.anchorVersion,
        chainId: receipt.chainId,
        manifestDigest: receipt.manifestDigest,
        stateManifestDigest: receipt.stateManifestDigest,
        sequenceHighWaterMark: receipt.sequenceHighWaterMark,
        timestampUtc: receipt.timestampUtc,
        witnessId: receipt.witnessId,
        witnessIdentity: receipt.witnessIdentity,
        keyId: receipt.keyId,
      }),
      pinned.publicKey,
      sigBuf,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw fault("BAD_SIGNATURE", "trust-anchor witness signature verification failed");
  }

  if (verification.headSeq < receipt.sequenceHighWaterMark) {
    throw fault(
      "HEAD_MISMATCH",
      `tail truncation detected: local headSeq ${verification.headSeq} < anchored highWaterMark ${receipt.sequenceHighWaterMark}`,
    );
  }

  // Bind the signed manifest digest to the journal head at the anchored
  // sequence plus the declared state-manifest digest.
  const anchored = readJournalEntries(store, receipt.sequenceHighWaterMark, 1)[0];
  if (anchored === undefined || anchored.seq !== receipt.sequenceHighWaterMark) {
    throw fault("HEAD_MISMATCH", "anchored sequence is missing from the journal");
  }
  const recomputedManifest = computeCompositeManifestDigest({
    headHash: anchored.hash,
    headSeq: anchored.seq,
    stateHash: receipt.stateManifestDigest,
  });
  if (!timingSafeEqualHex(recomputedManifest, receipt.manifestDigest)) {
    throw fault("HEAD_MISMATCH", "receipt manifestDigest does not bind the anchored journal head");
  }

  if (!timingSafeEqualHex(receipt.manifestDigest, expected.manifestDigest)) {
    throw fault("HEAD_MISMATCH", "trust-anchor manifestDigest does not match the expected manifest");
  }
  if (!timingSafeEqualHex(receipt.stateManifestDigest, expected.stateManifestDigest)) {
    throw fault("HEAD_MISMATCH", "trust-anchor stateManifestDigest does not match the expected state manifest");
  }

  return verification;
}

// ── D4 repository-level quarantine ─────────────────────────────────────────

export const QUARANTINE_ALERT_CODE = "ALERT_JOURNAL_QUARANTINED";
const DEFAULT_ADJACENT_ROWS = 8;

export interface QuarantineState {
  readonly status: "CLEAR" | "QUARANTINED";
  readonly reason: string | null;
  readonly atUtc: number | null;
  readonly snapshotPath: string | null;
  readonly headSeq: number | null;
  readonly rowCount: number | null;
  readonly alertCode: string | null;
  readonly evidenceDigest: string | null;
}

/**
 * Read the durable quarantine singleton.
 *
 * A missing row is *not* CLEAR. Genuinely new stores receive an explicit CLEAR
 * row at initialisation (see `FenceStore`), so an initialized store without one
 * is ambiguous history and fails closed. A missing table fails the same way
 * (SQLite raises, and callers treat any read failure as unavailable).
 */
export function readQuarantineState(store: FenceStore): QuarantineState {
  const row = store.db
    .prepare(
      `SELECT status, reason, at_utc, snapshot_path, head_seq, row_count, alert_code, evidence_digest
         FROM quarantine_state WHERE singleton = 1`,
    )
    .get() as
    | {
        status: "CLEAR" | "QUARANTINED";
        reason: string | null;
        at_utc: number | null;
        snapshot_path: string | null;
        head_seq: number | null;
        row_count: number | null;
        alert_code: string | null;
        evidence_digest: string | null;
      }
    | undefined;
  if (row === undefined) {
    throw fault(
      "JOURNAL_CORRUPT",
      "quarantine state row is missing; refusing to treat it as clear",
    );
  }
  return Object.freeze({
    status: row.status,
    reason: row.reason,
    atUtc: row.at_utc,
    snapshotPath: row.snapshot_path,
    headSeq: row.head_seq,
    rowCount: row.row_count,
    alertCode: row.alert_code,
    evidenceDigest: row.evidence_digest,
  });
}

/** D4 gateway isolation requirement: refuse work once the journal is quarantined. */
export function assertJournalNotQuarantined(store: FenceStore): void {
  const state = readQuarantineState(store);
  if (state.status === "QUARANTINED") {
    throw fault(
      "JOURNAL_CORRUPT",
      `journal is quarantined (${state.alertCode ?? "no alert code"}): ${state.reason ?? "unknown reason"}`,
    );
  }
}

function adjacentEvidence(store: FenceStore, limit: number): readonly JournalEntry[] {
  try {
    const head = readJournalHead(store);
    const from = Math.max(1, head.seq - limit + 1);
    return readJournalEntries(store, from, limit);
  } catch {
    return Object.freeze([]);
  }
}

function readEvidenceCount(store: FenceStore): number | null {
  try {
    const row = store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry").get() as { n: number };
    return row.n;
  } catch {
    return null;
  }
}

/**
 * A-7.6: Detect journal corruption, persist explicit quarantine state and
 * adjacent evidence, write an atomic forensic `.corrupt` snapshot, lock the
 * SQLite store read-only (`PRAGMA query_only = ON`), then rethrow.
 *
 * `onQuarantine` is a notification hook only. No production alert channel is
 * implemented or claimed; a caller that drops the callback gets no alert.
 */
export function verifyOrQuarantineJournal(
  store: FenceStore,
  quarantineSnapshotPath: string,
  options: {
    readonly onQuarantine?: (state: QuarantineState) => void;
    readonly adjacentRows?: number;
  } = {},
): JournalVerification {
  try {
    return verifyJournal(store);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const adjacent = adjacentEvidence(store, options.adjacentRows ?? DEFAULT_ADJACENT_ROWS);
    const rowCount = readEvidenceCount(store);
    let head: unknown = null;
    try {
      head = readJournalHead(store);
    } catch {
      head = null;
    }
    const snapshot = canonicalize({
      alertCode: QUARANTINE_ALERT_CODE,
      fault: reason,
      head,
      rowCount,
      adjacent,
      storePath: store.path,
    });
    const evidenceDigest = sha256Hex(snapshot);
    const atUtc = Date.now();

    let state: QuarantineState = Object.freeze({
      status: "QUARANTINED",
      reason,
      atUtc,
      snapshotPath: quarantineSnapshotPath,
      headSeq: head === null ? null : (head as { seq: number }).seq,
      rowCount,
      alertCode: QUARANTINE_ALERT_CODE,
      evidenceDigest,
    });

    // Persist state and adjacent evidence before making the store read-only.
    try {
      store.immediate(() => {
        store.db
          .prepare(
            `INSERT INTO quarantine_state
               (singleton, status, reason, at_utc, snapshot_path, head_seq, row_count, alert_code, evidence_digest)
             VALUES (1, 'QUARANTINED', ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (singleton) DO UPDATE SET
               status = excluded.status,
               reason = excluded.reason,
               at_utc = excluded.at_utc,
               snapshot_path = excluded.snapshot_path,
               head_seq = excluded.head_seq,
               row_count = excluded.row_count,
               alert_code = excluded.alert_code,
               evidence_digest = excluded.evidence_digest`,
          )
          .run(
            reason,
            atUtc,
            quarantineSnapshotPath,
            state.headSeq,
            rowCount,
            QUARANTINE_ALERT_CODE,
            evidenceDigest,
          );

        const insertEvidence = store.db.prepare(
          `INSERT OR REPLACE INTO quarantine_evidence (seq, entry_hash, observed_json)
           VALUES (?, ?, ?)`,
        );
        for (const entry of adjacent) {
          insertEvidence.run(
            entry.seq,
            entry.hash,
            canonicalize({
              seq: entry.seq,
              prevHash: entry.prevHash,
              hash: entry.hash,
              atUtc: entry.atUtc,
              type: entry.type,
              subject: entry.subject,
              detail: entry.detail,
              scheme: entry.scheme,
            }),
          );
        }
      });
      state = readQuarantineState(store);
    } catch {
      // Evidence capture is best effort; the read-only lock and the original
      // fault are the security-relevant outcomes and must still happen.
    }

    // `markReadOnly` sets the in-process refusal first, then requests
    // `PRAGMA query_only = ON`. Both layers fail closed even if the pragma
    // cannot be established, so this handle cannot silently become writable.
    store.markReadOnly();

    try {
      writeFileSync(quarantineSnapshotPath, snapshot + "\n", { encoding: "utf8", flag: "wx" });
    } catch {
      try {
        writeFileSync(`${quarantineSnapshotPath}.${atUtc}.corrupt`, snapshot + "\n", {
          encoding: "utf8",
          flag: "wx",
        });
      } catch {
        // A filesystem that refuses both writes still leaves the SQLite
        // evidence and the read-only lock.
      }
    }

    if (options.onQuarantine) {
      try {
        options.onQuarantine(state);
      } catch {
        // A notification callback cannot erase the durable quarantine state,
        // the adjacent evidence, or the read-only lock. The original integrity
        // fault remains the meaningful failure.
      }
    }
    throw err;
  }
}
