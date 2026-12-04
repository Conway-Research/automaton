/**
 * The single admission gate for an inbound command.
 *
 * Order is deliberate and fail-closed:
 *
 *   1. handler class is looked up and the class must be permitted;
 *   2. the signature is verified against the pinned key;
 *   3. envelope timing is checked per envelope;
 *   4. durable epoch, instance and lease are matched;
 *   5. the command sequence is consumed atomically with the journal entry.
 *
 * Steps 4 and 5 run in one write transaction: a command either advances the
 * durable state and appears in the journal, or changes nothing. Steps 1–3 are
 * pure and run first, so unauthenticated input never causes a write.
 *
 * `nowUtc` must be the coordinator's trusted clock observation, not a raw
 * `Date.now()` read inside this module. Supplying wall-clock time directly
 * would let a clock step widen the acceptance window.
 */

import type { KeyObject } from "node:crypto";
import { fault } from "../errors.js";
import { validateEnvelopeTiming, verifyEnvelope } from "../envelope.js";
import {
  HANDLER_CLASS_POLICY,
  isOperation,
  validateTolerances,
  type CommandEnvelope,
  type HandlerClass,
  type RuntimeTolerances,
} from "../protocol.js";
import {
  assertEpochCurrent,
  assertInstanceCurrent,
  readCoordinatorTerm,
  type CoordinatorTerm,
} from "./epoch.js";
import { assertLeaseSatisfies, readLease, type Lease } from "./lease.js";
import { recordCommandSequence, type ReplayRecord } from "./replay.js";
import type { FenceStore } from "./store.js";

/**
 * Operation → handler class. This is a closed table, not a hint supplied by the
 * worker: a worker cannot promote its own handler to "pure" to earn a retry.
 */
const OPERATION_HANDLER_CLASS: Readonly<Record<string, HandlerClass>> = Object.freeze({
  health: "READ_ONLY_REPEATABLE",
  "echo-digest": "DETERMINISTIC_PURE",
});

export function handlerClassForOperation(operation: string): HandlerClass {
  if (!isOperation(operation)) {
    throw fault("OPERATION_NOT_PERMITTED", `operation ${operation} is not part of the protocol`);
  }
  const handlerClass = OPERATION_HANDLER_CLASS[operation];
  if (handlerClass === undefined) {
    throw fault("OPERATION_NOT_PERMITTED", `operation ${operation} has no handler class`);
  }
  return handlerClass;
}

export function assertHandlerPermitted(handlerClass: HandlerClass): void {
  const policy = HANDLER_CLASS_POLICY[handlerClass];
  if (!policy.permitted) {
    throw fault("HANDLER_CLASS_PROHIBITED", `handler class ${handlerClass} may not be dispatched`);
  }
}

export interface GuardInput {
  readonly envelope: CommandEnvelope;
  readonly publicKey: KeyObject;
  readonly nowUtc: number;
  readonly tolerances: RuntimeTolerances;
}

export interface GuardedCommand {
  readonly term: CoordinatorTerm;
  readonly lease: Lease;
  readonly handlerClass: HandlerClass;
  readonly replay: ReplayRecord;
}

export function guardCommand(store: FenceStore, input: GuardInput): GuardedCommand {
  validateTolerances(input.tolerances);

  const handlerClass = handlerClassForOperation(input.envelope.operation);
  assertHandlerPermitted(handlerClass);

  verifyEnvelope(input.envelope, input.publicKey);

  if (!Number.isSafeInteger(input.nowUtc) || input.nowUtc < 0) {
    throw fault("EXPIRED", "nowUtc is not a valid trusted timestamp");
  }

  validateEnvelopeTiming(input.envelope, {
    nowUtc: input.nowUtc,
    clockSkewAllowanceMs: input.tolerances.clockSkewAllowanceMs,
    maxEnvelopeLifetimeMs: input.tolerances.maxEnvelopeLifetimeMs,
  });

  return store.immediate(() => {
    const term = readCoordinatorTerm(store);
    assertEpochCurrent(term, input.envelope.coordinatorEpoch);
    assertInstanceCurrent(term, input.envelope.coordinatorInstanceId);

    const lease = readLease(store, input.envelope.leaseId);
    const satisfied = assertLeaseSatisfies(
      lease,
      {
        serviceId: input.envelope.serviceId,
        coordinatorInstanceId: input.envelope.coordinatorInstanceId,
        coordinatorEpoch: input.envelope.coordinatorEpoch,
        leaseGeneration: input.envelope.leaseGeneration,
      },
      input.nowUtc,
    );

    const replay = recordCommandSequence(store, {
      leaseId: satisfied.leaseId,
      commandSeq: input.envelope.commandSeq,
      msgId: input.envelope.msgId,
      seenAtUtc: input.nowUtc,
    });

    return Object.freeze({ term, lease: satisfied, handlerClass, replay });
  });
}
