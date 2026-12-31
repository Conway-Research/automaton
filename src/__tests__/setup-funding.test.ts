import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { showFundingPanel } from "../setup/wizard.js";

describe("setup funding panel", () => {
  it.each([
    ["evm", "Base", "Ethereum", "0x" + "a".repeat(40),
      "https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket"],
    ["solana", "Solana", "Base", "a".repeat(44),
      "https://www.bitpont.com/bridge/base/usdc/solana/usdc/#bridgeTicket"],
  ] as const)("shows only routes to the selected %s network", (chain, to, from, address, url) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      showFundingPanel(address, chain);
      const lines = log.mock.calls.map(([s]) => stripVTControlCharacters(s));
      const panel = lines.join("\n");
      expect(panel).toContain(`Address: ${address}`);
      expect(panel).toContain(`Send native USDC on ${to}`);
      expect(panel).toContain(`USDC on ${from}? Do not send it directly`);
      expect(panel.match(/https:\/\/www\.bitpont\.com\/\S+/g)).toEqual([url, `https://www.bitpont.com/bridge/evm-56/usdc/${to.toLowerCase()}/usdc/#bridgeTicket`]);
      expect(panel).toContain("fees may apply");
      expect(panel).toContain(`Confirm USDC arrived in your own ${to} wallet`);
      expect(panel).toContain("Send to the address above separately.");
      expect(lines.every(line => line.length <= 80)).toBe(true);
      expect(panel).toContain("does not buy Conway credits");
      expect(panel).toContain("conway credits transfer");
      expect(panel).toContain("https://app.conway.tech");
      expect(new Set(lines.filter(Boolean).map(line => line.length)).size).toBe(1);
    } finally {
      log.mockRestore();
    }
  });
});
