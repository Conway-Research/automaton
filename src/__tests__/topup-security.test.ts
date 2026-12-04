import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrivateKeyAccount } from "viem";

const { x402Fetch, getUsdcBalance } = vi.hoisted(() => ({
  x402Fetch: vi.fn(),
  getUsdcBalance: vi.fn(),
}));

vi.mock("../conway/x402.js", () => ({
  x402Fetch,
  getUsdcBalance,
}));

import { topupCredits, TOPUP_TIERS } from "../conway/topup.js";

const account = {
  address: "0x1111111111111111111111111111111111111111",
} as unknown as PrivateKeyAccount;

describe("topupCredits audit security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([0, -5, 4, 4.5, 2501, NaN, Infinity])(
    "rejects invalid top-up amount %s before calling payment",
    async (amountUsd) => {
      const result = await topupCredits(
        "https://api.example.invalid",
        account,
        amountUsd,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid top-up tier");
      expect(x402Fetch).not.toHaveBeenCalled();
    },
  );

  it.each(TOPUP_TIERS)(
    "blocks the $%s tier during the security audit",
    async (amountUsd) => {
      const result = await topupCredits(
        "https://api.example.invalid",
        account,
        amountUsd,
      );

      expect(result.success).toBe(false);
      expect(result.amountUsd).toBe(amountUsd);
      expect(result.error).toContain(
        "Top-ups are temporarily disabled during the security audit",
      );
      expect(x402Fetch).not.toHaveBeenCalled();
    },
  );
});
