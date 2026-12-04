/**
 * B04 pure bounded NDJSON frame decoding.
 *
 * The named-pipe prototype frames one JSON object per `\n`-terminated line.
 * This module owns only framing: it is independent of sockets, Windows APIs,
 * envelope authentication, and command authorization. Callers must still pass
 * every decoded frame through `parseCommandEnvelope` and `guardCommand`.
 *
 * Properties:
 *  - pure and deterministic: no I/O, timers, or module-level mutable state;
 *  - drains every complete frame in one pass, in wire order;
 *  - retains an incomplete tail only up to the configured byte ceiling;
 *  - rejects oversized, empty, malformed, non-object, and invalid-UTF-8 frames;
 *  - never converts an error into a valid empty command.
 *
 * The maximum is the existing 64 KB pipe ceiling. A caller may request a
 * stricter bound but can never widen it.
 */

export const DEFAULT_MAX_FRAME_BYTES = 65_536;
const FRAME_DELIMITER = 0x0a;

export type FrameParseErrorCode =
  | "FRAME_TOO_LARGE"
  | "FRAME_EMPTY"
  | "FRAME_INVALID_UTF8"
  | "FRAME_MALFORMED_JSON"
  | "FRAME_INVALID_SHAPE";

export interface FrameParseOptions {
  /** Stricter frame ceiling in bytes. Values above the 64 KB default are rejected. */
  readonly maxFrameBytes?: number;
}

export interface FrameParseSuccess {
  readonly ok: true;
  readonly frames: readonly unknown[];
  /** Incomplete trailing bytes, retained for the next chunk. */
  readonly remainder: Buffer;
}

export interface FrameParseFailure {
  readonly ok: false;
  readonly code: FrameParseErrorCode;
  readonly detail: string;
  /** Frames fully decoded before the first failure, in wire order. */
  readonly frames: readonly unknown[];
  /**
   * Always empty on failure. Oversized or malformed input is not retained, so a
   * hostile peer cannot grow the buffer after a fatal parse error.
   */
  readonly remainder: Buffer;
}

export type FrameParseResult = FrameParseSuccess | FrameParseFailure;

type DecodedFrame =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: FrameParseErrorCode; readonly detail: string };

function resolveMaxFrameBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_FRAME_BYTES;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("maxFrameBytes must be a positive safe integer");
  }
  if (value > DEFAULT_MAX_FRAME_BYTES) {
    throw new RangeError(`maxFrameBytes cannot exceed ${DEFAULT_MAX_FRAME_BYTES}`);
  }
  return value;
}

function decodeFrame(frame: Buffer): DecodedFrame {
  if (frame.byteLength === 0) {
    return { ok: false, code: "FRAME_EMPTY", detail: "empty frame" };
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
  } catch {
    return { ok: false, code: "FRAME_INVALID_UTF8", detail: "frame is not valid UTF-8" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, code: "FRAME_MALFORMED_JSON", detail: "frame is not valid JSON" };
  }

  // A command frame is a JSON object. `null`, arrays, and scalars are shape
  // failures; the envelope parser will still apply its stricter key checks.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "FRAME_INVALID_SHAPE",
      detail: "frame must decode to a JSON object",
    };
  }

  return { ok: true, value: parsed };
}

function failure(
  code: FrameParseErrorCode,
  detail: string,
  frames: readonly unknown[],
): FrameParseFailure {
  return Object.freeze({
    ok: false as const,
    code,
    detail,
    frames: Object.freeze([...frames]),
    remainder: Buffer.alloc(0),
  });
}

/**
 * Decode as many complete frames as possible from `chunk`, prepending any
 * previously retained `remainder`.
 *
 * `remainder` may be at most `maxFrameBytes`; anything larger is a fatal
 * oversized-buffer error. On failure the returned remainder is empty.
 */
export function parseFrameChunk(
  remainder: Uint8Array,
  chunk: Uint8Array,
  options: FrameParseOptions = {},
): FrameParseResult {
  const maxFrameBytes = resolveMaxFrameBytes(options.maxFrameBytes);
  if (!(remainder instanceof Uint8Array) || !(chunk instanceof Uint8Array)) {
    throw new TypeError("parseFrameChunk requires Uint8Array inputs");
  }

  const frames: unknown[] = [];
  let pending: Buffer =
    remainder.byteLength === 0
      ? Buffer.alloc(0)
      : Buffer.from(remainder.buffer, remainder.byteOffset, remainder.byteLength);

  if (pending.byteLength > maxFrameBytes) {
    return failure(
      "FRAME_TOO_LARGE",
      `buffered frame ${pending.byteLength} exceeds ${maxFrameBytes} bytes`,
      frames,
    );
  }

  let cursor = 0;
  while (cursor <= chunk.byteLength) {
    const newline = chunk.indexOf(FRAME_DELIMITER, cursor);
    const segmentEnd = newline === -1 ? chunk.byteLength : newline;
    const segment = chunk.subarray(cursor, segmentEnd);
    const combinedBytes = pending.byteLength + segment.byteLength;

    if (combinedBytes > maxFrameBytes) {
      return failure(
        "FRAME_TOO_LARGE",
        `frame exceeds ${maxFrameBytes} bytes`,
        frames,
      );
    }

    if (newline === -1) {
      pending = Buffer.concat([pending, segment]);
      break;
    }

    const frameBytes =
      pending.byteLength === 0
        ? Buffer.from(segment)
        : Buffer.concat([pending, segment]);
    const decoded = decodeFrame(frameBytes);
    if (!decoded.ok) {
      return failure(decoded.code, decoded.detail, frames);
    }
    frames.push(decoded.value);
    pending = Buffer.alloc(0);
    cursor = newline + 1;
  }

  return Object.freeze({
    ok: true as const,
    frames: Object.freeze([...frames]),
    remainder: pending,
  });
}
