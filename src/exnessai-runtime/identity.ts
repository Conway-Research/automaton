/**
 * Service identity: public keys, fingerprints and pinned resolution.
 *
 * A service is identified by its Ed25519 public key. The fingerprint is the
 * SHA-256 of the SPKI DER encoding, so it is stable across re-exports and
 * independent of PEM formatting.
 *
 * This module never sees a private key. A service proves possession of its own
 * key by signing; its peer verifies against the *pinned public* key. No shared
 * secret exists, and no service is ever given access to another's private key.
 */

import { createHash, type KeyObject } from "node:crypto";
import { fault } from "./errors.js";
import { timingSafeEqualHex } from "./canonical.js";

/** `NT SERVICE` style identifiers and test identities share this conservative form. */
const SERVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export interface ServicePinnedIdentity {
  readonly serviceId: string;
  readonly publicKey: KeyObject;
  /** Expected fingerprint. Must equal `fingerprintPublicKey(publicKey)`. */
  readonly fingerprint: string;
  readonly active: boolean;
  readonly notBeforeUtc?: number;
  readonly notAfterUtc?: number;
}

export type PinnedRegistry = ReadonlyMap<string, ServicePinnedIdentity>;

export function isValidServiceId(serviceId: string): boolean {
  return typeof serviceId === "string" && SERVICE_ID_PATTERN.test(serviceId);
}

export function assertServiceId(serviceId: string): void {
  if (!isValidServiceId(serviceId)) {
    throw fault("IDENTITY_INVALID", `service id does not match the allowed form`);
  }
}

/**
 * Coordinator instance identifiers use the same conservative form as service
 * identifiers. There is no separate, invented format: the project has exactly
 * one established identifier convention.
 */
export function isValidCoordinatorInstanceId(instanceId: string): boolean {
  return typeof instanceId === "string" && SERVICE_ID_PATTERN.test(instanceId);
}

export function assertCoordinatorInstanceId(instanceId: string): void {
  if (!isValidCoordinatorInstanceId(instanceId)) {
    throw fault("IDENTITY_INVALID", "coordinator instance id does not match the allowed form");
  }
}

export function assertEd25519(key: KeyObject): void {
  if (key.type !== "public") {
    throw fault("IDENTITY_INVALID", "expected a public key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw fault("IDENTITY_INVALID", `expected ed25519, received ${String(key.asymmetricKeyType)}`);
  }
}

export function fingerprintPublicKey(key: KeyObject): string {
  assertEd25519(key);
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

function assertWindowTimestamp(
  value: number | undefined,
  name: string,
  serviceId: string,
): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw fault(
      "IDENTITY_INVALID",
      `${name} for ${serviceId} must be a non-negative safe integer`,
    );
  }
}

/**
 * A read-only view with no mutation surface. `Object.freeze(new Map())` does not
 * disable `set`/`delete`/`clear`, so the backing map is kept in a closure and
 * only lookup methods are exposed. The iterator methods yield entries, not the
 * map, and `forEach` passes this facade as its third argument so a callback
 * cannot reach the backing map either.
 */
function freezeRegistry(
  entries: ReadonlyMap<string, ServicePinnedIdentity>,
): PinnedRegistry {
  const backing = new Map(entries);
  const facade: PinnedRegistry = {
    get size() {
      return backing.size;
    },
    get(key) {
      return backing.get(key);
    },
    has(key) {
      return backing.has(key);
    },
    forEach(callbackfn, thisArg) {
      for (const [key, value] of backing) {
        callbackfn.call(thisArg, value, key, facade);
      }
    },
    keys() {
      return backing.keys();
    },
    values() {
      return backing.values();
    },
    entries() {
      return backing.entries();
    },
    [Symbol.iterator]() {
      return backing.entries();
    },
  };
  return Object.freeze(facade);
}

/**
 * Build an immutable registry. Duplicate ids, duplicate fingerprints, wrong key
 * types and mismatched fingerprints are rejected: a registry that disagrees
 * with its own keys cannot be trusted to authenticate anything.
 */
export function buildPinnedRegistry(
  entries: readonly ServicePinnedIdentity[],
): PinnedRegistry {
  const registry = new Map<string, ServicePinnedIdentity>();
  const seenFingerprints = new Set<string>();

  for (const entry of entries) {
    assertServiceId(entry.serviceId);
    assertEd25519(entry.publicKey);

    const computed = fingerprintPublicKey(entry.publicKey);
    if (!timingSafeEqualHex(computed, entry.fingerprint)) {
      throw fault("IDENTITY_MISMATCH", `declared fingerprint does not match key for ${entry.serviceId}`);
    }
    if (seenFingerprints.has(computed)) {
      throw fault("IDENTITY_INVALID", "two service ids share one public key");
    }
    seenFingerprints.add(computed);

    if (registry.has(entry.serviceId)) {
      throw fault("IDENTITY_INVALID", `duplicate service id ${entry.serviceId}`);
    }

    const { notBeforeUtc, notAfterUtc } = entry;
    assertWindowTimestamp(notBeforeUtc, "notBeforeUtc", entry.serviceId);
    assertWindowTimestamp(notAfterUtc, "notAfterUtc", entry.serviceId);
    if (notBeforeUtc !== undefined && notAfterUtc !== undefined && notAfterUtc <= notBeforeUtc) {
      throw fault("IDENTITY_INVALID", `empty validity window for ${entry.serviceId}`);
    }

    registry.set(entry.serviceId, Object.freeze({
      serviceId: entry.serviceId,
      publicKey: entry.publicKey,
      fingerprint: computed,
      active: entry.active,
      ...(notBeforeUtc === undefined ? {} : { notBeforeUtc }),
      ...(notAfterUtc === undefined ? {} : { notAfterUtc }),
    }));
  }

  return freezeRegistry(registry);
}

/**
 * Resolve the key a peer must be verified against.
 *
 * A presented fingerprint that does not match the pin is `IDENTITY_MISMATCH`,
 * not a fallback to "try every key". Revoked and out-of-window identities are
 * `IDENTITY_INACTIVE`.
 */
export function resolvePinnedIdentity(
  registry: PinnedRegistry,
  serviceId: string,
  presentedFingerprint: string,
  nowUtc: number,
): ServicePinnedIdentity {
  const pinned = registry.get(serviceId);
  if (pinned === undefined) {
    throw fault("IDENTITY_NOT_PINNED", `no pinned identity for ${serviceId}`);
  }
  if (!timingSafeEqualHex(pinned.fingerprint, presentedFingerprint)) {
    throw fault("IDENTITY_MISMATCH", `fingerprint mismatch for ${serviceId}`);
  }
  if (!pinned.active) {
    throw fault("IDENTITY_INACTIVE", `identity ${serviceId} is revoked`);
  }
  if (pinned.notBeforeUtc !== undefined && nowUtc < pinned.notBeforeUtc) {
    throw fault("IDENTITY_INACTIVE", `identity ${serviceId} not yet valid`);
  }
  if (pinned.notAfterUtc !== undefined && nowUtc >= pinned.notAfterUtc) {
    throw fault("IDENTITY_INACTIVE", `identity ${serviceId} expired`);
  }
  return pinned;
}
