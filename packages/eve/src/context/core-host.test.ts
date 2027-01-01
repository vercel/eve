import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import {
  CoreHostKey,
  CoreHostNotRegisteredError,
  coreHost,
  coreHostRealmFor,
  hostOf,
  mergeCoreHost,
  NOOP_ATTACHMENTS,
  resolveCoreHost,
  resolvedCoreHost,
  withCoreHost,
  type HostPorts,
} from "#context/core-host.js";
import { runCoreStep } from "#execution/core/core-step.js";
import type { HarnessSession } from "#harness/types.js";

function textModel(reply: string) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { id: "t1", type: "text-start" },
          { delta: reply, id: "t1", type: "text-delta" },
          { id: "t1", type: "text-end" },
          {
            finishReason: { raw: "stop", unified: "stop" },
            type: "finish",
            usage: {
              inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
              outputTokens: { reasoning: 0, text: 3, total: 3 },
            },
          },
        ],
      }),
    }),
  });
}

describe("resolveCoreHost fail-closed defaults", () => {
  it("fails closed on contract ports when full eve host is not registered", () => {
    const host = resolveCoreHost({});
    expect(() =>
      host.provider.webSearchProvider.resolveWebSearchBackend({
        gateway: false,
        provider: "openai",
      } as never),
    ).toThrow(CoreHostNotRegisteredError);
  });

  it("provides safe no-op defaults for optional observability and attachment ports consistently across global and scoped resolution", async () => {
    const host = resolveCoreHost({});
    const globalResolved = resolvedCoreHost();
    expect(host.telemetry.packageUserAgent()).toBe("eve/0.0.0");
    expect(() => host.telemetry.recordErrorOnActiveSpan("ok")).not.toThrow();
    expect(await host.host.attachments.stageHistoryAttachments([], new ContextContainer())).toEqual(
      [],
    );
    expect(
      await globalResolved.host.attachments.stageHistoryAttachments([], new ContextContainer()),
    ).toEqual([]);
  });

  it("applies identical ctx > scoped > global precedence in resolvedCoreHost(ctx) and hostOf(ctx)", () => {
    const ctx = new ContextContainer();
    const ctxHost = resolveCoreHost({
      telemetry: {
        packageUserAgent: () => "ctx-host/1.0.0",
        recordErrorOnActiveSpan: () => {},
      },
    });
    ctx.setVirtualContext(CoreHostKey, ctxHost);

    withCoreHost(
      {
        telemetry: {
          packageUserAgent: () => "scoped-host/1.0.0",
          recordErrorOnActiveSpan: () => {},
        },
      },
      () => {
        expect(resolvedCoreHost().telemetry.packageUserAgent()).toBe("scoped-host/1.0.0");
        expect(resolvedCoreHost(ctx)).toBe(ctxHost);
        expect(hostOf(ctx)).toBe(ctxHost);
      },
    );
  });

  it("fills default packageUserAgent when partial telemetry host is provided", () => {
    const host = resolveCoreHost({
      telemetry: {
        recordErrorOnActiveSpan: () => {},
      },
    });
    expect(host.telemetry.packageUserAgent()).toBe("eve/0.0.0");
  });

  it("deep-merges each of the 4 top-level sub-ports without clobbering siblings", () => {
    const seedContext = () => {};
    const merged = mergeCoreHost(
      {
        host: { attachments: NOOP_ATTACHMENTS },
        provider: {
          gateway: { attributionHeaders: () => ({ "x-title": "base" }) },
        },
      },
      {
        host: { stepLifecycle: { seedContext } },
        provider: { modelErrors: {} },
      },
    );
    expect(merged.host?.attachments).toBe(NOOP_ATTACHMENTS);
    expect(merged.host?.stepLifecycle?.seedContext).toBe(seedContext);
    expect(merged.provider?.gateway?.attributionHeaders?.({} as never, undefined)).toEqual({
      "x-title": "base",
    });
    expect(merged.provider?.modelErrors).toEqual({});
  });
});

