/**
 * B02 & B09 Production Execution Gateway Guard:
 *  - Enforces 5-stage mandatory Stop-Loss lifecycle (Intent + E-9 -> OrderCheck ->
 *    Single OrderSend -> <=500ms Post-Fill Position SL Verification -> Atomic Latch).
 *  - Enforces strict zero-automatic-retry on ambiguous outcomes (10012 timeout,
 *    10031 disconnect, null/malformed broker reply, or transport exception).
 *  - Atomically locks global trade entries (`gateway_latch`), captures forensic
 *    evidence in SQLite WAL, appends to hash-chained journal, emits urgent
 *    operator alert, and prohibits automated emergency position closure (requires
 *    explicit human authorization signature/token).
 */

import { verify, type KeyObject } from "node:crypto";
import { canonicalDigest, canonicalize } from "./canonical.js";
import { fault, RuntimeFault } from "./errors.js";
import {
  assertAdmissionEnvelope,
  assertProtectedOrderAdmissionClass,
  completeOperation,
  markIndeterminate,
  readIdempotencyRecord,
} from "./fence/idempotency.js";
import { isSqliteConstraintViolation, type FenceStore } from "./fence/store.js";
import { appendJournalEntry, readJournalChainId, readJournalHead } from "./journal/chain.js";
import { readQuarantineState, type QuarantineState } from "./journal/a7-trust.js";
import { verifyJournal, type JournalVerification } from "./journal/verify.js";
import {
  createJournalQuarantineService,
  type JournalQuarantineService,
} from "./journal/quarantine-service.js";
import { assertServiceId } from "./identity.js";
import {
  evaluateE9OrderEconomics,
  formatMicroDecimal,
  parseMicroDecimal,
  type E9ApprovedSymbol,
  type E9Direction,
  type E9EvaluationInput,
} from "../risk-policy/e9-fixed-point.js";
import { RISK_POLICY_TRUST } from "../risk-policy/policy.js";

export const POST_FILL_SL_VERIFY_DEADLINE_MS = 500;
export const AMBIGUOUS_RETCODES = Object.freeze([10012, 10031] as const);

/**
 * Explicit integrity observation for a latch read. `UNVERIFIED` means the
 * journal was not verified by this call; it is not an assertion of corruption,
 * but an OPEN latch must never be read as proof of a verified chain.
 */
export type GatewayIntegrityState = "VERIFIED" | "UNVERIFIED" | "QUARANTINED" | "UNAVAILABLE";

export interface GatewayLatchState {
  readonly status: "OPEN" | "LOCKED";
  readonly entriesBlocked: boolean;
  readonly reason: string | null;
  readonly lockedAtUtc: number | null;
  readonly alertId: string | null;
  readonly rawEvidenceJson: string | null;
  readonly integrity: GatewayIntegrityState;
}

export interface BrokerOrderRequest {
  readonly symbol: E9ApprovedSymbol;
  readonly direction: E9Direction;
  readonly volumeLotsDecimal: string;
  readonly priceDecimal: string;
  readonly slDecimal: string;
  readonly tpDecimal: string;
  readonly dispatchId: string;
  readonly idempotencyKey: string;
}

export interface BrokerOrderCheckResult {
  readonly retcode: number;
  readonly slConfirmedDecimal: string;
  readonly comment?: string;
}

export interface BrokerOrderSendResult {
  readonly retcode: number;
  readonly ticket?: string;
  readonly slAppliedDecimal?: string | null;
  readonly elapsedVerifyMs?: number;
  readonly comment?: string;
}

export interface BrokerPositionSnapshot {
  readonly ticket: string;
  readonly symbol: string;
  readonly volumeLotsDecimal: string;
  readonly slDecimal: string | null;
  readonly observedAfterMs: number;
}

export interface BrokerTransport {
  orderCheck(req: BrokerOrderRequest): Promise<BrokerOrderCheckResult | null>;
  orderSend(req: BrokerOrderRequest): Promise<BrokerOrderSendResult | null>;
  getPosition(ticket: string): Promise<BrokerPositionSnapshot | null>;
  closePosition(ticket: string, authReceiptId: string): Promise<{ closed: boolean; retcode: number }>;
}

