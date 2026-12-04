import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../exnessai-runtime/canonical.js";
import {
  admitOperation,
  assertAdmissionEnvelope,
  assertPayloadDigest,
  assertProtectedOrderAdmissionClass,
  completeOperation,
  markIndeterminate,
  readIdempotencyRecord,
  PROTECTED_ORDER_ADMISSION_CLASS,
  type AdmitOperationInput,
} from "../exnessai-runtime/fence/idempotency.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import { beginCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import { countJournalEntries } from "../exnessai-runtime/journal/chain.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";
import { HANDLER_CLASS_POLICY } from "../exnessai-runtime/protocol.js";

const AT = 3_000_000;
const DIGEST = sha256Hex('{"ping":1}');

const openStores: FenceStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newStore(): { store: FenceStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "exnessai-idempotency-"));
  tempDirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  openStores.push(store);
  beginCoordinatorTerm(store, "coordinator-idem-test", AT);
  return { store, dir };
}

function admission(overrides: Partial<AdmitOperationInput> = {}): AdmitOperationInput {
  return {
    serviceId: "worker-a",
    idempotencyKey: "key-1",
    operation: "health",
    payloadDigest: DIGEST,
    handlerClass: "READ_ONLY_REPEATABLE",
    nowUtc: AT,
    retryAfterMs: 30_000,
    ...overrides,
  };
}