describe("scoped HostPorts isolation", () => {
  it("isolates concurrent withCoreHost scopes without mutating the global host", async () => {
    const outerBefore = coreHost();
    const seen: string[] = [];

    await Promise.all([
      withCoreHost(
        {
          telemetry: {
            packageUserAgent: () => "runtime-a/1.0.0",
            recordErrorOnActiveSpan: () => {},
          },
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          seen.push(`a:${resolvedCoreHost().telemetry.packageUserAgent()}`);
        },
      ),
      withCoreHost(
        {
          telemetry: {
            packageUserAgent: () => "runtime-b/2.0.0",
            recordErrorOnActiveSpan: () => {},
          },
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          seen.push(`b:${resolvedCoreHost().telemetry.packageUserAgent()}`);
        },
      ),
    ]);

    expect(seen.sort()).toEqual(["a:runtime-a/1.0.0", "b:runtime-b/2.0.0"]);
    expect(coreHost()).toBe(outerBefore);
  });

  it("threads explicit hostPorts through concurrent runCoreStep calls", async () => {
    const observedAgents: Record<string, string> = {};
    const makeRun = (id: string, ua: string) => {
      const core = createCoreAgent({
        instructions: "Reply briefly.",
        model: textModel(`hello from ${id}`),
        name: `agent-${id}`,
      });
      const session: HarnessSession = {
        compaction: {},
        continuationToken: `tok:${id}`,
        history: [],
        sessionId: `sess-${id}`,
      };
      return runCoreStep({
        cacheScope: core.cacheScope,
        harness: core.harness,
        hostPorts: {
          host: {
            attachments: {
              hydrateSandboxAttachments: async (messages) => {
                await new Promise((resolve) => setTimeout(resolve, id === "a" ? 15 : 5));
                observedAgents[id] = resolvedCoreHost().telemetry.packageUserAgent();
                return [...messages];
              },
              stageAttachmentsToSandbox: async (message) => message,
              stageHistoryAttachments: async (messages) => [...messages],
              stageToolResultMedia: async (messages) => [...messages],
            },
          },
          telemetry: {
            packageUserAgent: () => ua,
            recordErrorOnActiveSpan: () => {},
          },
        },
        input: { message: "hi" },
        resolveModel: core.resolveModel,
        session,
      });
    };

    const [resA, resB] = await Promise.all([
      makeRun("a", "core-a/1.0.0"),
      makeRun("b", "core-b/2.0.0"),
    ]);

    expect(resA.outcome).toEqual({ kind: "settled", turn: { output: "hello from a" } });
    expect(resB.outcome).toEqual({ kind: "settled", turn: { output: "hello from b" } });
    expect(observedAgents).toEqual({ a: "core-a/1.0.0", b: "core-b/2.0.0" });
  });

  it("keeps SandboxLifecyclePort separate from AttachmentStager on CoreHost.host", () => {
    const isSandboxFrameworkTool = (name: string) => name === "bash";
    const resolved = resolveCoreHost({
      host: {
        attachments: NOOP_ATTACHMENTS,
        sandbox: { isSandboxFrameworkTool },
      },
    });
    expect(resolved.host.attachments).toBe(NOOP_ATTACHMENTS);
    expect(resolved.host.sandbox?.isSandboxFrameworkTool?.("bash")).toBe(true);
    expect(Object.keys(resolved.host.attachments).sort()).toEqual([
      "hydrateSandboxAttachments",
      "stageAttachmentsToSandbox",
      "stageHistoryAttachments",
      "stageToolResultMedia",
    ]);

    const merged = mergeCoreHost(
      { host: { attachments: NOOP_ATTACHMENTS } },
      { host: { sandbox: { isSandboxFrameworkTool } } },
    );
    expect(merged.host?.attachments).toBe(NOOP_ATTACHMENTS);
    expect(merged.host?.sandbox?.isSandboxFrameworkTool).toBe(isSandboxFrameworkTool);
  });

  it("isolates two concurrent createCoreSession({ hostPorts }) instances in the same process without registerCoreHost()", async () => {
    const outerBefore = coreHost();
    const traceCalls: Record<string, number> = { a: 0, b: 0 };
    const stagedBy: Record<string, string[]> = { a: [], b: [] };
    const openedSteps: Record<string, number> = { a: 0, b: 0 };
    const observedAgents: Record<string, string[]> = { a: [], b: [] };

    const makeSession = (id: "a" | "b", delayMs: number) => {
      const hostPorts: HostPorts = {
        host: {
          attachments: {
            hydrateSandboxAttachments: async (messages) => {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              observedAgents[id]!.push(resolvedCoreHost().telemetry.packageUserAgent());
              return [...messages];
            },
            stageAttachmentsToSandbox: async (message) => {
              stagedBy[id]!.push(typeof message === "string" ? message : "parts");
              return typeof message === "string" ? `[${id}] ${message}` : message;
            },
            stageHistoryAttachments: async (messages) => [...messages],
            stageToolResultMedia: async (messages) => [...messages],
          },
          sandbox: {
            isSandboxFrameworkTool: (name) => name === `sbx_${id}`,
          },
          stepLifecycle: {
            openStep: async ({ session }) => {
              openedSteps[id] = (openedSteps[id] ?? 0) + 1;
              return { session };
            },
          },
        },
        provider: {
          gateway: {
            withTraceContext: (model) => {
              traceCalls[id] = (traceCalls[id] ?? 0) + 1;
              return model;
            },
          },
        },
        telemetry: {
          packageUserAgent: () => `session-${id}/1.0.0`,
          recordErrorOnActiveSpan: () => {},
        },
      };

      return createCoreSession({
        agent: {
          instructions: "Reply concisely.",
          model: textModel(`reply-from-${id}`),
          name: `isolated-${id}`,
        },
        hostPorts,
        sessionId: `isolated-session-${id}`,
        storage: memory(),
      });
    };

    const sessionA = makeSession("a", 20);
    const sessionB = makeSession("b", 5);
    try {
      const [resA, resB] = await Promise.all([sessionA.send("ping-a"), sessionB.send("ping-b")]);
      expect(resA.status).toBe("idle");
      expect(resB.status).toBe("idle");
      expect(stagedBy).toEqual({ a: ["ping-a"], b: ["ping-b"] });
      expect(traceCalls).toEqual({ a: 1, b: 1 });
      expect(openedSteps).toEqual({ a: 1, b: 1 });
      expect(observedAgents).toEqual({
        a: ["session-a/1.0.0"],
        b: ["session-b/1.0.0"],
      });
      const historyA = await sessionA.history();
      const historyB = await sessionB.history();
      expect(JSON.stringify(historyA)).toContain("[a] ping-a");
      expect(JSON.stringify(historyA)).not.toContain("[b] ping-b");
      expect(JSON.stringify(historyB)).toContain("[b] ping-b");
      expect(JSON.stringify(historyB)).not.toContain("[a] ping-a");
      expect(coreHost()).toBe(outerBefore);
    } finally {
      sessionA.close();
      sessionB.close();
    }
  });

  it("handles missing, non-string, URL, and stack-frame values safely when computing CORE_HOST_REALM", () => {
    expect(coreHostRealmFor(undefined)).toBe("");
    expect(coreHostRealmFor(null)).toBe("");
    expect(coreHostRealmFor({})).toBe("");
    expect(coreHostRealmFor("file:///app/dist/core-host.js")).toBe("");
    expect(coreHostRealmFor("    at currentModuleFrame (/app/dist/core-host.js:335:17)")).toBe("");
    expect(coreHostRealmFor("file:///app/src/core-host.ts")).toBe(":src");
    expect(coreHostRealmFor("    at currentModuleFrame (/app/src/core-host.ts:335:17)")).toBe(
      ":src",
    );
    expect(coreHostRealmFor("currentModuleFrame@file:///app/src/core-host.ts:335:17")).toBe(":src");
  });

  it("resolves CoreHostKey from the active ALS context for no-arg coreHost() and resolvedCoreHost() with explicit ctx > scope > active ALS > global precedence", () => {
    const alsHost = resolveCoreHost({
      telemetry: {
        packageUserAgent: () => "als-host/1.0.0",
        recordErrorOnActiveSpan: () => {},
        redactsErrorContent: () => true,
      },
    });
    const scopedPorts: HostPorts = {
      telemetry: {
        packageUserAgent: () => "scoped-host/1.0.0",
        recordErrorOnActiveSpan: () => {},
        redactsErrorContent: () => false,
      },
    };
    const explicitHost = resolveCoreHost({
      telemetry: {
        packageUserAgent: () => "explicit-host/1.0.0",
        recordErrorOnActiveSpan: () => {},
      },
    });

    const alsCtx = new ContextContainer();
    alsCtx.set(CoreHostKey, alsHost);
    const explicitCtx = new ContextContainer();
    explicitCtx.set(CoreHostKey, explicitHost);

    contextStorage.run(alsCtx, () => {
      expect(coreHost()).toBe(alsHost);
      expect(hostOf()).toBe(alsHost);
      expect(resolvedCoreHost()).toBe(alsHost);
      expect(resolvedCoreHost().telemetry.redactsErrorContent?.()).toBe(true);

      withCoreHost(scopedPorts, () => {
        expect(coreHost()).toBe(scopedPorts);
        expect(resolvedCoreHost().telemetry.packageUserAgent()).toBe("scoped-host/1.0.0");
        expect(hostOf(explicitCtx)).toBe(explicitHost);
        expect(resolvedCoreHost(explicitCtx)).toBe(explicitHost);
      });
    });
  });
});
