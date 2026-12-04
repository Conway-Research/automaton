import { afterEach, describe, expect, it, vi } from "vitest";
import { createConwayClient } from "../conway/client.js";
import { spawnChild } from "../replication/spawn.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Sandbox creation audit lockdown", () => {
  it("blocks direct sandbox creation before any HTTP request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = createConwayClient({
      apiUrl: "https://api.example.invalid",
      apiKey: "test-key",
      sandboxId: "test-sandbox",
    });

    await expect(
      client.createSandbox({ name: "audit-test" }),
    ).rejects.toThrow(
      "Sandbox creation is disabled during the ExnessAI security audit.",
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks child spawning before accessing the database or sandbox", async () => {
    await expect(
      spawnChild(
        null as never,
        null as never,
        null as never,
        null as never,
      ),
    ).rejects.toThrow(
      "Child spawning is disabled during the ExnessAI security audit.",
    );
  });
});