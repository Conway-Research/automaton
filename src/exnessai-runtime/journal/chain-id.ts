/**
 * Journal chain identity (D2).
 *
 * A chain ID is `ULID-XXXXXXXX`, where the ULID is the canonical 26-character
 * Crockford base32 form (48-bit millisecond timestamp + 80-bit randomness) and
 * the suffix is the coordinator epoch as eight lowercase hexadecimal digits.
 *
 * Both halves are bounded explicitly:
 *
 *  - the ULID timestamp is limited to 48 bits, so a millisecond clock value
 *    beyond `2^48 - 1` is rejected rather than silently truncated;
 *  - the epoch is limited to `0xFFFFFFFF`, so `(epoch >>> 0)` can never wrap and
 *    change an identity that was already persisted.
 *
 * The ID is persisted write-once in `fence_meta` by `chain.ts`. This module is
 * pure: it reads no clock unless the caller omits `nowMs`, and holds no state.
 */

import { randomBytes } from "node:crypto";
import { fault } from "../errors.js";

/** Crockford base32: excludes I, L, O and U to remove transcription ambiguity. */
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Largest 48-bit millisecond timestamp representable in a ULID. */
export const ULID_MAX_TIMESTAMP_MS = 0xffffffffffff;

/** Largest epoch representable in the eight-hex-digit chain suffix. */
export const CHAIN_ID_MAX_EPOCH = 0xffffffff;

export const CHAIN_ID_ULID_LENGTH = 26;
export const CHAIN_ID_SUFFIX_LENGTH = 8;
export const CHAIN_ID_LENGTH = CHAIN_ID_ULID_LENGTH + 1 + CHAIN_ID_SUFFIX_LENGTH;

const CHAIN_ID_RE = new RegExp(
  `^([0-9A-HJKMNP-TV-Z]{${CHAIN_ID_ULID_LENGTH}})-([0-9a-f]{${CHAIN_ID_SUFFIX_LENGTH}})$`,
);

function encodeCrockford(value: bigint, length: number): string {
  let remaining = value;
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out = CROCKFORD_ALPHABET[Number(remaining & 31n)] + out;
    remaining >>= 5n;
  }
  if (remaining !== 0n) {
    throw fault("JOURNAL_CORRUPT", `value does not fit in ${length} Crockford characters`);
  }
  return out;
}

/** Validate a canonical ULID and return its normalised uppercase form. */
export function assertUlid(value: unknown): string {
  if (typeof value !== "string") {
    throw fault("JOURNAL_CORRUPT", "chain ULID must be a string");
  }
  const upper = value.toUpperCase();
  if (upper.length !== CHAIN_ID_ULID_LENGTH) {
    throw fault("JOURNAL_CORRUPT", `chain ULID must be ${CHAIN_ID_ULID_LENGTH} characters`);
  }
  // A canonical 26-character ULID encoding 128 bits has a first character of
  // at most '7'; anything larger denotes an unrepresentable value.
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(upper)) {
    throw fault("JOURNAL_CORRUPT", "chain ULID is not canonical Crockford base32");
  }
  return upper;
}

/** Generate a fresh Crockford ULID for the supplied millisecond timestamp. */
export function generateUlid(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > ULID_MAX_TIMESTAMP_MS) {
    throw fault(
      "JOURNAL_CORRUPT",
      `ULID timestamp must be a non-negative integer <= ${ULID_MAX_TIMESTAMP_MS}`,
    );
  }
  const random = BigInt(`0x${randomBytes(10).toString("hex")}`);
  return encodeCrockford(BigInt(nowMs), 10) + encodeCrockford(random, 16);
}

/**
 * Build `ULID-epochHex8` for an explicit monotonic identifier.
 *
 * Rejects an epoch above `0xFFFFFFFF` instead of masking it, because masking
 * would make two different epochs produce the same persisted identity.
 */
export function buildChainId(monotonicId: string, epoch: number): string {
  const ulid = assertUlid(monotonicId);
  if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > CHAIN_ID_MAX_EPOCH) {
    throw fault(
      "STALE_EPOCH",
      `chain epoch must be an integer between 1 and ${CHAIN_ID_MAX_EPOCH}`,
    );
  }
  return `${ulid}-${epoch.toString(16).padStart(CHAIN_ID_SUFFIX_LENGTH, "0")}`;
}

/** Generate a complete chain ID whose ULID timestamp is `nowMs`. */
export function generateChainId(epoch: number, nowMs: number = Date.now()): string {
  return buildChainId(generateUlid(nowMs), epoch);
}

export interface ParsedChainId {
  readonly ulid: string;
  readonly epoch: number;
  readonly value: string;
}

/** Strictly parse and validate a persisted chain ID. */
export function parseChainId(value: unknown): ParsedChainId {
  if (typeof value !== "string") {
    throw fault("JOURNAL_CORRUPT", "chain ID must be a string");
  }
  const match = CHAIN_ID_RE.exec(value);
  if (match === null) {
    throw fault(
      "JOURNAL_CORRUPT",
      `chain ID must be a ${CHAIN_ID_ULID_LENGTH}-character Crockford ULID followed by "-" and eight lowercase hex digits`,
    );
  }
  const ulid = assertUlid(match[1]!);
  const epoch = Number.parseInt(match[2]!, 16);
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw fault("JOURNAL_CORRUPT", "chain ID epoch must be positive");
  }
  return Object.freeze({ ulid, epoch, value });
}

/** True when `value` is a structurally valid chain ID. */
export function isChainId(value: unknown): boolean {
  try {
    parseChainId(value);
    return true;
  } catch {
    return false;
  }
}
