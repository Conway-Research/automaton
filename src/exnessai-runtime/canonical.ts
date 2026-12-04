/**
 * Deterministic canonicalisation and hashing.
 *
 * Two implementations of "the same" JSON object must produce byte-identical
 * output, or signatures and journal hashes are meaningless. Rules:
 *
 *  - object keys are sorted by code unit;
 *  - no whitespace;
 *  - strings use JSON escaping (RFC 8785-compatible for the subset used here);
 *  - numbers use `JSON.stringify`, so `-0` serialises as `0`;
 *  - non-finite numbers, `undefined`, functions, symbols and bigints are hard
 *    errors — a caller must never silently drop a field;
 *  - only plain objects (`Object.prototype` or `null` prototype) are accepted,
 *    so a `Date` or class instance cannot collapse to `{}`.
 *
 * The function is total and side-effect free.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { fault } from "./errors.js";

const MAX_CANONICAL_DEPTH = 64;

/**
 * Track the active recursion stack only. A shared but acyclic reference is
 * removed after its subtree is written, so it stays valid; a reference still on
 * the stack is a cycle and is rejected instead of recursing forever.
 */
function enterContainer(value: object, stack: Set<object>, body: () => void): void {
  if (stack.has(value)) {
    throw fault("CANONICALIZE_UNSUPPORTED", "cyclic reference");
  }
  stack.add(value);
  try {
    body();
  } finally {
    stack.delete(value);
  }
}

function writeValue(value: unknown, depth: number, out: string[], stack: Set<object>): void {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw fault("CANONICALIZE_DEPTH", `exceeded depth ${MAX_CANONICAL_DEPTH}`);
  }

  if (value === null) {
    out.push("null");
    return;
  }

  const kind = typeof value;

  if (kind === "boolean") {
    out.push(value === true ? "true" : "false");
    return;
  }

  if (kind === "number") {
    const numeric = value as number;
    if (!Number.isFinite(numeric)) {
      throw fault("CANONICALIZE_NON_FINITE", "non-finite number");
    }
    out.push(JSON.stringify(numeric) as string);
    return;
  }

  if (kind === "string") {
    out.push(JSON.stringify(value));
    return;
  }

  if (Array.isArray(value)) {
    enterContainer(value, stack, () => {
      out.push("[");
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) out.push(",");
        const element: unknown = value[i];
        if (element === undefined) {
          throw fault("CANONICALIZE_UNSUPPORTED", `undefined array element at ${i}`);
        }
        writeValue(element, depth + 1, out, stack);
      }
      out.push("]");
    });
    return;
  }

  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const prototype = Object.getPrototypeOf(record);
    if (prototype !== Object.prototype && prototype !== null) {
      throw fault("CANONICALIZE_UNSUPPORTED", "non-plain object");
    }
    enterContainer(record, stack, () => {
      const keys = Object.keys(record).sort();
      out.push("{");
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i] as string;
        const entry = record[key];
        if (entry === undefined) {
          throw fault("CANONICALIZE_UNSUPPORTED", `undefined value for key ${key}`);
        }
        if (i > 0) out.push(",");
        out.push(JSON.stringify(key));
        out.push(":");
        writeValue(entry, depth + 1, out, stack);
      }
      out.push("}");
    });
    return;
  }

  throw fault("CANONICALIZE_UNSUPPORTED", `type ${kind}`);
}

/** Canonical JSON text for `value`. Throws `RuntimeFault` on any unsupported input. */
export function canonicalize(value: unknown): string {
  const parts: string[] = [];
  writeValue(value, 0, parts, new Set<object>());
  return parts.join("");
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** SHA-256 over the canonical form of `value`, hex encoded. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/**
 * Constant-time comparison of two lowercase hex digests of equal length.
 * Length mismatch returns `false` without comparing.
 */
export function timingSafeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