describe("idempotent dispatch intent", () => {
  it("records intent before dispatch and reports in-flight repeats", () => {
    const { store } = newStore();

    const first = admitOperation(store, admission());
    expect(first.kind).toBe("NEW");
    expect(first.record.state).toBe("PENDING");
    expect(first.record.attempt).toBe(1);
    expect(first.record.dispatchId).toMatch(/^dispatch-/);
    expect(first.record.resultDigest).toBeNull();

    const repeat = admitOperation(store, admission({ nowUtc: AT + 10_000 }));
    expect(repeat.kind).toBe("IN_PROGRESS");
    expect(repeat.record.dispatchId).toBe(first.record.dispatchId);
  });

  it("permits a fresh attempt only after the in-flight window closes", () => {
    const { store } = newStore();
    admitOperation(store, admission());

    const boundary = admitOperation(store, admission({ nowUtc: AT + 29_999 }));
    expect(boundary.kind).toBe("IN_PROGRESS");

    const retry = admitOperation(store, admission({ nowUtc: AT + 30_000 }));
    expect(retry.kind).toBe("REASSIGNED");
    expect(retry.record.attempt).toBe(2);
    expect(retry.record.dispatchId).not.toBe(boundary.record.dispatchId);
    expect(retry.record.state).toBe("PENDING");
  });

  it("completes an operation and replays the stored result", () => {
    const { store } = newStore();
    const first = admitOperation(store, admission());

    const completed = completeOperation(store, {
      serviceId: "worker-a",
      idempotencyKey: "key-1",
      dispatchId: first.record.dispatchId,
      resultJson: '{"status":"ok"}',
      nowUtc: AT + 1_000,
    });

    expect(completed.state).toBe("COMPLETED");
    expect(completed.resultJson).toBe('{"status":"ok"}');
    expect(completed.resultDigest).toBe(sha256Hex('{"status":"ok"}'));

    const replay = admitOperation(store, admission({ nowUtc: AT + 2_000 }));
    expect(replay.kind).toBe("REPLAY_COMPLETED");
    expect(replay.record.resultJson).toBe('{"status":"ok"}');
    expect(replay.record.attempt).toBe(1);
  });

  it("treats a re-delivered identical result as a no-op", () => {
    const { store } = newStore();
    const first = admitOperation(store, admission());
    const input = {
      serviceId: "worker-a",
      idempotencyKey: "key-1",
      dispatchId: first.record.dispatchId,
      resultJson: '{"status":"ok"}',
      nowUtc: AT + 1_000,
    };

    completeOperation(store, input);
    const journalAfter = countJournalEntries(store);
    expect(completeOperation(store, input).state).toBe("COMPLETED");
    expect(countJournalEntries(store)).toBe(journalAfter);
  });

  it("rejects a stale dispatch attempt", () => {
    const { store } = newStore();
    const first = admitOperation(store, admission());
    admitOperation(store, admission({ nowUtc: AT + 30_000 }));

    expect(() =>
      completeOperation(store, {
        serviceId: "worker-a",
        idempotencyKey: "key-1",
        dispatchId: first.record.dispatchId,
        resultJson: "{}",
        nowUtc: AT + 30_001,
      }),
    ).toThrowError(/IDEMPOTENCY_STALE_DISPATCH/);
  });

  it("rejects a conflicting reuse of the same key", () => {
    const { store } = newStore();
    admitOperation(store, admission());

    expect(() =>
      admitOperation(store, admission({ payloadDigest: sha256Hex("other") })),
    ).toThrowError(/IDEMPOTENCY_CONFLICT/);
    expect(() =>
      admitOperation(store, admission({ operation: "echo-digest" })),
    ).toThrowError(/IDEMPOTENCY_CONFLICT/);
  });

  it("marks a failed dispatch indeterminate and never retries it", () => {
    const { store } = newStore();
    const first = admitOperation(store, admission());

    const marked = markIndeterminate(store, {
      serviceId: "worker-a",
      idempotencyKey: "key-1",
      dispatchId: first.record.dispatchId,
      nowUtc: AT + 1_000,
    });
    expect(marked.state).toBe("INDETERMINATE");

    const again = admitOperation(store, admission({ nowUtc: AT + 60_000 }));
    expect(again.kind).toBe("INDETERMINATE");

    expect(() =>
      completeOperation(store, {
        serviceId: "worker-a",
        idempotencyKey: "key-1",
        dispatchId: first.record.dispatchId,
        resultJson: "{}",
        nowUtc: AT + 61_000,
      }),
    ).toThrowError(/IDEMPOTENCY_INDETERMINATE/);
  });

  it("scopes keys per service rather than globally", () => {
    const { store } = newStore();

    const a = admitOperation(store, admission({ serviceId: "worker-a" }));
    const b = admitOperation(store, admission({ serviceId: "worker-b" }));

    expect(a.kind).toBe("NEW");
    expect(b.kind).toBe("NEW");
    expect(a.record.dispatchId).not.toBe(b.record.dispatchId);

    completeOperation(store, {
      serviceId: "worker-a",
      idempotencyKey: "key-1",
      dispatchId: a.record.dispatchId,
      resultJson: '{"service":"a"}',
      nowUtc: AT + 500,
    });

    expect(readIdempotencyRecord(store, "worker-a", "key-1")?.state).toBe("COMPLETED");
    expect(readIdempotencyRecord(store, "worker-b", "key-1")?.state).toBe("PENDING");
  });

  it("refuses unknown records, unset tolerances and prohibited classes", () => {
    const { store } = newStore();

    expect(() =>
      completeOperation(store, {
        serviceId: "worker-a",
        idempotencyKey: "missing",
        dispatchId: "dispatch-x",
        resultJson: "{}",
        nowUtc: AT,
      }),
    ).toThrowError(/IDEMPOTENCY_UNKNOWN/);

    expect(() => admitOperation(store, admission({ retryAfterMs: 0 }))).toThrowError(
      /TOLERANCE_UNSET/,
    );

    expect(() =>
      admitOperation(store, admission({ handlerClass: "SIDE_EFFECTING" })),
    ).toThrowError(/HANDLER_CLASS_PROHIBITED/);

    expect(() => admitOperation(store, admission({ serviceId: "x" }))).toThrowError(
      /IDENTITY_INVALID/,
    );
  });

  it("keeps the journal chain valid through every transition", () => {
    const { store, dir } = newStore();
    const first = admitOperation(store, admission());
    admitOperation(store, admission({ nowUtc: AT + 30_000 }));
    completeOperation(store, {
      serviceId: "worker-a",
      idempotencyKey: "key-1",
      dispatchId: readIdempotencyRecord(store, "worker-a", "key-1")!.dispatchId,
      resultJson: '{"status":"ok"}',
      nowUtc: AT + 31_000,
    });
    markIndeterminate(store, {
      serviceId: "worker-a",
      idempotencyKey: "key-2",
      dispatchId: admitOperation(store, admission({ idempotencyKey: "key-2" })).record.dispatchId,
      nowUtc: AT + 32_000,
    });

    expect(first.kind).toBe("NEW");
    expect(() => verifyJournal(store)).not.toThrow();
    store.close();

    const reopened = openFenceStore(join(dir, "fence.db"));
    openStores.push(reopened);
    expect(() => verifyJournal(reopened)).not.toThrow();
  });

  it("rejects operations outside the protocol before touching durable state", () => {
    const { store } = newStore();
    const before = countJournalEntries(store);

    expect(() => admitOperation(store, admission({ operation: "submit-order" }))).toThrowError(
      /OPERATION_NOT_PERMITTED/,
    );
    expect(() => admitOperation(store, admission({ operation: "" }))).toThrowError(
      /OPERATION_NOT_PERMITTED/,
    );
    expect(() => admitOperation(store, admission({ operation: "HEALTH" }))).toThrowError(
      /OPERATION_NOT_PERMITTED/,
    );

    expect(countJournalEntries(store)).toBe(before);
    expect(readIdempotencyRecord(store, "worker-a", "key-1")).toBeNull();
  });

  it("rejects payload digests that are not canonical SHA-256 hex", () => {
    const { store } = newStore();
    const before = countJournalEntries(store);

    for (const payloadDigest of ["", "abc", "A".repeat(64), "g".repeat(64), `${DIGEST}00`]) {
      expect(() => admitOperation(store, admission({ payloadDigest }))).toThrowError(
        /ENVELOPE_SHAPE_INVALID/,
      );
    }

    expect(countJournalEntries(store)).toBe(before);
    expect(readIdempotencyRecord(store, "worker-a", "key-1")).toBeNull();
  });

  it("rejects invalid timestamps at every idempotency transition", () => {
    const { store } = newStore();
    const first = admitOperation(store, admission());
    const before = countJournalEntries(store);

    for (const nowUtc of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(() => admitOperation(store, admission({ nowUtc }))).toThrowError(
        /IDEMPOTENCY_UNKNOWN/,
      );
      expect(() =>
        completeOperation(store, {
          serviceId: "worker-a",
          idempotencyKey: "key-1",
          dispatchId: first.record.dispatchId,
          resultJson: "{}",
          nowUtc,
        }),
      ).toThrowError(/IDEMPOTENCY_UNKNOWN/);
      expect(() =>
        markIndeterminate(store, {
          serviceId: "worker-a",
          idempotencyKey: "key-1",
          dispatchId: first.record.dispatchId,
          nowUtc,
        }),
      ).toThrowError(/IDEMPOTENCY_UNKNOWN/);
    }

    expect(countJournalEntries(store)).toBe(before);
    expect(readIdempotencyRecord(store, "worker-a", "key-1")?.state).toBe("PENDING");
  });
});

