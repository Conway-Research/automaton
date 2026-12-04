import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrivateKeyAccount } from "viem";
import { x402Fetch } from "../conway/x402.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("x402 audit lockdown", () => {
  it("blocks x402 payments before HTTP requests or wallet signing", async () => {
    const signTypedData = vi.fn();
    const fakeFetch = vi.fn();

    const account = {
      address: "0x1111111111111111111111111111111111111111",
      signTypedData,
    } as unknown as PrivateKeyAccount;

    vi.stubGlobal("fetch", fakeFetch);

    const result = await x402Fetch(
      "https://payment.example.invalid/resource",
      account,
      "GET",
      undefined,
      undefined,
      100,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain(
      "x402 payments are temporarily disabled during the security audit",
    );
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(signTypedData).not.toHaveBeenCalled();
  });
});
