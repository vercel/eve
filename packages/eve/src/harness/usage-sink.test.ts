import { describe, expect, it, vi } from "vitest";

import type { HostPorts } from "#context/core-host.js";
import type { Publish } from "#harness/session-machine/commit.js";

const STORAGE_GLOBAL_KEY = Symbol.for("eve.context-storage");

async function withFallbackStorage<T>(run: () => Promise<T>): Promise<T> {
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[STORAGE_GLOBAL_KEY];
  const { createFallbackScopeStorage } = await import("#context/container.js");
  globals[STORAGE_GLOBAL_KEY] = createFallbackScopeStorage();
  vi.resetModules();
  try {
    return await run();
  } finally {
    if (previous === undefined) delete globals[STORAGE_GLOBAL_KEY];
    else globals[STORAGE_GLOBAL_KEY] = previous;
    vi.resetModules();
  }
}

describe("usage-sink and core-host under fallback scope storage", () => {
  it("nests async withUsageCall and withUsageInEffect inside withUsageSink without scope conflict", async () => {
    await withFallbackStorage(async () => {
      const { ContextContainer, contextStorage } = await import("#context/container.js");
      const { recordUsage, withUsageCall, withUsageInEffect, withUsageSink } =
        await import("#harness/usage-sink.js");

      const ctx = new ContextContainer();
      const recorded: unknown[] = [];
      const publish: Publish = async (publication) => {
        if (Array.isArray(publication)) recorded.push(...publication);
      };

      await contextStorage.run(ctx, () =>
        withUsageSink(ctx, publish, async () => {
          await Promise.resolve();
          await withUsageCall("call-1", async () => {
            await Promise.resolve();
            await recordUsage({ inputTokens: 10, outputTokens: 2 });
            await withUsageInEffect(async () => {
              await Promise.resolve();
              await recordUsage({ inputTokens: 3, outputTokens: 1 });
            });
          });
        }),
      );

      expect(recorded).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            kind: "auxiliary",
            owner: { callId: "call-1" },
            usage: expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
          }),
          type: "usage.recorded",
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            kind: "auxiliary",
            usage: expect.objectContaining({ inputTokens: 3, outputTokens: 1 }),
          }),
          type: "usage.recorded",
        }),
      ]);
      expect((recorded[1] as { readonly data: Record<string, unknown> }).data).not.toHaveProperty(
        "owner",
      );
    });
  });

  it("allows concurrent withCoreHost scopes sharing the same HostPorts reference without conflict", async () => {
    await withFallbackStorage(async () => {
      const { resolvedCoreHost, withCoreHost } = await import("#context/core-host.js");
      const sharedPorts: HostPorts = {
        telemetry: {
          packageUserAgent: () => "shared-browser/1.0.0",
          recordErrorOnActiveSpan: () => {},
        },
      };

      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const first = withCoreHost(sharedPorts, async () => {
        await gate;
        return resolvedCoreHost().telemetry.packageUserAgent();
      });
      const second = withCoreHost(sharedPorts, async () => {
        return resolvedCoreHost().telemetry.packageUserAgent();
      });

      expect(await second).toBe("shared-browser/1.0.0");
      releaseFirst();
      expect(await first).toBe("shared-browser/1.0.0");
    });
  });
});