describe("F-07 protected-order admission contract", () => {
  it("accepts a well-formed admission envelope and rejects malformed fields", () => {
    expect(() =>
      assertAdmissionEnvelope({
        serviceId: "exnessai-gw",
        idempotencyKey: "ord-1",
        payloadDigest: DIGEST,
        nowUtc: AT,
      }),
    ).not.toThrow();

    for (const payloadDigest of ["", "abc", "A".repeat(64), "g".repeat(64)]) {
      expect(() =>
        assertAdmissionEnvelope({
          serviceId: "exnessai-gw",
          idempotencyKey: "ord-1",
          payloadDigest,
          nowUtc: AT,
        }),
      ).toThrowError(/ENVELOPE_SHAPE_INVALID/);
    }

    expect(() =>
      assertAdmissionEnvelope({
        serviceId: "exnessai-gw",
        idempotencyKey: "",
        payloadDigest: DIGEST,
        nowUtc: AT,
      }),
    ).toThrowError(/IDEMPOTENCY_UNKNOWN/);

    expect(() =>
      assertAdmissionEnvelope({
        serviceId: "x",
        idempotencyKey: "ord-1",
        payloadDigest: DIGEST,
        nowUtc: AT,
      }),
    ).toThrowError(/IDENTITY_INVALID/);

    for (const nowUtc of [Number.NaN, -1, 1.5]) {
      expect(() =>
        assertAdmissionEnvelope({
          serviceId: "exnessai-gw",
          idempotencyKey: "ord-1",
          payloadDigest: DIGEST,
          nowUtc,
        }),
      ).toThrowError(/IDEMPOTENCY_UNKNOWN/);
    }
  });

  it("validates the payload digest on its own", () => {
    expect(() => assertPayloadDigest(DIGEST)).not.toThrow();
    expect(() => assertPayloadDigest("0".repeat(64))).not.toThrow();
    for (const digest of ["", "abc", "A".repeat(64), "z".repeat(64), `${DIGEST}00`]) {
      expect(() => assertPayloadDigest(digest)).toThrowError(/ENVELOPE_SHAPE_INVALID/);
    }
  });

  it("keeps the protected-order class non-repeatable and non-dispatchable", () => {
    expect(() => assertProtectedOrderAdmissionClass()).not.toThrow();
    expect(PROTECTED_ORDER_ADMISSION_CLASS).toBe("SIDE_EFFECTING");
    const policy = HANDLER_CLASS_POLICY[PROTECTED_ORDER_ADMISSION_CLASS];
    expect(policy.repeatable).toBe(false);
    expect(policy.permitted).toBe(false);
    expect(HANDLER_CLASS_POLICY.READ_ONLY_REPEATABLE.repeatable).toBe(true);
  });
});
