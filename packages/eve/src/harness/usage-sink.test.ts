import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { ResponseSegment } from "#client/session-utils.js";
import type { HostPorts } from "#context/core-host.js";
import { defineHook } from "#definitions/authoring/hook.js";
import {
  defineDynamic as defineDynamicInstructions,
  defineInstructions,
} from "#definitions/authoring/instructions.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import { createAgent } from "#embed/create-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import { attachParentContext, ContextContainer, contextStorage } from "#context/container.js";
import type { Publish } from "#harness/session-machine/commit.js";
import { recordUsage, withUsageSink } from "#harness/usage-sink.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineHarness } from "#shared/harness-definition.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { filterEventsByType } from "#testing/events.js";
import { defineTool } from "#tools/definition.js";
import { eveGlobalRegistry } from "#shared/eve-global.js";

const STORAGE_GLOBAL_KEY = "eve.context-storage";

async function withFallbackStorage<T>(run: () => Promise<T>): Promise<T> {
  const registry = eveGlobalRegistry();
  const previous = registry.get(STORAGE_GLOBAL_KEY);
  const { createFallbackScopeStorage } = await import("#context/container.js");
  registry.set(STORAGE_GLOBAL_KEY, createFallbackScopeStorage());
  vi.resetModules();
  try {
    return await run();
  } finally {
    if (previous === undefined) registry.delete(STORAGE_GLOBAL_KEY);
    else registry.set(STORAGE_GLOBAL_KEY, previous);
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

  it("records usage when withUsageSink is called with a child context attached to a parent root", async () => {
    const root = new ContextContainer();
    const child = attachParentContext(new ContextContainer(), root);
    const recorded: unknown[] = [];
    const publish: Publish = async (publication) => {
      if (Array.isArray(publication)) recorded.push(...publication);
    };

    await contextStorage.run(child, () =>
      withUsageSink(child, publish, async () => {
        await recordUsage({ inputTokens: 11, outputTokens: 4 });
        await contextStorage.run(root, () => recordUsage({ inputTokens: 7, outputTokens: 2 }));
      }),
    );

    expect(recorded).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "auxiliary",
          usage: expect.objectContaining({ inputTokens: 11, outputTokens: 4 }),
        }),
        type: "usage.recorded",
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "auxiliary",
          usage: expect.objectContaining({ inputTokens: 7, outputTokens: 2 }),
        }),
        type: "usage.recorded",
      }),
    ]);

    const after: unknown[] = [];
    await contextStorage.run(child, () => recordUsage({ inputTokens: 1, outputTokens: 1 }));
    expect(after).toEqual([]);
    expect(eveGlobalRegistry().get("eve.harness.usageSinks")).toBeInstanceOf(WeakMap);
  });
});

describe("usage a session's code records", () => {
  it("counts against the tool call that spent it, and ownerless from a dynamic value", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) =>
          options.prompt.at(-1)?.role === "tool"
            ? textStreamResult("Summarized.")
            : toolCallStreamResult({ input: "{}", toolCallId: "call-1", toolName: "summarize" }),
        modelId: "gpt-5.5",
        provider: "openai",
      }),
    );
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      defaultTools: false,
      hooks: {
        audit: defineHook({
          events: {
            async "call.progress"() {
              await recordUsage({ inputTokens: 2, outputTokens: 1 });
            },
            async "call.settled"() {
              await recordUsage({ inputTokens: 3, outputTokens: 1 });
            },
          },
        }),
      },
      instructions: {
        brief: defineDynamicInstructions(async () => {
          await recordUsage({ inputTokens: 5, outputTokens: 1 });
          return defineInstructions({ content: "Be brief." });
        }),
      },
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      name: "usage-sink",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        summarize: defineTool({
          description: "Summarize Alice's notes with a model of its own.",
          execute: async function* () {
            yield { summary: "One note." };
            await recordUsage({ inputTokens: 40, outputTokens: 8 });
            yield { summary: "Two notes." };
          },
          inputSchema: {},
        }),
      },
    });
    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    let events: SessionStreamEvent[];
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: null,
        continuationToken: `http:usage-sink-${Math.random()}`,
        input: { message: "Summarize my notes." },
      });
      const reader = handle.events.getReader();
      try {
        const segment = new ResponseSegment();
        const collected: SessionStreamEvent[] = [];
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          collected.push(next.value);
          if (segment.observe(next.value)) break;
        }
        events = collected;
      } finally {
        reader.releaseLock();
      }
    } finally {
      await runtime.dispose();
    }

    const auxiliary = filterEventsByType(events, "usage.recorded").filter(
      (event) => event.data.kind === "auxiliary",
    );
    expect(auxiliary).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          owner: { callId: "call-1" },
          usage: expect.objectContaining({ inputTokens: 40, outputTokens: 8 }),
        }),
      }),
    );
    expect(auxiliary).toContainEqual(
      expect.objectContaining({
        data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens: 5 }) },
      }),
    );
    for (const inputTokens of [2, 3]) {
      expect(auxiliary).toContainEqual(
        expect.objectContaining({
          data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens }) },
        }),
      );
    }

    const coreEvents: unknown[] = [];
    const coreSession = createCoreSession({
      agent: {
        harness: defineHarness({
          compact: async () => {
            await recordUsage({ inputTokens: 6, outputTokens: 1 });
            return undefined;
          },
          instructions: async (_ctx, below) => {
            await recordUsage({ inputTokens: 4, outputTokens: 1 });
            return await below();
          },
        }),
        model,
        modelContextWindowTokens: 200_000,
        tools: {
          summarize: defineTool({
            description: "Summarize Alice's notes.",
            execute: async () => ({ summary: "Done." }),
            inputSchema: {},
          }),
        },
      },
      onEvent(publication) {
        if (Array.isArray(publication)) coreEvents.push(...publication);
      },
    });
    try {
      await coreSession.send("Summarize my notes.");
    } finally {
      coreSession.close();
    }
    for (const inputTokens of [4, 6]) {
      expect(coreEvents).toContainEqual(
        expect.objectContaining({
          data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens }) },
          type: "usage.recorded",
        }),
      );
    }
  });
});
