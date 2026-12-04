import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateE9OrderEconomics,
  formatMicroDecimal,
  parseMicroDecimal,
  type E9EvaluationInput,
} from "../risk-policy/e9-fixed-point.js";
import { sha256Hex } from "../exnessai-runtime/canonical.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import { appendJournalEntry } from "../exnessai-runtime/journal/chain.js";
import { readJournalChainId } from "../exnessai-runtime/journal/chain.js";
import {
  A7_DOMAIN_TAGS,
  TRUST_RECEIPT_SCHEMA,
  buildChainId,
  computeCompositeManifestDigest,
  domainSeparatedSha256,
  readQuarantineState,
  signTrustAnchorReceipt,
  verifyOrQuarantineJournal,
  verifyTrustAnchorReceipt,
  type PinnedWitnessKey,
} from "../exnessai-runtime/journal/a7-trust.js";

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

const GENESIS_CHAIN_ID = buildChainId("01JDX8YV9ABCDEF0123456789A", 1);

function genesisDetail() {
  return {
    chainId: GENESIS_CHAIN_ID,
    epoch: 1,
    previousEpoch: null,
    previousInstanceId: null,
  };
}

describe("E-9 deterministic fixed-point arithmetic (E-9.1 to E-9.7)", () => {
  const baseInput: E9EvaluationInput = {
    symbol: "EURUSD",
    direction: "BUY",
    volumeLotsDecimal: "0.01",
    volumeMinDecimal: "0.01",
    volumeStepDecimal: "0.01",
    entryPriceDecimal: "1.10000",
    stopLossDecimal: "1.09850",
    takeProfitDecimal: "1.10260",
    bidDecimal: "1.09990",
    askDecimal: "1.10000",
    tickSizeDecimal: "0.00001",
    tickValueUsdDecimal: "1.000000",
    contractSizeDecimal: "100000",
    roundTurnCommissionUsdDecimal: "0.070000",
    slippageAllowanceUsdDecimal: "0.030000",
    swapUsdDecimal: "0.000000",
    quoteTimestampMs: 1_000_000,
    nowMs: 1_001_000,
    fxConversion: { kind: "IDENTITY" },
  };

  it("enforces $2.000000 max risk, >=1.5000:1 bit-exact net R:R, and fixed decimal formatting", () => {
    const ok = evaluateE9OrderEconomics(baseInput);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.netRiskMicro).toBe(1_600_000n);
      // D9: entry is already Ask, so the spread is counted once, not twice.
      expect(ok.netRewardMicro).toBe(2_600_000n - 70_000n); // gross 2.60 - comm 0.07
      expect(ok.netRiskFormatted).toBe("1.600000");
      expect(ok.netRewardFormatted).toBe("2.530000");
      expect(formatMicroDecimal(2_000_000n)).toBe("2.000000");
    }
  });

  it("rejects 1.499999:1 ratio (no upward rounding) and > $2.000000 risk fail-closed", () => {
    expect(parseMicroDecimal("2.000001")).toBe(2_000_001n);
    const overRisk = evaluateE9OrderEconomics({
      ...baseInput,
      stopLossDecimal: "1.09800", // 200 ticks = $2.00 + 0.07 + 0.03 = $2.10 > $2.00
    });
    expect(overRisk).toMatchObject({ ok: false, reasonCode: "REJECT_RISK_EXCEEDS_MAX_PLANNED" });

    // Construct exact sub-1.5:1 net R:R case:
    // risk = 1.00 + 0 + 0 = 1.000000; grossReward = 1.499999 -> ratio < 1.5
    const subRatio = evaluateE9OrderEconomics({
      ...baseInput,
      bidDecimal: "1.10000",
      askDecimal: "1.10000",
      roundTurnCommissionUsdDecimal: "0.000000",
      slippageAllowanceUsdDecimal: "0.000000",
      stopLossDecimal: "1.09900", // 100 ticks -> $1.00 risk
      takeProfitDecimal: "1.10149", // 149 ticks -> $1.49 reward (< 1.50)
    });
    expect(subRatio).toMatchObject({ ok: false, reasonCode: "REJECT_REWARD_RISK_SUB_MINIMUM" });
  });

  it("rejects unapproved symbols, off-grid prices, stale >3000ms quotes, and missing stops", () => {
    expect(evaluateE9OrderEconomics({ ...baseInput, symbol: "USTEC" })).toMatchObject({
      ok: false, reasonCode: "SYMBOL_NOT_APPROVED",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, symbol: "NAS100" })).toMatchObject({
      ok: false, reasonCode: "SYMBOL_NOT_APPROVED",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, stopLossDecimal: "1.09855", tickSizeDecimal: "0.00010", contractSizeDecimal: "10000" })).toMatchObject({
      ok: false, reasonCode: "REJECT_PRICE_OFF_TICK_GRID",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, nowMs: 1_003_001 })).toMatchObject({
      ok: false, reasonCode: "REJECT_CURRENCY_CONVERSION_STALE",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, stopLossDecimal: "0" })).toMatchObject({
      ok: false, reasonCode: "REJECT_STOP_MISSING_OR_INVALID",
    });
  });

  it("D8: missing conversion fails closed; identity must be explicit", () => {
    const missing = { ...baseInput, fxConversion: undefined as unknown as E9EvaluationInput["fxConversion"] };
    expect(evaluateE9OrderEconomics(missing)).toMatchObject({
      ok: false, reasonCode: "REJECT_CURRENCY_CONVERSION_UNAVAILABLE",
    });
    expect(
      evaluateE9OrderEconomics({
        ...baseInput,
        fxConversion: { kind: "RATE", rateDecimal: "0.000000", timestampMs: 1_000_000 },
      }),
    ).toMatchObject({ ok: false, reasonCode: "REJECT_CURRENCY_CONVERSION_UNAVAILABLE" });
    expect(evaluateE9OrderEconomics({ ...baseInput, fxConversion: { kind: "IDENTITY" } }).ok).toBe(true);
  });

  it("D11: non-identity conversion requires a fresh timestamp", () => {
    expect(
      evaluateE9OrderEconomics({
        ...baseInput,
        fxConversion: { kind: "RATE", rateDecimal: "1.000000", timestampMs: 1_000_000 },
      }).ok,
    ).toBe(true);
    expect(
      evaluateE9OrderEconomics({
        ...baseInput,
        fxConversion: { kind: "RATE", rateDecimal: "1.000000", timestampMs: 997_999 },
      }),
    ).toMatchObject({ ok: false, reasonCode: "REJECT_CURRENCY_CONVERSION_STALE" });
    expect(
      evaluateE9OrderEconomics({
        ...baseInput,
        fxConversion: { kind: "RATE", rateDecimal: "1.000000", timestampMs: 1_001_001 },
      }),
    ).toMatchObject({ ok: false, reasonCode: "REJECT_CURRENCY_CONVERSION_STALE" });
  });

  it("D10: enforces volume minimum and volume-step alignment in integer micro-lots", () => {
    expect(evaluateE9OrderEconomics({ ...baseInput, volumeLotsDecimal: "0.005" })).toMatchObject({
      ok: false, reasonCode: "REJECT_VOLUME_INVALID",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, volumeLotsDecimal: "0.015" })).toMatchObject({
      ok: false, reasonCode: "REJECT_VOLUME_INVALID",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, volumeMinDecimal: "0" })).toMatchObject({
      ok: false, reasonCode: "REJECT_VOLUME_INVALID",
    });
    expect(
      evaluateE9OrderEconomics({
        ...baseInput,
        volumeLotsDecimal: "0.02",
        stopLossDecimal: "1.09950",
      }).ok,
    ).toBe(true);
  });

  it("D9: requires contract size, swap, and a consistent tick value", () => {
    expect(evaluateE9OrderEconomics({ ...baseInput, contractSizeDecimal: "0" })).toMatchObject({
      ok: false, reasonCode: "REJECT_CONTRACT_INVALID",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, contractSizeDecimal: "1000" })).toMatchObject({
      ok: false, reasonCode: "REJECT_ECONOMICS_INVALID",
    });
    expect(evaluateE9OrderEconomics({ ...baseInput, swapUsdDecimal: "-0.010000" })).toMatchObject({
      ok: false, reasonCode: "REJECT_SWAP_INVALID",
    });
    const swapCost = evaluateE9OrderEconomics({ ...baseInput, swapUsdDecimal: "0.050000" });
    expect(swapCost.ok && swapCost.netRiskMicro).toBe(1_650_000n);
  });
});

