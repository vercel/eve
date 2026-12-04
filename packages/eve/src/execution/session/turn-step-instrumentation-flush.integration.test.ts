import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineDynamic } from "#dynamic/definition.js";
import { mockModel } from "#evals/mock-model.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { stampSessionIdentity } from "#execution/session/owner-boot.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import { createInstrumentationHooks } from "#instrumentation/lifecycle.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineChannel, POST } from "#public/definitions/channel.js";
import type { EveAttributeValue } from "#runtime/attributes/normalize.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineTool } from "#tools/definition.js";

const INSTRUMENTATION_RUNTIME_KEY = Symbol.for("eve.instrumentation-runtime");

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
      {
        "eve.auth": null,
        "eve.bundle": { source: createBundledRuntimeCompiledArtifactsSource() },
        "eve.stateLayout": 1,
        "eve.channel": { kind: channelKind, state: {} },
        "eve.channelDelivery": {
          channelKind,
          channelName: "chat",
          deliveryId: "delivery-initial",
        },
        "eve.continuationToken": continuationToken,
      },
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

function createGatedFlush(onStart?: () => void) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;

  registerInstrumentationRuntime({
    forceFlush: async () => {
      calls += 1;
      onStart?.();
      started.resolve();
      await gate.promise;
    },
    hooks: createInstrumentationHooks({ parallel: [] }),
    memoryOperations: false,
    otelSettings: undefined,
    ownsAgentSpans: false,
    runInContext: (_operation, execute) => execute(),
    shutdown: async () => undefined,
  });

  return {
    get calls() {
      return calls;
    },
    gate,
    started: started.promise,
  };
}

function trackSettlement<T>(promise: Promise<T>) {
  let settled = false;
  const tracked = promise.then(
    (value) => {
      settled = true;
      return value;
    },
    (error) => {
      settled = true;
      throw error;
    },
  );
  tracked.catch(() => undefined);
  return {
    get settled() {
      return settled;
    },
    promise: tracked,
  };
}

function awaitWhileUnsettled<T>(
  work: Promise<unknown>,
  step: { readonly promise: Promise<T> },
): Promise<unknown> {
  return Promise.race([
    work,
    step.promise.then(() => {
      throw new Error("Step resolved before expected concurrent work started.");
    }),
  ]);
}

describe("turnStepOn instrumentation flush", () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[INSTRUMENTATION_RUNTIME_KEY];
  });

  it("flushes once at batch end, overlaps post-step work, and waits before returning", async () => {
    const drainStarted = Promise.withResolvers<void>();
    const drainGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();
    const flush = createGatedFlush();

    let flushesBeforeSecondCall: number | undefined;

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
              flushesBeforeSecondCall = flush.calls;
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

      const step = trackSettlement(runStep(createTurnStepInput("sess-flush-multi", "Look it up.")));

      try {
        await awaitWhileUnsettled(
          Promise.all([flush.started, usageStarted.promise, drainStarted.promise]),
          step,
        );

        expect(flushesBeforeSecondCall).toBe(0);
        expect(flush.calls).toBe(1);

        drainGate.resolve();
        usageGate.resolve();
        await drainPendingTurns();
        expect(step.settled).toBe(false);

        flush.gate.resolve();
        const result = await step.promise;
        expect(result.action).toBe("parked");
        expect(flush.calls).toBe(1);
      } finally {
        drainGate.resolve();
        usageGate.resolve();
        flush.gate.resolve();
        await step.promise.catch(() => undefined);
      }
    });
  });

  it("flushes once and awaits completion when a batched step cancels", async () => {
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();
    const flush = createGatedFlush();
    const abortController = new AbortController();

    let modelCalls = 0;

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

      const step = trackSettlement(
        runStep({
          ...createTurnStepInput("sess-flush-cancel", "Cancel mid-batch."),
          abortSignal: abortController.signal,
        }),
      );

      try {
        await awaitWhileUnsettled(Promise.all([flush.started, usageStarted.promise]), step);
        expect(flush.calls).toBe(1);

        usageGate.resolve();
        await drainPendingTurns();
        expect(step.settled).toBe(false);

        flush.gate.resolve();
        const result = await step.promise;
        expect(result.action).toBe("cancelled");
        expect(flush.calls).toBe(1);
      } finally {
        usageGate.resolve();
        flush.gate.resolve();
        await step.promise.catch(() => undefined);
      }
    });
  });

  it("flushes once and awaits completion when a step fails", async () => {
    const flush = createGatedFlush();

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
      const step = trackSettlement(runStep(createTurnStepInput("sess-flush-error", "Fail.")));

      try {
        await awaitWhileUnsettled(flush.started, step);
        expect(flush.calls).toBe(1);
        await drainPendingTurns();
        expect(step.settled).toBe(false);

        flush.gate.resolve();
        await expect(step.promise).rejects.toThrow("boom");
        expect(flush.calls).toBe(1);
      } finally {
        flush.gate.resolve();
        await step.promise.catch(() => undefined);
      }
    });
  });

  it("flushes after step cleanup drains when runStep fails", async () => {
    const drainStarted = Promise.withResolvers<void>();
    const drainGate = Promise.withResolvers<void>();
    let drainFinished = false;
    let drainFinishedWhenFlushed: boolean | undefined;
    const flush = createGatedFlush(() => {
      drainFinishedWhenFlushed = drainFinished;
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
      const step = trackSettlement(
        runStep({
          ...createTurnStepInput("sess-flush-cleanup-err", "Fail."),
          sessionWritable: failingWritable,
        }),
      );

      try {
        await awaitWhileUnsettled(drainStarted.promise, step);
        await drainPendingTurns();
        expect(flush.calls).toBe(0);

        drainGate.resolve();
        await awaitWhileUnsettled(flush.started, step);
        expect(drainFinishedWhenFlushed).toBe(true);
        expect(flush.calls).toBe(1);
        await drainPendingTurns();
        expect(step.settled).toBe(false);

        flush.gate.resolve();
        await expect(step.promise).rejects.toThrow("stream-write-failed");
        expect(flush.calls).toBe(1);
      } finally {
        drainGate.resolve();
        flush.gate.resolve();
        await step.promise.catch(() => undefined);
      }
    });
  });
});
