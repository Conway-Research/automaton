/**
 * Lease issuance.
 *
 * A lease binds one service, for one coordinator instance and epoch, for a
 * bounded interval. Granting a new lease to a service revokes that service's
 * previous live leases and increments *that service's* generation. Generations
 * are per service by design: an unrelated service granting a lease must never
 * renumber another's, or a stale holder could appear current.
 *
 * The generation is scope, not a hint. A worker presenting a superseded
 * generation is rejected even if its `leaseId` was once genuine.
 */

import { randomBytes } from "node:crypto";
import { fault } from "../errors.js";
import { assertCoordinatorInstanceId, assertServiceId } from "../identity.js";
import { appendJournalEntry } from "../journal/chain.js";
import { assertEpochCurrent, assertInstanceCurrent, readCoordinatorTerm } from "./epoch.js";
import { isSqliteConstraintViolation, type FenceStore } from "./store.js";

export interface Lease {
  readonly leaseId: string;
  readonly serviceId: string;
  readonly generation: number;
  readonly coordinatorInstanceId: string;
  readonly coordinatorEpoch: number;
  readonly grantedAtUtc: number;
  readonly expiresAtUtc: number;
  readonly revokedAtUtc: number | null;
}

export interface GrantLeaseInput {
  readonly serviceId: string;
  readonly coordinatorInstanceId: string;
  readonly coordinatorEpoch: number;
  readonly nowUtc: number;
  readonly ttlMs: number;
  /** Approved maximum. Passed in; this module imports no configuration. */
  readonly maxLeaseMs: number;
}

interface LeaseRow {
  lease_id: string;
  service_id: string;
  generation: number;
  coordinator_instance_id: string;
  coordinator_epoch: number;
  granted_at_utc: number;
  expires_at_utc: number;
  revoked_at_utc: number | null;
}

function toLease(row: LeaseRow): Lease {
  return Object.freeze({
    leaseId: row.lease_id,
    serviceId: row.service_id,
    generation: row.generation,
    coordinatorInstanceId: row.coordinator_instance_id,
    coordinatorEpoch: row.coordinator_epoch,
    grantedAtUtc: row.granted_at_utc,
    expiresAtUtc: row.expires_at_utc,
    revokedAtUtc: row.revoked_at_utc,
  });
}

export function readLease(store: FenceStore, leaseId: string): Lease | null {
  const row = store.db.prepare("SELECT * FROM lease WHERE lease_id = ?").get(leaseId) as
    | LeaseRow
    | undefined;
  return row === undefined ? null : toLease(row);
}

