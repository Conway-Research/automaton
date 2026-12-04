import { describe, expect, it } from "vitest";
import {
  canonicalDigest,
  canonicalize,
  sha256Hex,
  timingSafeEqualHex,
} from "../exnessai-runtime/canonical.js";

describe("canonical JSON", () => {
  it("sorts keys and emits no whitespace regardless of insertion order", () => {
    const a = { b: 1, a: { d: 4, c: [3, 2, 1] } };
    const b = { a: { c: [3, 2, 1], d: 4 }, b: 1 };
    expect(canonicalize(a)).toBe('{"a":{"c":[3,2,1],"d":4},"b":1}');
    expect(canonicalize(a)).toBe(canonicalize(b));
  });

  it("normalises negative zero through JSON number serialisation", () => {
    expect(canonicalize({ n: -0 })).toBe('{"n":0}');
  });

  it("escapes strings with JSON rules", () => {
    expect(canonicalize('a"b\\c\n')).toBe('"a\\"b\\\\c\\n"');
  });

  it("rejects non-finite numbers rather than emitting null", () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrowError(/CANONICALIZE_NON_FINITE/);
    expect(() => canonicalize({ n: Number.POSITIVE_INFINITY })).toThrowError(
      /CANONICALIZE_NON_FINITE/,
    );
  });

  it("rejects undefined, bigint, functions and symbols", () => {
    expect(() => canonicalize({ a: undefined })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize([undefined])).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize({ a: 1n })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize({ a: () => 1 })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize({ a: Symbol("x") })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
  });

  it("rejects non-plain objects so a Date cannot collapse to {}", () => {
    expect(() => canonicalize({ at: new Date(0) })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize(new Map())).toThrowError(/CANONICALIZE_UNSUPPORTED/);
    expect(() => canonicalize(Object.create(null) as object)).not.toThrow();
  });

  it("caps nesting depth", () => {
    let deep: unknown = null;
    for (let i = 0; i < 70; i += 1) deep = [deep];
    expect(() => canonicalize(deep)).toThrowError(/CANONICALIZE_DEPTH/);
  });

  it("rejects a cyclic object graph instead of recursing forever", () => {
    const self: Record<string, unknown> = { a: 1 };
    self.self = self;
    expect(() => canonicalize(self)).toThrowError(/CANONICALIZE_UNSUPPORTED/);

    const list: unknown[] = [1];
    list.push(list);
    expect(() => canonicalize(list)).toThrowError(/CANONICALIZE_UNSUPPORTED/);

    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { a };
    a.b = b;
    expect(() => canonicalize({ root: a })).toThrowError(/CANONICALIZE_UNSUPPORTED/);
  });

  it("accepts a shared but acyclic reference and resets the stack after a rejection", () => {
    const shared = { v: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"v":1},"b":{"v":1}}');

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrowError(/CANONICALIZE_UNSUPPORTED/);

    // The recursion stack is per call and cleaned by `finally`; a rejection must
    // not poison later canonicalisation of the same shared value.
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"v":1},"b":{"v":1}}');
  });

  it("produces the standard SHA-256 vector", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("derives canonical digests deterministically", () => {
    expect(canonicalDigest({ b: 2, a: 1 })).toBe(sha256Hex('{"a":1,"b":2}'));
    expect(canonicalDigest({ a: 1, b: 2 })).toBe(canonicalDigest({ b: 2, a: 1 }));
    expect(canonicalDigest({ a: 1 })).not.toBe(canonicalDigest({ a: 2 }));
  });

  it("normalises no deeper than the cap for a shallow shared graph", () => {
    const shared = { ok: true };
    expect(canonicalize([shared, shared, shared])).toBe('[{"ok":true},{"ok":true},{"ok":true}]');
  });

  it("compares hex digests without leaking length information", () => {
    expect(timingSafeEqualHex("abcd", "abcd")).toBe(true);
    expect(timingSafeEqualHex("abcd", "abce")).toBe(false);
    expect(timingSafeEqualHex("abcd", "abcde")).toBe(false);
    expect(timingSafeEqualHex("", "")).toBe(true);
  });
});
