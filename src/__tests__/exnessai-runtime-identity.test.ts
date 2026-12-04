import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertCoordinatorInstanceId,
  buildPinnedRegistry,
  fingerprintPublicKey,
  isValidCoordinatorInstanceId,
  type ServicePinnedIdentity,
} from "../exnessai-runtime/identity.js";

const { publicKey } = generateKeyPairSync("ed25519");

function entry(overrides: Partial<ServicePinnedIdentity> = {}): ServicePinnedIdentity {
  return {
    serviceId: "worker-a",
    publicKey,
    fingerprint: fingerprintPublicKey(publicKey),
    active: true,
    ...overrides,
  };
}

describe("pinned identity registry", () => {
  it("exposes a frozen facade with no mutation methods", () => {
    const registry = buildPinnedRegistry([entry()]);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(registry.size).toBe(1);

    // `Object.freeze(new Map())` is not enough: `set`, `delete` and `clear`
    // ignore the frozen flag. The facade must not expose them at all.
    const mutable = registry as unknown as Map<string, ServicePinnedIdentity>;
    expect(typeof mutable.set).toBe("undefined");
    expect(typeof mutable.delete).toBe("undefined");
    expect(typeof mutable.clear).toBe("undefined");
    expect(() => mutable.set("worker-b", entry())).toThrow();
    expect(() => mutable.delete("worker-a")).toThrow();
    expect(() => mutable.clear()).toThrow();
    expect(registry.size).toBe(1);
  });

  it("passes the facade, not the backing map, to forEach", () => {
    const registry = buildPinnedRegistry([entry()]);
    const seen: Array<{ key: string; third: unknown }> = [];

    registry.forEach((_value, key, map) => {
      seen.push({ key, third: map });
    });

    expect(seen).toEqual([{ key: "worker-a", third: registry }]);
    expect(seen[0]?.third).not.toBeInstanceOf(Map);
  });

  it("yields the same entries through every read path", () => {
    const registry = buildPinnedRegistry([entry()]);
    const viaIterator = [...registry];

    expect(viaIterator).toHaveLength(1);
    expect(viaIterator[0]?.[0]).toBe("worker-a");
    expect([...registry.keys()]).toEqual(["worker-a"]);
    expect([...registry.values()]).toEqual([registry.get("worker-a")]);
    expect([...registry.entries()]).toEqual(viaIterator);
  });

  it("rejects non-integer and negative validity windows", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
    ]) {
      expect(() => buildPinnedRegistry([entry({ notBeforeUtc: bad })])).toThrowError(
        /IDENTITY_INVALID/,
      );
      expect(() => buildPinnedRegistry([entry({ notAfterUtc: bad })])).toThrowError(
        /IDENTITY_INVALID/,
      );
    }

    expect(() =>
      buildPinnedRegistry([entry({ notBeforeUtc: 10, notAfterUtc: 10 })]),
    ).toThrowError(/IDENTITY_INVALID/);
  });

  it("accepts a finite, ordered validity window", () => {
    const registry = buildPinnedRegistry([entry({ notBeforeUtc: 0, notAfterUtc: 1 })]);
    expect(registry.get("worker-a")?.notBeforeUtc).toBe(0);
    expect(registry.get("worker-a")?.notAfterUtc).toBe(1);
  });

  it("validates coordinator instance identifiers against the established form", () => {
    expect(isValidCoordinatorInstanceId("coordinator-1")).toBe(true);
    expect(isValidCoordinatorInstanceId("coord.1_a")).toBe(true);

    for (const bad of ["", "a", "ab", "-leading", "has space", "x".repeat(65)]) {
      expect(isValidCoordinatorInstanceId(bad)).toBe(false);
      expect(() => assertCoordinatorInstanceId(bad)).toThrowError(/IDENTITY_INVALID/);
    }
  });
});
