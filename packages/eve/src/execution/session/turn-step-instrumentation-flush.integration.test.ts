import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineDynamic } from "#dynamic/definition.js";
import { mockModel } from "#evals/mock-model.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { stampSessionIdentity } from "#execution/session/owner-boot.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import { createInstrumentationHooks } from "#instrumentation/lifecycle.js";
import {
  registerInstrumentationRuntime,
  type InstrumentationRuntime,
} from "#instrumentation/runtime.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { buildSerializedContext } from "#internal/testing/entry-test-helpers.js";
import { resetTestRealm } from "#internal/testing/reset-test-realm.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineChannel, POST } from "#public/definitions/channel.js";
import type { EveAttributeValue } from "#runtime/attributes/normalize.js";
import { defineTool } from "#tools/definition.js";

const routes = [POST("/messages", async () => new Response(null, { status: 204 }))];

function createSinkWritable(): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write() {},
  });
}

async function drainPendingTurns(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

function createTurnStepInput(sessionId: string, message: string, channelKind = "channel:chat") {
  const continuationToken = `${channelKind}:${sessionId}`;
  const initial = createInitialSessionValues({ continuationToken, sessionId });
  return {
    history: initial.history,
    input: {
      delivery: {
        deliveryMetadata: [
          {
            ...createChannelDeliveryMetadata({
              channelKind,
              channelName: "chat",
            }),
            payloadIndex: 0,
          },
        ],
        kind: "deliver" as const,
        payloads: [{ message }],
      },
    },
    serializedContext: stampSessionIdentity(
      buildSerializedContext({
        channelKind,
        continuationToken,
      }),
      sessionId,
    ),
    sessionState: initial.state,
    sessionWritable: createSinkWritable(),
  };
}

function createStepHost(setAttributes: SessionStepHost["setAttributes"]): SessionStepHost {
  return {
    createRuntime: () => {
      throw new Error("Unexpected createRuntime call in turnStepOn flush test");
    },
    setAttributes,
  };
}

function installFlushRuntime(forceFlush: () => Promise<void>): InstrumentationRuntime {
  return registerInstrumentationRuntime({
    forceFlush,
    hooks: createInstrumentationHooks({ parallel: [] }),
    memoryOperations: false,
    otelSettings: undefined,
    ownsAgentSpans: false,
    runInContext: (_operation, execute) => execute(),
    shutdown: async () => undefined,
  });
}

describe("turnStepOn instrumentation flush", () => {
  afterEach(() => {
    resetTestRealm();
  });

  it("flushes once at batch end, overlaps post-step work, and waits before returning", async () => {
    const drainStarted = Promise.withResolvers<void>();
    const drainGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();
    const flushStarted = Promise.withResolvers<void>();
    const flushGate = Promise.withResolvers<void>();

    let flushCalls = 0;
    let flushesBeforeSecondCall: number | undefined;

    installFlushRuntime(async () => {
      flushCalls += 1;
      flushStarted.resolve();
      await flushGate.promise;
    });

    const lookup = defineTool({
      description: "Look up an item",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ found: id }),
    });

    const channel = defineChannel({
      routes,
      events: {
        "turn.settled"(_event, ctx) {
          ctx.waitUntil(
            (async () => {
              drainStarted.resolve();
              await drainGate.promise;
            })(),
          );
        },
      },
    });

    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          experimental: { workflow: { modelCallsPerStep: 4 } },
          model: defineDynamic(() => ({
            model: mockModel(({ toolResults }) => {
              if (toolResults.length === 0) {
                return {
                  toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }],
                  usage: { inputTokens: 10, outputTokens: 5 },
                };
              }
              flushesBeforeSecondCall = flushCalls;
              return {
                text: "Done.",
                usage: { inputTokens: 20, outputTokens: 8 },
              };
            }),
            modelContextWindowTokens: 200_000,
          })),
        }),
        name: "flush-overlap-multi-call",
      },
      modules: [
        { loadNamespace: async () => ({ default: channel }), logicalPath: "channels/chat.ts" },
        { loadNamespace: async () => ({ default: lookup }), logicalPath: "tools/lookup.ts" },
      ],
    });

    await app.run(async () => {
      const runStep = turnStepOn(
        createStepHost(async (attributes: Record<string, EveAttributeValue>) => {
          if ("$eve.input_tokens" in attributes) {
            usageStarted.resolve();
            await usageGate.promise;
          }
        }),
      );

      let settled = false;
      const stepPromise = runStep(createTurnStepInput("sess-flush-multi", "Look it up.")).then(
        (result) => {
          settled = true;
          return result;
        },
      );

      try {
        await Promise.all([flushStarted.promise, usageStarted.promise, drainStarted.promise]);

        expect(flushesBeforeSecondCall).toBe(0);
        expect(flushCalls).toBe(1);

        drainGate.resolve();
        usageGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        flushGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("parked");
        expect(flushCalls).toBe(1);
      } finally {
        drainGate.resolve();
        usageGate.resolve();
        flushGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    });
  });

  it("flushes once and awaits completion when a batched step cancels", async () => {
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();
    const flushStarted = Promise.withResolvers<void>();
    const flushGate = Promise.withResolvers<void>();
    const abortController = new AbortController();

    let flushCalls = 0;
    let modelCalls = 0;

    installFlushRuntime(async () => {
      flushCalls += 1;
      flushStarted.resolve();
      await flushGate.promise;
    });

    const lookup = defineTool({
      description: "Look up an item",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ found: id }),
    });

    const channel = defineChannel({
      routes,
      events: {
        "turn.started"() {},
      },
    });

    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          experimental: { workflow: { modelCallsPerStep: 4 } },
          model: defineDynamic(() => ({
            model: mockModel(() => {
              modelCalls += 1;
              if (modelCalls === 1) {
                return {
                  toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }],
                  usage: { inputTokens: 12, outputTokens: 4 },
                };
              }
              abortController.abort();
              return {
                text: "Cancelled before finishing.",
                usage: { inputTokens: 99, outputTokens: 99 },
              };
            }),
            modelContextWindowTokens: 200_000,
          })),
        }),
        name: "flush-on-cancel",
      },
      modules: [
        { loadNamespace: async () => ({ default: channel }), logicalPath: "channels/chat.ts" },
        { loadNamespace: async () => ({ default: lookup }), logicalPath: "tools/lookup.ts" },
      ],
    });

    await app.run(async () => {
      const runStep = turnStepOn(
        createStepHost(async (attributes: Record<string, EveAttributeValue>) => {
          if ("$eve.input_tokens" in attributes) {
            usageStarted.resolve();
            await usageGate.promise;
          }
        }),
      );

      let settled = false;
      const stepPromise = runStep({
        ...createTurnStepInput("sess-flush-cancel", "Cancel mid-batch."),
        abortSignal: abortController.signal,
      }).then((result) => {
        settled = true;
        return result;
      });

      try {
        await Promise.all([flushStarted.promise, usageStarted.promise]);
        expect(flushCalls).toBe(1);

        usageGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        flushGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("cancelled");
        expect(flushCalls).toBe(1);
      } finally {
        usageGate.resolve();
        flushGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    });
  });

  it("flushes once and awaits completion when a step fails", async () => {
    const flushStarted = Promise.withResolvers<void>();
    const flushGate = Promise.withResolvers<void>();
    let flushCalls = 0;

    installFlushRuntime(async () => {
      flushCalls += 1;
      flushStarted.resolve();
      await flushGate.promise;
    });

    const channel = defineChannel({
      routes,
      deliver() {
        throw new Error("boom");
      },
      events: {
        "turn.started"() {},
      },
    });
    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({
            model: mockModel(() => ({ text: "unreachable" })),
            modelContextWindowTokens: 200_000,
          })),
        }),
        name: "flush-on-error",
      },
      modules: [
        { loadNamespace: async () => ({ default: channel }), logicalPath: "channels/chat.ts" },
      ],
    });

    await app.run(async () => {
      const runStep = turnStepOn(createStepHost(async () => undefined));
      let settled = false;
      const stepPromise = runStep(createTurnStepInput("sess-flush-error", "Fail.")).then(
        (result) => {
          settled = true;
          return result;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      stepPromise.catch(() => undefined);

      try {
        await flushStarted.promise;
        expect(flushCalls).toBe(1);
        await drainPendingTurns();
        expect(settled).toBe(false);

        flushGate.resolve();
        await expect(stepPromise).rejects.toThrow("boom");
        expect(flushCalls).toBe(1);
      } finally {
        flushGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    });
  });

  it("flushes after step cleanup drains when runStep fails", async () => {
    const drainStarted = Promise.withResolvers<void>();
    const drainGate = Promise.withResolvers<void>();
    const flushStarted = Promise.withResolvers<void>();
    const flushGate = Promise.withResolvers<void>();
    let drainFinished = false;
    let drainFinishedWhenFlushed: boolean | undefined;
    let flushCalls = 0;

    installFlushRuntime(async () => {
      flushCalls += 1;
      drainFinishedWhenFlushed = drainFinished;
      flushStarted.resolve();
      await flushGate.promise;
    });

    const channel = defineChannel({
      routes,
      events: {
        "turn.started"(_event, ctx) {
          ctx.waitUntil(
            (async () => {
              drainStarted.resolve();
              await drainGate.promise;
              drainFinished = true;
            })(),
          );
        },
      },
    });
    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({
            model: mockModel(() => ({ text: "Hello." })),
            modelContextWindowTokens: 200_000,
          })),
        }),
        name: "flush-after-cleanup-on-error",
      },
      modules: [
        { loadNamespace: async () => ({ default: channel }), logicalPath: "channels/chat.ts" },
      ],
    });

    let writes = 0;
    const failingWritable = new WritableStream<Uint8Array>({
      write() {
        writes += 1;
        if (writes >= 3) throw new Error("stream-write-failed");
      },
    });

    await app.run(async () => {
      const runStep = turnStepOn(createStepHost(async () => undefined));
      let settled = false;
      const stepPromise = runStep({
        ...createTurnStepInput("sess-flush-cleanup-err", "Fail."),
        sessionWritable: failingWritable,
      }).then(
        (result) => {
          settled = true;
          return result;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      stepPromise.catch(() => undefined);

      try {
        await drainStarted.promise;
        await drainPendingTurns();
        expect(flushCalls).toBe(0);

        drainGate.resolve();
        await flushStarted.promise;
        expect(drainFinishedWhenFlushed).toBe(true);
        expect(flushCalls).toBe(1);
        await drainPendingTurns();
        expect(settled).toBe(false);

        flushGate.resolve();
        await expect(stepPromise).rejects.toThrow("stream-write-failed");
        expect(flushCalls).toBe(1);
      } finally {
        drainGate.resolve();
        flushGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    });
  });
});