export function grantLease(store: FenceStore, input: GrantLeaseInput): Lease {
  assertServiceId(input.serviceId);
  assertCoordinatorInstanceId(input.coordinatorInstanceId);

  if (!Number.isSafeInteger(input.nowUtc) || input.nowUtc < 0) {
    throw fault("LEASE_EXPIRED", "grant timestamp is invalid");
  }
  if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0) {
    throw fault("TOLERANCE_UNSET", "lease ttl requires explicit operator approval");
  }
  if (!Number.isSafeInteger(input.maxLeaseMs) || input.maxLeaseMs <= 0) {
    throw fault("TOLERANCE_UNSET", "maxLeaseMs requires explicit operator approval");
  }
  if (input.ttlMs > input.maxLeaseMs) {
    throw fault(
      "LIFETIME_EXCEEDED",
      `lease ttl ${input.ttlMs}ms exceeds the approved maximum ${input.maxLeaseMs}ms`,
    );
  }

  return store.immediate(() => {
    const term = readCoordinatorTerm(store);
    assertInstanceCurrent(term, input.coordinatorInstanceId);
    assertEpochCurrent(term, input.coordinatorEpoch);

    store.db
      .prepare("UPDATE lease SET revoked_at_utc = ? WHERE service_id = ? AND revoked_at_utc IS NULL")
      .run(input.nowUtc, input.serviceId);

    const previous = store.db
      .prepare("SELECT MAX(generation) AS max_generation FROM lease WHERE service_id = ?")
      .get(input.serviceId) as { max_generation: number | null };

    const generation = (previous.max_generation ?? 0) + 1;
    const leaseId = `lease-${randomBytes(16).toString("hex")}`;
    const expiresAtUtc = input.nowUtc + input.ttlMs;

    try {
      store.db
        .prepare(
          `INSERT INTO lease (
             lease_id, service_id, generation, coordinator_instance_id,
             coordinator_epoch, granted_at_utc, expires_at_utc, revoked_at_utc
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          leaseId,
          input.serviceId,
          generation,
          input.coordinatorInstanceId,
          input.coordinatorEpoch,
          input.nowUtc,
          expiresAtUtc,
        );
    } catch (error) {
      if (isSqliteConstraintViolation(error)) {
        throw fault("STALE_LEASE", "lease generation was allocated concurrently");
      }
      throw error;
    }

    appendJournalEntry(store, {
      atUtc: input.nowUtc,
      type: "LEASE_GRANTED",
      subject: input.serviceId,
      detail: {
        leaseId,
        generation,
        coordinatorInstanceId: input.coordinatorInstanceId,
        coordinatorEpoch: input.coordinatorEpoch,
        expiresAtUtc,
      },
    });

    const lease = readLease(store, leaseId);
    if (lease === null) {
      throw fault("UNKNOWN_LEASE", "lease vanished inside its own transaction");
    }
    return lease;
  });
}

/** Explicit revocation. Only the service's own live leases are affected. */
export function revokeServiceLeases(
  store: FenceStore,
  serviceId: string,
  atUtc: number,
): number {
  if (!Number.isSafeInteger(atUtc) || atUtc < 0) {
    throw fault("LEASE_EXPIRED", "revocation timestamp is invalid");
  }

  return store.immediate(() => {
    const live = store.db
      .prepare("SELECT lease_id FROM lease WHERE service_id = ? AND revoked_at_utc IS NULL")
      .all(serviceId) as { lease_id: string }[];

    if (live.length === 0) return 0;

    store.db
      .prepare("UPDATE lease SET revoked_at_utc = ? WHERE service_id = ? AND revoked_at_utc IS NULL")
      .run(atUtc, serviceId);

    appendJournalEntry(store, {
      atUtc,
      type: "LEASE_REVOKED",
      subject: serviceId,
      detail: { leaseIds: live.map((row) => row.lease_id) },
    });

    return live.length;
  });
}

export interface LeaseExpectation {
  readonly serviceId: string;
  readonly coordinatorInstanceId: string;
  readonly coordinatorEpoch: number;
  readonly leaseGeneration: number;
}

/**
 * Pure fence check. Order matters: identity of the lease is established before
 * its generation is compared, and an expired lease outranks a generation
 * mismatch only insofar as both reject.
 */
export function assertLeaseSatisfies(
  lease: Lease | null,
  expectation: LeaseExpectation,
  nowUtc: number,
): Lease {
  if (lease === null) {
    throw fault("UNKNOWN_LEASE", "lease is not known to this coordinator");
  }
  if (lease.serviceId !== expectation.serviceId) {
    throw fault("LEASE_SERVICE_MISMATCH", "lease belongs to a different service");
  }
  if (lease.revokedAtUtc !== null) {
    throw fault("LEASE_REVOKED", "lease has been revoked");
  }
  if (lease.coordinatorInstanceId !== expectation.coordinatorInstanceId) {
    throw fault("WRONG_INSTANCE", "lease was granted by a different coordinator instance");
  }
  if (lease.coordinatorEpoch !== expectation.coordinatorEpoch) {
    throw fault(
      lease.coordinatorEpoch > expectation.coordinatorEpoch ? "STALE_EPOCH" : "FUTURE_EPOCH",
      "lease epoch does not match the presented epoch",
    );
  }
  if (lease.expiresAtUtc <= nowUtc) {
    throw fault("LEASE_EXPIRED", "lease has expired");
  }
  if (expectation.leaseGeneration < lease.generation) {
    throw fault("STALE_LEASE", "presented generation is behind the lease generation");
  }
  if (expectation.leaseGeneration > lease.generation) {
    throw fault("FUTURE_LEASE", "presented generation is ahead of the lease generation");
  }
  return lease;
}
