import { afterEach, describe, expect, it, vi } from "vitest";
import { createConwayClient } from "../conway/client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Conway credit transfer audit lockdown", () => {
  it("blocks direct transfers before any HTTP request", async () => {
    const fetchMock = vi.fn();

    vi.stubGlobal("fetch", fetchMock);

    const client = createConwayClient({
      apiUrl: "https://api.example.invalid",
      apiKey: "test-key",
      sandboxId: "test-sandbox",
    });

    await expect(
      client.transferCredits(
        "0x1111111111111111111111111111111111111111",
        100,
      ),
    ).rejects.toThrow(
      "Credit transfers are disabled during the ExnessAI security audit.",
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
