import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreAgent } from "#embed/core-agent.js";
import { ContextContainer } from "#context/container.js";
import {
  CoreHostNotRegisteredError,
  coreHost,
  resolveCoreHost,
  resolvedCoreHost,
  withCoreHost,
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
      host.webSearchProvider.resolveWebSearchBackend({
        gateway: false,
        provider: "openai",
      } as never),
    ).toThrow(CoreHostNotRegisteredError);
    expect(() =>
      host.backgroundTasks.dispatchCalls({} as never, {
        calls: [{ input: {}, toolCallId: "call-1", toolName: "deploy" }],
        clearances: {},
        tools: { get: () => undefined },
        turnId: "turn-1",
      }),
    ).toThrow(CoreHostNotRegisteredError);
  });

  it("provides safe no-op defaults for optional observability and attachment ports", async () => {
    const host = resolveCoreHost({});
    expect(host.telemetry.packageUserAgent()).toBe("eve/0.0.0");
    expect(() => host.telemetry.recordErrorOnActiveSpan("ok")).not.toThrow();
    expect(await host.attachments.stageHistoryAttachments([], new ContextContainer())).toEqual([]);
    expect(host.backgroundTasks.workingTaskIds({} as never)).toEqual([]);
    const session = { sessionId: "s1" } as HarnessSession;
    expect(host.backgroundTasks.clearTaskResults(session)).toBe(session);
  });

  it("fills default packageUserAgent when partial telemetry host is provided", () => {
    const host = resolveCoreHost({
      telemetry: {
        recordErrorOnActiveSpan: () => {},
      },
    });
    expect(host.telemetry.packageUserAgent()).toBe("eve/0.0.0");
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
        agent: core.agent,
        hostPorts: {
          attachments: {
            hydrateSandboxAttachments: async (messages) => {
              await new Promise((resolve) => setTimeout(resolve, id === "a" ? 15 : 5));
              observedAgents[id] = resolvedCoreHost().telemetry.packageUserAgent();
              return [...messages];
            },
            moveToolResultFilesToUserMessages: (messages) => [...messages],
            stageAttachmentsToSandbox: async (message) => message,
            stageHistoryAttachments: async (messages) => [...messages],
            stageToolResultMedia: async (messages) => [...messages],
          },
          telemetry: {
            packageUserAgent: () => ua,
            recordErrorOnActiveSpan: () => {},
          },
        },
        input: { message: "hi" },
        resolveModel: core.resolveModel,
        session,
        tools: core.tools,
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
});