export interface ProtectedOrderSubmissionInput {
  readonly serviceId: string;
  readonly idempotencyKey: string;
  readonly isDemoAccount: boolean;
  readonly openPositionsCount: number;
  readonly nowUtc: number;
  readonly economics: E9EvaluationInput;
}

/**
 * Trust switches consumed by the gateway before any broker call.
 *
 * Production always uses the frozen `RISK_POLICY_TRUST` default, whose
 * `executionPermitted` is `false`. The explicit parameter exists so tests can
 * exercise the downstream lifecycle without mutating the global policy; it is
 * never derived from caller input.
 */
export interface GatewayExecutionTrust {
  readonly executionPermitted: boolean;
  readonly productionExecutionGateway: boolean;
}

export type ProtectedOrderOutcome =
  | {
      readonly outcome: "FILLED_SL_VERIFIED";
      readonly ticket: string;
      readonly dispatchId: string;
      readonly slDecimal: string;
      readonly netRiskUsd: string;
      readonly netRewardUsd: string;
      readonly latch: GatewayLatchState;
    }
  | {
      readonly outcome: "REJECTED_PRE_SUBMIT";
      readonly reasonCode: string;
      readonly detail: string;
      readonly latch: GatewayLatchState;
    }
  | {
      readonly outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT";
      readonly reasonCode: string;
      readonly detail: string;
      readonly dispatchId?: string;
      readonly alertId: string;
      readonly retryAttempts: 0;
      readonly autoCloseAttempted: false;
      readonly latch: GatewayLatchState;
    };

export interface EmergencyAlert {
  readonly alertId: string;
  readonly atUtc: number;
  readonly reasonCode: string;
  readonly detail: string;
  readonly latchStatus: "LOCKED";
}

