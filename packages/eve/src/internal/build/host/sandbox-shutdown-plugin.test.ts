import { afterEach, describe, expect, it, vi } from "vitest";

import {
  shutdownActiveSandboxConnections,
  trackActiveSandboxConnection,
} from "#sandbox/runtime/active-connections.js";
import {
  installSandboxShutdown,
  runSandboxShutdown,
  shouldInstallSandboxShutdown,
} from "#internal/build/host/sandbox-shutdown-plugin.js";

function createTestApp() {
  const closeHandlers: Array<() => Promise<void>> = [];
  return {
    close: async () => {
      for (const handler of closeHandlers) await handler();
    },
    closeHandlers,
    onClose(handler: () => Promise<void>) {
      closeHandlers.push(handler);
    },
  };
}

afterEach(async () => {
  await shutdownActiveSandboxConnections();
  vi.unstubAllEnvs();
});

describe("shouldInstallSandboxShutdown", () => {
  it("installs on a plain production server", () => {
    expect(shouldInstallSandboxShutdown({})).toBe(true);
  });

  it("skips eve dev processes", () => {
    vi.stubEnv("EVE_DEV", "1");
    expect(shouldInstallSandboxShutdown({})).toBe(false);
  });

  it("skips dev sandbox run workers", () => {
    expect(shouldInstallSandboxShutdown({ EVE_DEVELOPMENT_SANDBOX_RUN_ID: "dev-run" })).toBe(false);
  });

  it("skips Vercel serverless instances", () => {
    expect(shouldInstallSandboxShutdown({ VERCEL: "1" })).toBe(false);
  });
});

describe("installSandboxShutdown", () => {
  it("registers no close hook when shutdown ownership is elsewhere", () => {
    const app = createTestApp();

    installSandboxShutdown({ app, env: { VERCEL: "1" }, log: () => {} });

    expect(app.closeHandlers).toHaveLength(0);
  });

  it("stops tracked sandboxes when the server closes", async () => {
    const connection = { stop: vi.fn(async () => {}) };
    trackActiveSandboxConnection({ providerName: "docker", connection, sessionId: "session-1" });
    const app = createTestApp();

    installSandboxShutdown({ app, env: {}, log: () => {} });
    await app.close();

    expect(connection.stop).toHaveBeenCalledTimes(1);
  });
});

describe("runSandboxShutdown", () => {
  it("exits even when a connection shutdown never settles", async () => {
    vi.useFakeTimers();
    try {
      const connection = { stop: vi.fn(() => new Promise<void>(() => {})) };
      trackActiveSandboxConnection({ providerName: "docker", connection, sessionId: "session-1" });
      const log = vi.fn();

      const shutdown = runSandboxShutdown(log);
      await vi.advanceTimersByTimeAsync(15_000);
      await shutdown;

      expect(log).toHaveBeenCalledWith(expect.stringContaining("timed out"));
    } finally {
      vi.useRealTimers();
    }
  });
});
