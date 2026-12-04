import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signEnvelope } from "../exnessai-runtime/envelope.js";
import { beginCoordinatorTerm } from "../exnessai-runtime/fence/epoch.js";
import { grantLease } from "../exnessai-runtime/fence/lease.js";
import { openFenceStore, type FenceStore } from "../exnessai-runtime/fence/store.js";
import {
  attemptRestrictedPipeConnection,
  HardenedNamedPipeBridgeServer,
  sendPipeEnvelope,
} from "../exnessai-runtime/ipc-pipe.js";
import {
  inspectCurrentHostToken,
  runInRestrictedJobObject,
  verifyJobKillOnCloseEnforcement,
  verifyUipiWindowMessageFilter,
} from "../agent/windows-sandbox.js";
import { authorizeAgentToolCall } from "../agent/permissions.js";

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

describe("B03/B04/B08 Named Pipe IPC + Windows DACL + Ed25519 fencing & B01/B07 Job Object", () => {
  const tolerances = {
    maxLeaseMs: 60_000,
    maxEnvelopeLifetimeMs: 30_000,
    clockSkewAllowanceMs: 5_000,
    maxForwardStepMs: 30_000,
    guardStartupDeadlineMs: 10_000,
  };

  it("enforces Windows Named Pipe DACL and rejects replayed/forged envelopes over live pipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exnessai-pipe-"));
    dirs.push(dir);
    const store = openFenceStore(join(dir, "fence.db"));
    stores.push(store);

    const kp = generateKeyPairSync("ed25519");
    const nowUtc = 10_000_000;
    const term = beginCoordinatorTerm(store, "coord-win-1", nowUtc);
    const lease = grantLease(store, {
      serviceId: "mt5-bridge-s1",
      coordinatorInstanceId: term.coordinatorInstanceId,
      coordinatorEpoch: term.epoch,
      nowUtc,
      ttlMs: 30_000,
      maxLeaseMs: tolerances.maxLeaseMs,
    });

    const dispatched: number[] = [];
    const pipeName = `ExnessAI-Test-${randomUUID().slice(0, 8)}`;
    const srv = new HardenedNamedPipeBridgeServer({
      pipeName,
      store,
      publicKey: kp.publicKey,
      tolerances,
      nowUtcProvider: () => nowUtc,
      onGuardedCommand: (_guarded, env) => {
        dispatched.push(env.commandSeq);
      },
    });

    const acl = await srv.start();
    try {
      expect(acl.daclVerified).toBe(true);
      expect(acl.ownerAccessGranted).toBe(true);
      expect(acl.unprivilegedAccessDenied).toBe(true);
      expect(acl.unprivilegedErrorCode).toBe(5);

      // Separate real connection attempt while impersonating a restricted Everyone token
      const connProbe = attemptRestrictedPipeConnection(pipeName);
      expect(connProbe.attempted).toBe(true);
      expect(connProbe.restrictedConnectDenied).toBe(true);
      expect(connProbe.restrictedConnectError).toBe(5);
      expect(acl.sddlApplied).toContain(`(A;;GRGW;;;${acl.ownerSid})`);
      expect(acl.sddlObserved).toMatch(/^D:P\(A;;/);
      expect(acl.sddlObserved).toContain(acl.ownerSid);
      expect(acl.sddlObserved).not.toMatch(/;;;(WD|AU|BU|S-1-1-0)\)/);

      const env1 = signEnvelope(
        {
          v: 1,
          purpose: "exnessai/command/v1",
          msgId: "msg-pipe-1",
          sessionId: "a".repeat(64),
          serviceId: "mt5-bridge-s1",
          coordinatorInstanceId: term.coordinatorInstanceId,
          coordinatorEpoch: term.epoch,
          leaseId: lease.leaseId,
          leaseGeneration: lease.generation,
          commandSeq: 1,
          operation: "health",
          issuedAtUtc: nowUtc,
          expiresAtUtc: nowUtc + 10_000,
          idempotencyKey: "pipe-idemp-1",
          payload: { check: "ok" },
        },
        kp.privateKey,
      );

      const res1 = await sendPipeEnvelope(pipeName, env1);
      expect(res1).toMatchObject({ ok: true, msgId: "msg-pipe-1", guarded: { commandSeq: 1 } });
      expect(dispatched).toEqual([1]);

      // Replay attempt over pipe fails closed
      const replayRes = await sendPipeEnvelope(pipeName, env1);
      expect(replayRes.ok).toBe(false);
      expect(replayRes.code).toBe("STALE_SEQUENCE");

      // Forged signature fails closed before state mutation
      const forged = { ...env1, commandSeq: 2, msgId: "msg-pipe-2", signature: "A".repeat(86) };
      const forgedRes = await sendPipeEnvelope(pipeName, forged);
      expect(forgedRes.ok).toBe(false);
      expect(forgedRes.code).toBe("BAD_SIGNATURE");
      expect(dispatched).toEqual([1]);

      // Negative: invalid pipe names & oversized payloads fail closed before socket I/O
      await expect(sendPipeEnvelope("../bad-pipe", env1)).rejects.toThrow(/invalid named pipe/);
      await expect(sendPipeEnvelope(pipeName, { pad: "X".repeat(70_000) })).rejects.toThrow(/ceiling/);

      // Negative: malformed envelope shape over live pipe fails closed
      const badShape = await sendPipeEnvelope(pipeName, { bogus: true });
      expect(badShape.ok).toBe(false);
      expect(badShape.code).toBe("ENVELOPE_SHAPE_INVALID");
    } finally {
      await srv.stop();
    }
  }, 25_000);

  it("B01/B07: spawns constrained child inside Windows Job Object + CreateRestrictedToken and proves kernel kill-on-close", () => {
    const snap = inspectCurrentHostToken();
    expect(snap.platform).toMatch(/Windows/i);
    expect(snap.userSid).toMatch(/^S-1-5-/);

    const run = runInRestrictedJobObject({
      commandLine: "cmd.exe /c exit 0",
      timeoutMs: 10_000,
    });
    expect(run.exitCode).toBe(0);
    expect(run.restrictedTokenCreated).toBe(true);
    expect(run.jobObjectConfigured).toBe(true);
    expect(run.killOnJobCloseEnabled).toBe(true);
    expect(run.postCloseProcessAlive).toBe(false);

    // Kernel enforcement check: live non-exiting child is killed immediately upon CloseHandle(hJob)
    const enf = verifyJobKillOnCloseEnforcement();
    expect(enf.aliveBeforeJobClose).toBe(true);
    expect(enf.aliveAfterJobClose).toBe(false);
    expect(enf.enforced).toBe(true);
    expect(enf.restrictedPrivilegeCount).toBeLessThanOrEqual(enf.parentPrivilegeCount);

    // Remediated failure-path check: suspended child is explicitly terminated if AssignProcessToJobObject fails
    expect(() =>
      runInRestrictedJobObject({
        commandLine: "cmd.exe /c exit 0",
        timeoutMs: 10_000,
        _simulatePostSpawnAssignFailure: true,
      }),
    ).toThrow(/suspendedChildTerminated=True/i);
  }, 35_000);

  it("B03/B07: enforces UIPI window message filter (ChangeWindowMessageFilterEx) and BaseHarness category gates", () => {
    const uipi = verifyUipiWindowMessageFilter();
    expect(uipi.uipiFilterApplied).toBe(true);
    expect(uipi.blockedMessages).toEqual([74, 563]);
    expect(uipi.integrityLevel).toMatch(/Mandatory Level/i);

    expect(
      authorizeAgentToolCall({ role: "researcher" }, { name: "market_data", category: "vm" }),
    ).toMatch(/category is not available/i);
    expect(
      authorizeAgentToolCall({ role: "automaton" }, { name: "custom_mod", category: "self_mod" }),
    ).toMatch(/explicitly authorized capability/i);
  }, 20_000);
});
