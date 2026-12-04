import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerAgent,
  updateAgentURI,
  leaveFeedback,
} from "../registry/erc8004.js";
import { createConwayClient } from "../conway/client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ERC-8004 audit lockdown", () => {
  it("blocks agent registration before blockchain activity", async () => {
    await expect(
      registerAgent(null as never, "https://example.invalid/card", "mainnet", null as never),
    ).rejects.toThrow(
      "On-chain transactions are disabled during the ExnessAI security audit.",
    );
  });

  it("blocks agent URI updates before blockchain activity", async () => {
    await expect(
      updateAgentURI(null as never, "1", "https://example.invalid/card", "mainnet", null as never),
    ).rejects.toThrow(
      "On-chain transactions are disabled during the ExnessAI security audit.",
    );
  });

  it("blocks reputation feedback before blockchain activity", async () => {
    await expect(
      leaveFeedback(null as never, "1", 5, "Audit test", "mainnet", null as never),
    ).rejects.toThrow(
      "On-chain transactions are disabled during the ExnessAI security audit.",
    );
  });
});

describe("Domain registration audit lockdown", () => {
  it("blocks registration before any HTTP request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = createConwayClient({
      apiUrl: "https://api.example.invalid",
      apiKey: "test-key",
      sandboxId: "test-sandbox",
    });

    await expect(
      client.registerDomain("example.invalid", 1),
    ).rejects.toThrow(
      "Domain registration is disabled during the ExnessAI security audit.",
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });
});