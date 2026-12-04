import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalize } from "../exnessai-runtime/canonical.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import { beginCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import { readIdempotencyRecord } from "../exnessai-runtime/fence/idempotency.js";
import { verifyOrQuarantineJournal } from "../exnessai-runtime/journal/a7-trust.js";
import { verifyJournal } from "../exnessai-runtime/journal/verify.js";
import {
  closePositionWithHumanAuth,
  readGatewayLatch,
  submitProtectedOrder,
  type BrokerTransport,
  type EmergencyAlert,
} from "../exnessai-runtime/gateway.js";

const dirs: string[] = [];
const stores: FenceStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) {
    try { s.close(); } catch { /* noop */ }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function newGatewayStore(): FenceStore {
  const dir = mkdtempSync(join(tmpdir(), "exnessai-gw-"));
  dirs.push(dir);
  const store = openFenceStore(join(dir, "fence.db"));
  stores.push(store);
  beginCoordinatorTerm(store, "coordinator-gw-test", 1_000_000);
  return store;
}

const baseSubmission = {
  serviceId: "exnessai-gw",
  idempotencyKey: "ord-key-001",
  isDemoAccount: true,
  openPositionsCount: 0,
  nowUtc: 1_001_000,
  economics: {
    symbol: "XAUUSD",
    direction: "BUY" as const,
    volumeLotsDecimal: "0.01",
    volumeMinDecimal: "0.01",
    volumeStepDecimal: "0.01",
    entryPriceDecimal: "2650.00",
    stopLossDecimal: "2649.00",
    takeProfitDecimal: "2652.00",
    bidDecimal: "2649.90",
    askDecimal: "2650.00",
    tickSizeDecimal: "0.01",
    tickValueUsdDecimal: "1.000000",
    contractSizeDecimal: "100",
    roundTurnCommissionUsdDecimal: "0.070000",
    slippageAllowanceUsdDecimal: "0.030000",
    swapUsdDecimal: "0.000000",
    quoteTimestampMs: 1_000_000,
    nowMs: 1_001_000,
    fxConversion: { kind: "IDENTITY" as const },
  },
};

/**
 * Test-scoped trust injection. The production default remains the frozen
 * `RISK_POLICY_TRUST` with `executionPermitted: false`; these lifecycle tests
 * explicitly opt in so they can exercise the downstream gateway stages.
 */
const TEST_TRUST = Object.freeze({
  executionPermitted: true,
  productionExecutionGateway: false,
});

function submitWithTestTrust(
  store: FenceStore,
  transport: BrokerTransport,
  input: Parameters<typeof submitProtectedOrder>[2],
  onAlert?: (alert: EmergencyAlert) => void,
) {
  return submitProtectedOrder(store, transport, input, onAlert, undefined, TEST_TRUST);
}

describe("B02 & B09 gateway integration: ambiguous outcomes, 0 retries, & 5-stage SL", () => {
  it("passes 5-stage SL lifecycle on valid demo submission", async () => {
    const store = newGatewayStore();
    const transport: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => ({ retcode: 10009, ticket: "TKT-101" }),
      getPosition: async (ticket) => ({
        ticket, symbol: "XAUUSD", volumeLotsDecimal: "0.01", slDecimal: "2649.000000", observedAfterMs: 42,
      }),
      closePosition: async () => ({ closed: true, retcode: 10009 }),
    };

    const res = await submitWithTestTrust(store, transport, baseSubmission);
    expect(res.outcome).toBe("FILLED_SL_VERIFIED");
    expect(res.latch.status).toBe("OPEN");
    expect(verifyJournal(store).headSeq).toBeGreaterThanOrEqual(2);
  });

  it("B02: triggers 5-step atomic freeze on 10012 timeout & 10031 disconnect with ZERO retries or auto-closes", async () => {
    for (const retcode of [10012, 10031] as const) {
      const store = newGatewayStore();
      let sendCalls = 0;
      let closeCalls = 0;
      const alerts: EmergencyAlert[] = [];

      const transport: BrokerTransport = {
        orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
        orderSend: async () => {
          sendCalls += 1;
          return { retcode, comment: retcode === 10012 ? "TRADE_RETCODE_TIMEOUT" : "TRADE_RETCODE_CONNECTION" };
        },
        getPosition: async () => null,
        closePosition: async () => {
          closeCalls += 1;
          return { closed: true, retcode: 10009 };
        },
      };

      const res = await submitWithTestTrust(store, transport, baseSubmission, (a) => alerts.push(a));
      expect(res.outcome).toBe("LOCKED_AMBIGUOUS_OR_SL_FAULT");
      if (res.outcome === "LOCKED_AMBIGUOUS_OR_SL_FAULT") {
        expect(res.reasonCode).toBe(`RETCODE_${retcode}_AMBIGUOUS`);
        expect(res.retryAttempts).toBe(0);
        expect(res.autoCloseAttempted).toBe(false);
      }
      expect(sendCalls).toBe(1);
      expect(closeCalls).toBe(0);
      expect(alerts).toHaveLength(1);
      expect(readGatewayLatch(store).status).toBe("LOCKED");
      expect(readGatewayLatch(store).entriesBlocked).toBe(true);
      expect(readIdempotencyRecord(store, "exnessai-gw", "ord-key-001")?.state).toBe("INDETERMINATE");

      // Step 1 global entry inhibit blocks subsequent order submissions
      const blocked = await submitWithTestTrust(store, transport, {
        ...baseSubmission,
        idempotencyKey: "ord-key-002",
      });
      expect(blocked).toMatchObject({ outcome: "REJECTED_PRE_SUBMIT", reasonCode: "GATEWAY_LATCH_LOCKED" });
      expect(sendCalls).toBe(1);
    }
  });

  it("B09: triggers atomic freeze when post-fill SL is missing, 0, or >500ms, never auto-closing", async () => {
    const store = newGatewayStore();
    let closeCalls = 0;
    const alerts: EmergencyAlert[] = [];

    const transport: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => ({ retcode: 10009, ticket: "TKT-NO-SL" }),
      getPosition: async (ticket) => ({
        ticket, symbol: "XAUUSD", volumeLotsDecimal: "0.01", slDecimal: "0.000000", observedAfterMs: 120,
      }),
      closePosition: async () => {
        closeCalls += 1;
        return { closed: true, retcode: 10009 };
      },
    };

    const res = await submitWithTestTrust(store, transport, baseSubmission, (a) => alerts.push(a));
    expect(res).toMatchObject({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "POST_FILL_SL_MISSING_OR_LATE",
      autoCloseAttempted: false,
    });
    expect(closeCalls).toBe(0);
    expect(alerts).toHaveLength(1);

    // Closing an existing position without signed human authorization fails closed
    const kp = generateKeyPairSync("ed25519");
    await expect(
      closePositionWithHumanAuth(transport, {
        ticket: "TKT-NO-SL",
        operatorAuthId: "",
        issuedAtUtc: 1000,
        expiresAtUtc: 2000,
        nowUtc: 1500,
        operatorSignatureBase64Url: "invalid",
        operatorPublicKey: kp.publicKey,
      }),
    ).rejects.toThrow(/AUTO_CLOSURE_PROHIBITED/);
    expect(closeCalls).toBe(0);

    // Valid signed human authorization is allowed
    const msg = canonicalize({
      action: "HUMAN_AUTHORIZED_CLOSE",
      ticket: "TKT-NO-SL",
      operatorAuthId: "OP-CLOSE-001",
      issuedAtUtc: 1000,
      expiresAtUtc: 2000,
    });
    const sig = sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("base64url");
    const closed = await closePositionWithHumanAuth(transport, {
      ticket: "TKT-NO-SL",
      operatorAuthId: "OP-CLOSE-001",
      issuedAtUtc: 1000,
      expiresAtUtc: 2000,
      nowUtc: 1500,
      operatorSignatureBase64Url: sig,
      operatorPublicKey: kp.publicKey,
    });
    expect(closed).toEqual({ closed: true, retcode: 10009 });
    expect(closeCalls).toBe(1);
  });

  it("blocks non-demo accounts fail-closed before OrderCheck/OrderSend", async () => {
    const store = newGatewayStore();
    let checkCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async () => { checkCalls += 1; return null; },
      orderSend: async () => null,
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };
    const res = await submitWithTestTrust(store, transport, { ...baseSubmission, isDemoAccount: false });
    expect(res).toMatchObject({ outcome: "REJECTED_PRE_SUBMIT", reasonCode: "LIVE_TRADING_PROHIBITED" });
    expect(checkCalls).toBe(0);
  });

  it("B09 boundary: passes at 500ms exact SL verify SLA, locks at 501ms, rejects OrderCheck sl=0, and blocks duplicate completed keys", async () => {
    // 1. Exact 500ms boundary passes; duplicate idempotencyKey fails closed with 0 extra OrderSend calls
    const store1 = newGatewayStore();
    let sendCount1 = 0;
    const t500: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => { sendCount1 += 1; return { retcode: 10009, ticket: "TKT-500" }; },
      getPosition: async (ticket) => ({ ticket, symbol: "XAUUSD", volumeLotsDecimal: "0.01", slDecimal: "2649.000000", observedAfterMs: 500 }),
      closePosition: async () => ({ closed: true, retcode: 10009 }),
    };
    expect((await submitWithTestTrust(store1, t500, baseSubmission)).outcome).toBe("FILLED_SL_VERIFIED");
    const dup = await submitWithTestTrust(store1, t500, baseSubmission);
    expect(dup).toMatchObject({ outcome: "REJECTED_PRE_SUBMIT", reasonCode: "DUPLICATE_DISPATCH_PROHIBITED" });
    expect(sendCount1).toBe(1);

    // 2. 501ms late SL triggers atomic freeze with 0 retries & 0 auto-closures
    const store2 = newGatewayStore();
    let closeCalls2 = 0;
    const t501: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => ({ retcode: 10009, ticket: "TKT-501" }),
      getPosition: async (ticket) => ({ ticket, symbol: "XAUUSD", volumeLotsDecimal: "0.01", slDecimal: "2649.000000", observedAfterMs: 501 }),
      closePosition: async () => { closeCalls2 += 1; return { closed: true, retcode: 10009 }; },
    };
    const late = await submitWithTestTrust(store2, t501, { ...baseSubmission, idempotencyKey: "ord-501" });
    expect(late).toMatchObject({ outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT", reasonCode: "POST_FILL_SL_MISSING_OR_LATE", autoCloseAttempted: false });
    expect(closeCalls2).toBe(0);

    // 3. OrderCheck sl=0 triggers atomic latch BEFORE any OrderSend call
    const store3 = newGatewayStore();
    let sendCalls3 = 0;
    const tCheckZero: BrokerTransport = {
      orderCheck: async () => ({ retcode: 0, slConfirmedDecimal: "0.000000" }),
      orderSend: async () => { sendCalls3 += 1; return { retcode: 10009, ticket: "TKT-NONE" }; },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };
    const zeroCheck = await submitWithTestTrust(store3, tCheckZero, { ...baseSubmission, idempotencyKey: "ord-check-0" });
    expect(zeroCheck).toMatchObject({ outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT", reasonCode: "ORDER_CHECK_SL_REJECTED", retryAttempts: 0 });
    expect(sendCalls3).toBe(0);

    // 4. Transport exception in OrderSend triggers 5-step freeze with 1 attempt / 0 retries
    const store4 = newGatewayStore();
    let sendCalls4 = 0;
    const tThrow: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => { sendCalls4 += 1; throw new Error("socket reset"); },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };
    const thrown = await submitWithTestTrust(store4, tThrow, { ...baseSubmission, idempotencyKey: "ord-throw" });
    expect(thrown).toMatchObject({ outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT", reasonCode: "ORDER_SEND_TRANSPORT_AMBIGUOUS", retryAttempts: 0, autoCloseAttempted: false });
    expect(sendCalls4).toBe(1);
  });

  it("D4: blocks gateway entries when the journal is quarantined", async () => {
    const store = newGatewayStore();
    store.db.prepare("UPDATE journal_entry SET detail = '{\"tampered\":true}' WHERE seq = 1").run();
    expect(() =>
      verifyOrQuarantineJournal(store, join(dirname(store.path), "journal.corrupt")),
    ).toThrowError(/JOURNAL_CORRUPT/);

    const transport: BrokerTransport = {
      orderCheck: async (req) => ({ retcode: 0, slConfirmedDecimal: req.slDecimal }),
      orderSend: async () => ({ retcode: 10009, ticket: "TKT-NEVER" }),
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };
    const blocked = await submitWithTestTrust(store, transport, {
      ...baseSubmission,
      idempotencyKey: "ord-quarantined",
    });
    expect(blocked).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "JOURNAL_QUARANTINED",
    });
    expect(blocked.latch.status).toBe("LOCKED");
    expect(blocked.latch.entriesBlocked).toBe(true);
  });

  it("rejects the default policy with EXECUTION_NOT_PERMITTED before any broker call", async () => {
    const store = newGatewayStore();
    let checkCalls = 0;
    let sendCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async () => { checkCalls += 1; return null; },
      orderSend: async () => { sendCalls += 1; return null; },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };

    const result = await submitProtectedOrder(store, transport, baseSubmission);

    expect(result).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "EXECUTION_NOT_PERMITTED",
    });
    expect(checkCalls).toBe(0);
    expect(sendCalls).toBe(0);
    expect(readGatewayLatch(store).status).toBe("OPEN");
  });

  it("rejects a pre-existing INDETERMINATE order without another OrderCheck or OrderSend", async () => {
    const store = newGatewayStore();
    let checkCalls = 0;
    let sendCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async () => {
        checkCalls += 1;
        return null;
      },
      orderSend: async () => {
        sendCalls += 1;
        return null;
      },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };

    store.db
      .prepare(
        `INSERT INTO idempotency (
           service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
           attempt, result_json, result_digest, created_at_utc, updated_at_utc
         ) VALUES (?, ?, 'order_send_protected', ?, 'INDETERMINATE', ?, 1, NULL, NULL, ?, ?)`,
      )
      .run(
        "exnessai-gw",
        "ord-indeterminate",
        "a".repeat(64),
        "ord-indeterminate-dispatch",
        1_001_000,
        1_001_000,
      );

    const result = await submitWithTestTrust(store, transport, {
      ...baseSubmission,
      idempotencyKey: "ord-indeterminate",
    });

    expect(result).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "IDEMPOTENCY_INDETERMINATE",
    });
    expect(checkCalls).toBe(0);
    expect(sendCalls).toBe(0);
    expect(readIdempotencyRecord(store, "exnessai-gw", "ord-indeterminate")?.state).toBe(
      "INDETERMINATE",
    );
  });

  it("maps an idempotency insert race to IDEMPOTENCY_CONFLICT without broker calls", async () => {
    const store = newGatewayStore();
    let checkCalls = 0;
    let sendCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async () => {
        checkCalls += 1;
        return null;
      },
      orderSend: async () => {
        sendCalls += 1;
        return null;
      },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };

    const originalImmediate = store.immediate.bind(store);
    let injected = false;
    Object.defineProperty(store, "immediate", {
      configurable: true,
      value: <T>(fn: () => T): T => {
        if (!injected && fn.toString().includes("INSERT INTO idempotency")) {
          injected = true;
          // Commit a competing row after the gateway's pre-check but before
          // its admission transaction, producing the real UNIQUE conflict.
          store.db
            .prepare(
              `INSERT INTO idempotency (
                 service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
                 attempt, result_json, result_digest, created_at_utc, updated_at_utc
               ) VALUES (?, ?, 'order_send_protected', ?, 'PENDING', ?, 1, NULL, NULL, ?, ?)`,
            )
            .run(
              "exnessai-gw",
              "ord-race",
              "b".repeat(64),
              "race-dispatch",
              1_001_000,
              1_001_000,
            );
        }
        return originalImmediate(fn);
      },
    });

    await expect(
      submitWithTestTrust(store, transport, {
        ...baseSubmission,
        idempotencyKey: "ord-race",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    expect(injected).toBe(true);
    expect(checkCalls).toBe(0);
    expect(sendCalls).toBe(0);
    expect(readIdempotencyRecord(store, "exnessai-gw", "ord-race")?.state).toBe("PENDING");
  });

  it("does not retry or send a second order after an ambiguous outcome", async () => {
    const store = newGatewayStore();
    let checkCalls = 0;
    let sendCalls = 0;
    const transport: BrokerTransport = {
      orderCheck: async (req) => {
        checkCalls += 1;
        return { retcode: 0, slConfirmedDecimal: req.slDecimal };
      },
      orderSend: async () => {
        sendCalls += 1;
        return { retcode: 10012, comment: "TRADE_RETCODE_TIMEOUT" };
      },
      getPosition: async () => null,
      closePosition: async () => ({ closed: false, retcode: 0 }),
    };

    const first = await submitWithTestTrust(store, transport, baseSubmission);
    expect(first).toMatchObject({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "RETCODE_10012_AMBIGUOUS",
      retryAttempts: 0,
      autoCloseAttempted: false,
    });
    expect(checkCalls).toBe(1);
    expect(sendCalls).toBe(1);

    const second = await submitWithTestTrust(store, transport, {
      ...baseSubmission,
      idempotencyKey: "ord-no-retry-2",
    });
    expect(second).toMatchObject({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "GATEWAY_LATCH_LOCKED",
    });
    expect(checkCalls).toBe(1);
    expect(sendCalls).toBe(1);
  });
});