describe("A-7 domain separation, trust-anchor verification & quarantine (A-7.2 to A-7.9)", () => {
  function openStore(prefix: string): { store: FenceStore; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    const store = openFenceStore(join(dir, "fence.db"));
    stores.push(store);
    return { store, dir };
  }

  it("computes composite manifest digest, verifies signed Tier 2 receipt, and detects tail truncation", () => {
    const { store } = openStore("exnessai-a7-");

    const e1 = appendJournalEntry(store, {
      atUtc: 1_000,
      type: "COORDINATOR_TERM_STARTED",
      subject: "coord-1",
      detail: genesisDetail(),
    });
    const e2 = appendJournalEntry(store, {
      atUtc: 1_001,
      type: "OPERATION_ADMITTED",
      subject: "svc-1",
      detail: { key: "k1" },
    });

    const ds = domainSeparatedSha256(A7_DOMAIN_TAGS.JOURNAL_ENTRY, '{"a":1}');
    expect(ds).not.toBe(sha256Hex('{"a":1}'));

    const stateHash = sha256Hex("state-v1");
    const manifestDigest = computeCompositeManifestDigest({
      headHash: e2.hash,
      headSeq: e2.seq,
      stateHash,
    });

    const kp = generateKeyPairSync("ed25519");
    const receipt = signTrustAnchorReceipt(
      {
        $schema: TRUST_RECEIPT_SCHEMA,
        anchorVersion: 2,
        chainId: GENESIS_CHAIN_ID,
        manifestDigest,
        stateManifestDigest: stateHash,
        sequenceHighWaterMark: e2.seq,
        timestampUtc: 1_500,
        witnessId: "witness-primary",
        witnessIdentity: "exnessai-witness-primary",
        keyId: "key-v1",
      },
      kp.privateKey,
    );
    const pinned = new Map<string, PinnedWitnessKey>([
      ["key-v1", {
        keyId: "key-v1",
        witnessId: "witness-primary",
        witnessIdentity: "exnessai-witness-primary",
        purpose: "WITNESS_TRUST_ANCHOR",
        publicKey: kp.publicKey,
        validFromUtc: 1_000,
        validUntilUtc: 2_000,
      }],
    ]);
    const expectation = {
      chainId: GENESIS_CHAIN_ID,
      manifestDigest,
      stateManifestDigest: stateHash,
    };

    const verified = verifyTrustAnchorReceipt(store, receipt, pinned, expectation);
    expect(verified.headSeq).toBe(2);
    expect(readJournalChainId(store)).toBe(GENESIS_CHAIN_ID);

    // D5: a tampered manifest digest breaks the signature.
    expect(() =>
      verifyTrustAnchorReceipt(store, { ...receipt, manifestDigest: sha256Hex("other") }, pinned, expectation),
    ).toThrowError(/BAD_SIGNATURE/);

    // D5: a receipt for another chain cannot verify here.
    expect(() =>
      verifyTrustAnchorReceipt(
        store,
        receipt,
        pinned,
        { ...expectation, chainId: buildChainId("01JDX8YV9ABCDEF0123456789A", 2) },
      ),
    ).toThrowError(/HEAD_MISMATCH/);

    // D6: purpose substitution is rejected.
    const commandKey = new Map<string, PinnedWitnessKey>([
      ["key-v1", { ...pinned.get("key-v1")!, purpose: "COORDINATOR_COMMAND" }],
    ]);
    expect(() => verifyTrustAnchorReceipt(store, receipt, commandKey, expectation)).toThrowError(
      /IDENTITY_INVALID/,
    );

    // D5: a validly signed receipt whose manifest does not bind the anchored
    // journal head is rejected.
    const { witnessSignature: _signature, ...receiptBody } = receipt;
    const misanchored = signTrustAnchorReceipt(
      { ...receiptBody, sequenceHighWaterMark: 1 },
      kp.privateKey,
    );
    expect(() =>
      verifyTrustAnchorReceipt(store, misanchored, pinned, expectation),
    ).toThrowError(/HEAD_MISMATCH/);

    // Simulate attacker truncating tail entry #2 and resetting head back to #1
    store.db.prepare("DELETE FROM journal_entry WHERE seq = 2").run();
    store.db.prepare("UPDATE journal_head SET seq = 1, head_hash = ? WHERE singleton = 1").run(e1.hash);
    expect(() => verifyTrustAnchorReceipt(store, receipt, pinned, expectation)).toThrow(/tail truncation/);
  });

  it("quarantines corrupted journal, records evidence, and locks SQLite read-only", () => {
    const { store, dir } = openStore("exnessai-a7q-");
    appendJournalEntry(store, {
      atUtc: 1_000,
      type: "COORDINATOR_TERM_STARTED",
      subject: "c1",
      detail: genesisDetail(),
    });
    store.db.prepare("UPDATE journal_entry SET detail = '{\"tampered\":true}' WHERE seq = 1").run();

    const snap = join(dir, "journal.corrupt");
    expect(() => verifyOrQuarantineJournal(store, snap)).toThrow(/JOURNAL_CORRUPT/);
    expect(existsSync(snap)).toBe(true);
    expect(readFileSync(snap, "utf8")).toContain("JOURNAL_CORRUPT");

    const quarantined = readQuarantineState(store);
    expect(quarantined.status).toBe("QUARANTINED");
    expect(quarantined.alertCode).toBe("ALERT_JOURNAL_QUARANTINED");
    const evidence = store.db
      .prepare("SELECT seq, entry_hash FROM quarantine_evidence ORDER BY seq")
      .all() as { seq: number; entry_hash: string }[];
    expect(evidence.length).toBe(1);
    expect(evidence[0]?.seq).toBe(1);

    // Store is now read-only (PRAGMA query_only = ON)
    expect(() => store.db.prepare("DELETE FROM journal_entry").run()).toThrow(/readonly/);
  });
});