function ensureGatewaySchema(store: FenceStore): void {
  store.immediate(() => {
    // Schema initialization is still a durable write. Refuse it mid-flight if
    // quarantine became authoritative after the caller's pre-check.
    const quarantine = readQuarantineState(store);
    if (quarantine.status === "QUARANTINED") {
      throw fault(
        "JOURNAL_CORRUPT",
        `journal is quarantined (${quarantine.alertCode ?? "no alert code"}): ${quarantine.reason ?? "unknown reason"}`,
      );
    }
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS gateway_latch (
        singleton         INTEGER PRIMARY KEY CHECK (singleton = 1),
        status            TEXT NOT NULL CHECK (status IN ('OPEN', 'LOCKED')),
        entries_blocked   INTEGER NOT NULL CHECK (entries_blocked IN (0, 1)),
        reason            TEXT,
        locked_at_utc     INTEGER,
        alert_id          TEXT,
        raw_evidence_json TEXT
      );
      CREATE TABLE IF NOT EXISTS gateway_orders (
        service_id      TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        dispatch_id     TEXT NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('PENDING', 'COMPLETED', 'INDETERMINATE')),
        payload_digest  TEXT NOT NULL,
        created_at_utc  INTEGER NOT NULL,
        updated_at_utc  INTEGER NOT NULL,
        PRIMARY KEY (service_id, idempotency_key)
      ) WITHOUT ROWID;
    `);
    store.db
      .prepare(
        `INSERT OR IGNORE INTO gateway_latch (singleton, status, entries_blocked, reason, locked_at_utc, alert_id, raw_evidence_json)
         VALUES (1, 'OPEN', 0, NULL, NULL, NULL, NULL)`,
      )
      .run();
  });
}

function lockedLatchFromQuarantine(state: QuarantineState): GatewayLatchState {
  return Object.freeze({
    status: "LOCKED" as const,
    entriesBlocked: true,
    reason: state.reason,
    lockedAtUtc: state.atUtc,
    alertId: state.alertCode,
    rawEvidenceJson: null,
    integrity: "QUARANTINED" as const,
  });
}

function unavailableLatch(detail: string): GatewayLatchState {
  return Object.freeze({
    status: "LOCKED" as const,
    entriesBlocked: true,
    reason: detail,
    lockedAtUtc: null,
    alertId: null,
    rawEvidenceJson: null,
    integrity: "UNAVAILABLE" as const,
  });
}

/**
 * Decide the integrity observation for a latch read.
 *
 * A caller-supplied verification is evidence about one specific chain at one
 * instant. It is accepted as `VERIFIED` only when:
 *
 *  - its state is `VERIFIED` (an empty/`UNINITIALISED` journal is not verified
 *    even though its head is the genesis value);
 *  - its persisted chain identity is present and equals the current identity;
 *  - its head still equals the current head; and
 *  - a fresh full-chain verification still succeeds.
 *
 * The final re-verification is deliberate. Head equality alone cannot detect a
 * non-head row tampered after the caller's verification, and a stale
 * verification must not be replayed merely because the head still matches.
 * This path performs reads only; it never writes or initialises anything.
 */
function integrityFor(
  store: FenceStore,
  verification: JournalVerification | undefined,
): GatewayIntegrityState {
  if (verification === undefined) return "UNVERIFIED";
  if (verification.state !== "VERIFIED") return "UNVERIFIED";

  let head: { seq: number; headHash: string };
  let chainId: string | null;
  try {
    head = readJournalHead(store);
    chainId = readJournalChainId(store);
  } catch (error) {
    return error instanceof RuntimeFault ? "UNVERIFIED" : "UNAVAILABLE";
  }

  if (
    verification.chainId === null ||
    chainId === null ||
    verification.chainId !== chainId
  ) {
    return "UNVERIFIED";
  }
  if (head.seq !== verification.headSeq || head.headHash !== verification.headHash) {
    return "UNVERIFIED";
  }

  try {
    const fresh = verifyJournal(store);
    if (
      fresh.state !== "VERIFIED" ||
      fresh.chainId === null ||
      fresh.chainId !== chainId ||
      fresh.headSeq !== head.seq ||
      fresh.headHash !== head.headHash ||
      fresh.entries !== verification.entries
    ) {
      return "UNVERIFIED";
    }
  } catch (error) {
    return error instanceof RuntimeFault ? "UNVERIFIED" : "UNAVAILABLE";
  }

  return "VERIFIED";
}

function quarantineRejection(
  state: QuarantineState,
  cause: unknown,
): ProtectedOrderOutcome {
  const quarantined = state.status === "QUARANTINED";
  const detail = state.reason
    ?? (cause instanceof Error ? cause.message : "journal integrity verification failed");
  return Object.freeze({
    outcome: "REJECTED_PRE_SUBMIT" as const,
    reasonCode: quarantined ? "JOURNAL_QUARANTINED" : "JOURNAL_INTEGRITY_FAILURE",
    detail,
    latch: lockedLatchFromQuarantine(state),
  });
}

export interface ReadGatewayLatchOptions {
  /**
   * A verification taken by the caller. It is reported as `VERIFIED` only if it
   * is `VERIFIED`, belongs to this chain, still matches the persisted head, and
   * the full chain re-verifies now. Omitted means `UNVERIFIED`.
   */
  readonly verification?: JournalVerification;
}

export function readGatewayLatch(
  store: FenceStore,
  options: ReadGatewayLatchOptions = {},
): GatewayLatchState {
  // This is a read path: it never creates the gateway schema. Callers that
  // need the schema call `ensureGatewaySchema` (submit and emergency latch).
  let quarantine: QuarantineState;
  try {
    quarantine = readQuarantineState(store);
  } catch (error) {
    return unavailableLatch(error instanceof Error ? error.message : String(error));
  }
  if (quarantine.status === "QUARANTINED") {
    return lockedLatchFromQuarantine(quarantine);
  }

  try {
    const table = store.db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'gateway_latch'",
      )
      .get() as { present: number } | undefined;
    if (table === undefined) {
      return Object.freeze({
        status: "OPEN" as const,
        entriesBlocked: false,
        reason: null,
        lockedAtUtc: null,
        alertId: null,
        rawEvidenceJson: null,
        integrity: integrityFor(store, options.verification),
      });
    }

    const row = store.db
      .prepare(
        `SELECT status, entries_blocked, reason, locked_at_utc, alert_id, raw_evidence_json
           FROM gateway_latch WHERE singleton = 1`,
      )
      .get() as
      | {
          status: "OPEN" | "LOCKED";
          entries_blocked: number;
          reason: string | null;
          locked_at_utc: number | null;
          alert_id: string | null;
          raw_evidence_json: string | null;
        }
      | undefined;
    if (row === undefined) {
      return unavailableLatch("gateway latch row is missing");
    }

    return Object.freeze({
      status: row.status,
      entriesBlocked: row.entries_blocked === 1,
      reason: row.reason,
      lockedAtUtc: row.locked_at_utc,
      alertId: row.alert_id,
      rawEvidenceJson: row.raw_evidence_json,
      integrity: integrityFor(store, options.verification),
    });
  } catch (error) {
    return unavailableLatch(error instanceof Error ? error.message : String(error));
  }
}

/**
 * B02 Steps 1–4 atomic emergency freeze:
 *  1. Block all new entries (`entries_blocked = 1`).
 *  2. Atomically lock the execution gateway (`status = 'LOCKED'`).
 *  3. Capture & persist raw forensic evidence + append hash-chained journal row.
 *  4. Emit urgent operator alert descriptor.
 */
export function triggerEmergencyLatch(
  store: FenceStore,
  input: {
    readonly serviceId: string;
    readonly nowUtc: number;
    readonly reasonCode: string;
    readonly detail: string;
    readonly rawEvidence: unknown;
    readonly onAlert?: (alert: EmergencyAlert) => void;
  },
  quarantineService?: JournalQuarantineService,
): GatewayLatchState {
  assertServiceId(input.serviceId);

  // Secondary durable-write path: never append to a compromised journal. If the
  // journal is already quarantined this throws without writing; if corruption is
  // newly detected it activates quarantine first and then throws.
  const service = quarantineService ?? createJournalQuarantineService(store);
  service.assertSameStore(store);
  const journalCheck = service.check();
  if (!journalCheck.ok) {
    throw journalCheck.cause instanceof Error
      ? journalCheck.cause
      : fault("JOURNAL_CORRUPT", "journal integrity verification failed; emergency latch aborted");
  }

  ensureGatewaySchema(store);
  const evidenceJson = canonicalize({
    reasonCode: input.reasonCode,
    detail: input.detail,
    evidence: input.rawEvidence,
  });
  const evidenceDigest = canonicalDigest(evidenceJson);
  const alertId = `ALERT-${input.nowUtc}-${evidenceDigest.slice(0, 12)}`;

  const state = store.immediate(() => {
    store.db
      .prepare(
        `UPDATE gateway_latch
            SET status = 'LOCKED',
                entries_blocked = 1,
                reason = ?,
                locked_at_utc = ?,
                alert_id = ?,
                raw_evidence_json = ?
          WHERE singleton = 1`,
      )
      .run(`${input.reasonCode}: ${input.detail}`, input.nowUtc, alertId, evidenceJson);

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "OPERATION_INDETERMINATE",
      subject: input.serviceId,
      detail: {
        gatewayLatch: "LOCKED",
        entriesBlocked: true,
        reasonCode: input.reasonCode,
        alertId,
        evidenceDigest,
      },
    });

    return readGatewayLatch(store);
  });

  if (input.onAlert) {
    input.onAlert(
      Object.freeze({
        alertId,
        atUtc: input.nowUtc,
        reasonCode: input.reasonCode,
        detail: input.detail,
        latchStatus: "LOCKED",
      }),
    );
  }
  return state;
}

/**
 * B02 Step 5 enforcement: Closing an existing position requires explicit
 * operator authorization (non-empty authorization ID + verified Ed25519
 * human-operator signature). Automated emergency closure is strictly prohibited.
 */
export async function closePositionWithHumanAuth(
  transport: BrokerTransport,
  input: {
    readonly ticket: string;
    readonly operatorAuthId: string;
    readonly issuedAtUtc: number;
    readonly expiresAtUtc: number;
    readonly nowUtc: number;
    readonly operatorSignatureBase64Url: string;
    readonly operatorPublicKey: KeyObject;
  },
): Promise<{ readonly closed: boolean; readonly retcode: number }> {
  if (!input.operatorAuthId || input.operatorAuthId.trim().length === 0) {
    throw fault("HANDLER_CLASS_PROHIBITED", "AUTO_CLOSURE_PROHIBITED: explicit human authorization ID required");
  }
  if (input.nowUtc < input.issuedAtUtc || input.nowUtc > input.expiresAtUtc) {
    throw fault("EXPIRED", "human closure authorization expired or not yet valid");
  }
  if (input.operatorPublicKey.type !== "public" || input.operatorPublicKey.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", "operatorPublicKey must be ed25519 public key");
  }
  const msg = canonicalize({
    action: "HUMAN_AUTHORIZED_CLOSE",
    ticket: input.ticket,
    operatorAuthId: input.operatorAuthId,
    issuedAtUtc: input.issuedAtUtc,
    expiresAtUtc: input.expiresAtUtc,
  });
  let sigOk = false;
  try {
    const sigBuf = Buffer.from(input.operatorSignatureBase64Url, "base64url");
    sigOk = sigBuf.byteLength === 64 && verify(null, Buffer.from(msg, "utf8"), input.operatorPublicKey, sigBuf);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    throw fault("BAD_SIGNATURE", "AUTO_CLOSURE_PROHIBITED: invalid human operator signature");
  }
  return transport.closePosition(input.ticket, input.operatorAuthId);
}

/**
 * B02 + B09 Fail-Closed Order Gateway Pipeline (ZERO auto-retries, ZERO auto-closures).
 */
export async function submitProtectedOrder(
  store: FenceStore,
  transport: BrokerTransport,
  input: ProtectedOrderSubmissionInput,
  onAlert?: (alert: EmergencyAlert) => void,
  quarantineService?: JournalQuarantineService,
  trust: GatewayExecutionTrust = RISK_POLICY_TRUST,
): Promise<ProtectedOrderOutcome> {
  assertServiceId(input.serviceId);

  // D4 production-path detection: verify the journal before any durable write,
  // including gateway schema initialisation. A corrupted journal is quarantined
  // and rejected here, even if no quarantine row existed before this call.
  const service = quarantineService ?? createJournalQuarantineService(store);
  try {
    service.assertSameStore(store);
  } catch (error) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT" as const,
      reasonCode: "QUARANTINE_SERVICE_STORE_MISMATCH",
      detail: error instanceof Error ? error.message : String(error),
      latch: unavailableLatch("quarantine service is bound to a different fence store"),
    });
  }
  const journalCheck = service.check();
  if (!journalCheck.ok) {
    return quarantineRejection(journalCheck.state, journalCheck.cause);
  }

  ensureGatewaySchema(store);

  const initialLatch = readGatewayLatch(store, { verification: journalCheck.verification });
  if (initialLatch.status === "LOCKED" || initialLatch.entriesBlocked) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "GATEWAY_LATCH_LOCKED",
      detail: initialLatch.reason ?? "execution gateway is atomically locked",
      latch: initialLatch,
    });
  }
  if (!input.isDemoAccount) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "LIVE_TRADING_PROHIBITED",
      detail: trust.productionExecutionGateway === true
        ? "only verified DEMO accounts are permitted"
        : "only verified DEMO accounts are permitted; the production execution gateway is not enabled",
      latch: initialLatch,
    });
  }
  // Execution kill switch. This runs before any broker transport call and
  // cannot be influenced by the submission payload. The production default is
  // the frozen `RISK_POLICY_TRUST`, whose `executionPermitted` is false.
  if (trust.executionPermitted !== true) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "EXECUTION_NOT_PERMITTED",
      detail: "execution is not permitted by the trusted risk policy",
      latch: initialLatch,
    });
  }
  if (!Number.isSafeInteger(input.openPositionsCount) || input.openPositionsCount !== 0) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: "POSITION_LIMIT_OR_UNKNOWN",
      detail: "maximum 1 global position rule blocks entry when openPositionsCount != 0",
      latch: initialLatch,
    });
  }

  // Stage 1: Deterministic E-9 & mandatory SL gate
  const e9 = evaluateE9OrderEconomics(input.economics);
  if (!e9.ok) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: e9.reasonCode,
      detail: e9.detail,
      latch: initialLatch,
    });
  }

  // F-07: the protected-order path cannot call `admitOperation` directly.
  // `order_send_protected` is deliberately not a protocol Operation (the
  // registry has no order/broker operation), and the SIDE_EFFECTING class is
  // deliberately not generically dispatchable. The guarded gateway is the one
  // authorised side-effecting path, so it keeps its deterministic dispatch id
  // and single-attempt semantics while reusing the authoritative envelope
  // validation and asserting the class policy that makes retry impossible.
  // Any existing row is rejected below, so the retry-window policy can never
  // grant a second protected dispatch.
  assertProtectedOrderAdmissionClass();
  const payloadDigest = canonicalDigest(input.economics);
  assertAdmissionEnvelope({
    serviceId: input.serviceId,
    idempotencyKey: input.idempotencyKey,
    payloadDigest,
    nowUtc: input.nowUtc,
  });

  // Atomic idempotency reservation: strictly single attempt (no retry on PENDING or INDETERMINATE)
  const existing = readIdempotencyRecord(store, input.serviceId, input.idempotencyKey);
  if (existing !== null) {
    return Object.freeze({
      outcome: "REJECTED_PRE_SUBMIT",
      reasonCode: existing.state === "INDETERMINATE" ? "IDEMPOTENCY_INDETERMINATE" : "DUPLICATE_DISPATCH_PROHIBITED",
      detail: `side-effecting order key already recorded in state ${existing.state}; retry prohibited`,
      latch: initialLatch,
    });
  }

  const dispatchId = `ord-${canonicalDigest({ s: input.serviceId, k: input.idempotencyKey, t: input.nowUtc }).slice(0, 24)}`;
  store.immediate(() => {
    try {
      store.db
        .prepare(
          `INSERT INTO idempotency (
             service_id, idempotency_key, operation, payload_digest, state, dispatch_id,
             attempt, result_json, result_digest, created_at_utc, updated_at_utc
           ) VALUES (?, ?, 'order_send_protected', ?, 'PENDING', ?, 1, NULL, NULL, ?, ?)`,
        )
        .run(input.serviceId, input.idempotencyKey, payloadDigest, dispatchId, input.nowUtc, input.nowUtc);
    } catch (error) {
      // Match `admitOperation`: a losing racing writer is an explicit conflict,
      // not an unclassified SQLite error. The transaction rolls back either way.
      if (isSqliteConstraintViolation(error)) {
        throw fault(
          "IDEMPOTENCY_CONFLICT",
          "concurrent admission for the same protected order key",
        );
      }
      throw error;
    }

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "OPERATION_ADMITTED",
      subject: input.serviceId,
      detail: {
        idempotencyKey: input.idempotencyKey,
        dispatchId,
        symbol: e9.symbol,
        direction: e9.direction,
        sl: formatMicroDecimal(e9.stopLossMicro),
        netRiskUsd: e9.netRiskFormatted,
        netRewardUsd: e9.netRewardFormatted,
      },
    });
  });

  const orderReq: BrokerOrderRequest = Object.freeze({
    symbol: e9.symbol,
    direction: e9.direction,
    volumeLotsDecimal: input.economics.volumeLotsDecimal,
    priceDecimal: formatMicroDecimal(e9.entryMicro),
    slDecimal: formatMicroDecimal(e9.stopLossMicro),
    tpDecimal: formatMicroDecimal(e9.takeProfitMicro),
    dispatchId,
    idempotencyKey: input.idempotencyKey,
  });

  // Stage 2: OrderCheck() pre-validation (confirms sl > 0 before OrderSend)
  let checkRes: BrokerOrderCheckResult | null = null;
  try {
    checkRes = await transport.orderCheck(orderReq);
  } catch (err) {
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: "ORDER_CHECK_EXCEPTION",
      detail: err instanceof Error ? err.message : String(err),
      rawEvidence: { stage: "ORDER_CHECK", orderReq },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "ORDER_CHECK_EXCEPTION",
      detail: latch.reason ?? "orderCheck threw exception",
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  const checkSlMicro = checkRes ? parseMicroDecimal(checkRes.slConfirmedDecimal) : null;
  if (!checkRes || checkRes.retcode !== 0 || checkSlMicro === null || checkSlMicro <= 0n || checkSlMicro !== e9.stopLossMicro) {
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: "ORDER_CHECK_SL_REJECTED",
      detail: "OrderCheck failed or confirmed SL != mandatory positive stop-loss",
      rawEvidence: { stage: "ORDER_CHECK", checkRes, expectedSl: orderReq.slDecimal },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "ORDER_CHECK_SL_REJECTED",
      detail: "OrderCheck rejected stop-loss pre-validation",
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  // Stage 3: Single OrderSend() attempt — ambiguous outcome (10012 / 10031 / null / error) MUST NOT RETRY
  let sendRes: BrokerOrderSendResult | null = null;
  try {
    sendRes = await transport.orderSend(orderReq);
  } catch (err) {
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: "ORDER_SEND_TRANSPORT_AMBIGUOUS",
      detail: err instanceof Error ? err.message : String(err),
      rawEvidence: { stage: "ORDER_SEND", error: String(err), orderReq },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "ORDER_SEND_TRANSPORT_AMBIGUOUS",
      detail: "Ambiguous transport failure during OrderSend; 0 retries permitted",
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  if (
    !sendRes ||
    AMBIGUOUS_RETCODES.includes(sendRes.retcode as (typeof AMBIGUOUS_RETCODES)[number]) ||
    (sendRes.retcode !== 10009 && sendRes.retcode !== 0) ||
    typeof sendRes.ticket !== "string" ||
    sendRes.ticket.trim().length === 0
  ) {
    const code = sendRes && AMBIGUOUS_RETCODES.includes(sendRes.retcode as (typeof AMBIGUOUS_RETCODES)[number])
      ? `RETCODE_${sendRes.retcode}_AMBIGUOUS`
      : "ORDER_SEND_AMBIGUOUS_OR_FAILED";
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: code,
      detail: `Ambiguous/unconfirmed OrderSend retcode=${String(sendRes?.retcode)}; 0 retries`,
      rawEvidence: { stage: "ORDER_SEND", sendRes, orderReq },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: code,
      detail: latch.reason ?? code,
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  // Stages 4 & 5: Post-fill verification within 500 ms (PositionGetDouble(POSITION_SL) > 0)
  let pos: BrokerPositionSnapshot | null = null;
  try {
    pos = await transport.getPosition(sendRes.ticket);
  } catch (err) {
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: "POST_FILL_SL_QUERY_FAILED",
      detail: err instanceof Error ? err.message : String(err),
      rawEvidence: { stage: "POST_FILL_SL", ticket: sendRes.ticket },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "POST_FILL_SL_QUERY_FAILED",
      detail: "Post-fill SL verification failed; gateway locked, no auto-close",
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  const appliedSlMicro = pos && pos.slDecimal !== null ? parseMicroDecimal(pos.slDecimal) : null;
  if (
    !pos ||
    pos.observedAfterMs > POST_FILL_SL_VERIFY_DEADLINE_MS ||
    appliedSlMicro === null ||
    appliedSlMicro <= 0n ||
    appliedSlMicro !== e9.stopLossMicro
  ) {
    markIndeterminate(store, { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey, dispatchId, nowUtc: input.nowUtc });
    const latch = triggerEmergencyLatch(store, {
      serviceId: input.serviceId,
      nowUtc: input.nowUtc,
      reasonCode: "POST_FILL_SL_MISSING_OR_LATE",
      detail: `Post-fill POSITION_SL missing/zero/mismatched or exceeded ${POST_FILL_SL_VERIFY_DEADLINE_MS}ms`,
      rawEvidence: { stage: "POST_FILL_SL", ticket: sendRes.ticket, pos, expectedSl: orderReq.slDecimal },
      onAlert,
    }, service);
    return Object.freeze({
      outcome: "LOCKED_AMBIGUOUS_OR_SL_FAULT",
      reasonCode: "POST_FILL_SL_MISSING_OR_LATE",
      detail: "Post-fill SL check failed; gateway locked, manual close requires human authorization",
      dispatchId,
      alertId: latch.alertId!,
      retryAttempts: 0,
      autoCloseAttempted: false,
      latch,
    });
  }

  completeOperation(store, {
    serviceId: input.serviceId,
    idempotencyKey: input.idempotencyKey,
    dispatchId,
    resultJson: canonicalize({
      ticket: sendRes.ticket,
      sl: pos.slDecimal,
      netRiskUsd: e9.netRiskFormatted,
      netRewardUsd: e9.netRewardFormatted,
    }),
    nowUtc: input.nowUtc,
  });

  return Object.freeze({
    outcome: "FILLED_SL_VERIFIED",
    ticket: sendRes.ticket,
    dispatchId,
    slDecimal: pos.slDecimal!,
    netRiskUsd: e9.netRiskFormatted,
    netRewardUsd: e9.netRewardFormatted,
    latch: readGatewayLatch(store),
  });
}
