import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_FRAME_BYTES,
  parseFrameChunk,
  type FrameParseResult,
} from "../exnessai-runtime/ipc-framing.js";

const EMPTY = Buffer.alloc(0);
const encode = (text: string): Buffer => Buffer.from(text, "utf8");

function expectSuccess(result: FrameParseResult): asserts result is Extract<FrameParseResult, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`expected success, got ${result.code}`);
}

function expectFailure(
  result: FrameParseResult,
  code: Extract<FrameParseResult, { ok: false }>["code"],
): asserts result is Extract<FrameParseResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.code).toBe(code);
}

describe("B04 bounded NDJSON frame parser", () => {
  it("decodes one complete frame", () => {
    const result = parseFrameChunk(EMPTY, encode('{"a":1}\n'));
    expectSuccess(result);
    expect(result.frames).toEqual([{ a: 1 }]);
    expect(result.remainder).toHaveLength(0);
  });

  it("retains a partial frame and completes it on the next chunk", () => {
    const first = parseFrameChunk(EMPTY, encode('{"a":1'));
    expectSuccess(first);
    expect(first.frames).toEqual([]);
    expect(first.remainder.toString("utf8")).toBe('{"a":1');

    const second = parseFrameChunk(first.remainder, encode('}\n'));
    expectSuccess(second);
    expect(second.frames).toEqual([{ a: 1 }]);
    expect(second.remainder).toHaveLength(0);
  });

  it("reassembles a frame split across several chunks", () => {
    let remainder: Buffer = EMPTY;
    const frames: unknown[] = [];
    for (const part of ['{"a"', ":1", "}\n"]) {
      const result = parseFrameChunk(remainder, encode(part));
      expectSuccess(result);
      frames.push(...result.frames);
      remainder = result.remainder;
    }
    expect(frames).toEqual([{ a: 1 }]);
    expect(remainder).toHaveLength(0);
  });

  it("drains multiple complete frames from one chunk in wire order", () => {
    const result = parseFrameChunk(EMPTY, encode('{"n":1}\n{"n":2}\n{"n":3}\n'));
    expectSuccess(result);
    expect(result.frames.map((frame) => (frame as { n: number }).n)).toEqual([1, 2, 3]);
    expect(result.remainder).toHaveLength(0);
  });

  it("returns complete frames followed by a retained partial frame", () => {
    const result = parseFrameChunk(EMPTY, encode('{"a":1}\n{"b":2}\n{"c"'));
    expectSuccess(result);
    expect(result.frames).toEqual([{ a: 1 }, { b: 2 }]);
    expect(result.remainder.toString("utf8")).toBe('{"c"');
  });

  it("rejects an oversized frame and retains no hostile buffer", () => {
    const result = parseFrameChunk(EMPTY, Buffer.alloc(DEFAULT_MAX_FRAME_BYTES + 1, 0x20));
    expectFailure(result, "FRAME_TOO_LARGE");
    expect(result.remainder).toHaveLength(0);
  });

  it("rejects an oversized accumulated incomplete buffer", () => {
    const maxFrameBytes = 16;
    const first = parseFrameChunk(EMPTY, Buffer.alloc(maxFrameBytes, 0x20), { maxFrameBytes });
    expectSuccess(first);
    expect(first.frames).toEqual([]);
    expect(first.remainder).toHaveLength(maxFrameBytes);

    const second = parseFrameChunk(first.remainder, encode("x"), { maxFrameBytes });
    expectFailure(second, "FRAME_TOO_LARGE");
    expect(second.remainder).toHaveLength(0);
  });

  it("rejects malformed JSON", () => {
    const result = parseFrameChunk(EMPTY, encode('{"a":\n'));
    expectFailure(result, "FRAME_MALFORMED_JSON");
    expect(result.frames).toEqual([]);
    expect(result.remainder).toHaveLength(0);
  });

  it("rejects an empty frame", () => {
    const result = parseFrameChunk(EMPTY, encode("\n"));
    expectFailure(result, "FRAME_EMPTY");
    expect(result.frames).toEqual([]);
  });

  it("rejects invalid UTF-8 bytes", () => {
    const result = parseFrameChunk(EMPTY, Buffer.from([0xff, 0xfe, 0x0a]));
    expectFailure(result, "FRAME_INVALID_UTF8");
    expect(result.frames).toEqual([]);
  });

  it("rejects JSON values that are not command objects", () => {
    for (const text of ["null\n", "[]\n", "42\n", "\"string\"\n", "true\n"]) {
      const result = parseFrameChunk(EMPTY, encode(text));
      expectFailure(result, "FRAME_INVALID_SHAPE");
      expect(result.frames).toEqual([]);
    }
  });

  it("decodes valid multibyte UTF-8", () => {
    const result = parseFrameChunk(EMPTY, encode('{"note":"✓"}\n'));
    expectSuccess(result);
    expect(result.frames).toEqual([{ note: "✓" }]);
  });

  it("delivers each frame exactly once across continuation calls", () => {
    const first = parseFrameChunk(EMPTY, encode('{"n":1}\n{"n":2}'));
    expectSuccess(first);
    expect(first.frames).toEqual([{ n: 1 }]);

    const second = parseFrameChunk(first.remainder, encode('\n{"n":3}\n'));
    expectSuccess(second);
    expect(second.frames).toEqual([{ n: 2 }, { n: 3 }]);
    expect(second.remainder).toHaveLength(0);
  });

  it("drains complete frames before reporting a later oversized tail", () => {
    const maxFrameBytes = 16;
    const chunk = Buffer.concat([
      encode('{"a":1}\n'),
      Buffer.alloc(maxFrameBytes + 1, 0x20),
    ]);
    const result = parseFrameChunk(EMPTY, chunk, { maxFrameBytes });
    expectFailure(result, "FRAME_TOO_LARGE");
    expect(result.frames).toEqual([{ a: 1 }]);
    expect(result.remainder).toHaveLength(0);
  });

  it("accepts a stricter bound but refuses to widen the 64 KB ceiling", () => {
    expect(() => parseFrameChunk(EMPTY, EMPTY, { maxFrameBytes: 0 })).toThrow(RangeError);
    expect(() =>
      parseFrameChunk(EMPTY, EMPTY, { maxFrameBytes: DEFAULT_MAX_FRAME_BYTES + 1 }),
    ).toThrow(RangeError);
  });
});
