import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testPlatform } from "#internal/testing/test-platform.js";
import { createProcessApp, installProcessApp } from "#runtime/app.js";
import { bootProcess, PROCESS_PHASES } from "#runtime/lifecycle.js";
import { start } from "#runtime/start.js";

describe("bootProcess and start", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    vi.stubEnv("WORKFLOW_QUEUE_NAMESPACE", "");
  });
  afterEach(() => {
    restore?.();
    vi.unstubAllEnvs();
  });

  it("runs process phases once in order and starts the app", async () => {
    const process = createProcessApp();
    restore = installProcessApp(process);
    const platform = testPlatform();

    await bootProcess({ agentName: "demo", platform }, "platform");
    expect(process.bootedPhases).toBe(1);
    expect(process.platform).toBeDefined();

    await bootProcess({ agentName: "demo", platform }, "artifacts");
    expect(process.bootedPhases).toBe(PROCESS_PHASES.length);

    const app = await start();
    expect(app.platform).toBe(process.platform);
    expect(app.hosts).toBe(process.hosts);
    expect(app.lifetime).toBe(process.lifetime);
    expect(process.started).toBe(app);
  });

  it("rejects start() before process phases complete", async () => {
    restore = installProcessApp(createProcessApp());
    await expect(start()).rejects.toThrow("Run bootProcess() through the artifacts phase first.");
  });
});
