// @linux-only: test harness artifact isolation (memory)
import { describe, expect, it } from "vitest";

import { summarizeTurnEvents } from "#client/session-utils.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { captureSessionEvents } from "#testing/events.js";

describe("AppHarness", () => {
  it("keeps compiled artifacts scoped to the test runtime session", async () => {
    const runtime = await createTestRuntime({ agent: { name: "scope-probe" } });

    expect(runtime.session.compiledArtifacts).toBeNull();

    await runtime.run(async () => {
      expect(getActiveRuntimeSession()).toBe(runtime.session);
      expect(runtime.session.compiledArtifacts).not.toBeNull();
      expect(runtime.session.compiledArtifacts?.hostMetadata?.agentName).toBe("scope-probe");
    });

    const defaultSession = getActiveRuntimeSession();
    expect(defaultSession).not.toBe(runtime.session);
    expect(defaultSession.id).toBe("process-default");
    expect(defaultSession.compiledArtifacts).toBeNull();
  });

  it("isolates two concurrent test runtimes without cache crosstalk", async () => {
    const runtimeA = await createTestRuntime({ agent: { name: "tenant-a" } });
    const runtimeB = await createTestRuntime({ agent: { name: "tenant-b" } });

    const runTenant = async (
      app: Awaited<ReturnType<typeof createTestRuntime>>,
      message: string,
      continuationToken: string,
    ): Promise<string | null> =>
      await app.run(async () => {
        const hosted = createDualHostedRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          const handle = await hosted.createSession({
            adapter: { kind: "http" },
            auth: null,
            continuationToken,
            input: { message },
          });
          const stream = captureSessionEvents(handle.events);
          try {
            const turn = await stream.nextTurn();
            return summarizeTurnEvents(turn).message ?? null;
          } finally {
            stream.dispose();
            await hosted.dispatchSession({
              command: { deliveryId: "reset-1", kind: "reset" },
              sessionId: handle.sessionId,
            });
          }
        } finally {
          await hosted.close();
        }
      });

    const outputs = await Promise.all([
      runTenant(runtimeA, "hello tenant-a", "schedule:app-harness-tenant-a"),
      runTenant(runtimeB, "hello tenant-b", "schedule:app-harness-tenant-b"),
    ]);

    expect(outputs[0]).toContain("hello tenant-a");
    expect(outputs[1]).toContain("hello tenant-b");
    expect(runtimeA.session.agentCache.size).toBeGreaterThan(0);
    expect(runtimeB.session.agentCache.size).toBeGreaterThan(0);
  });
});
