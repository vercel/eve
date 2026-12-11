import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

const STORAGE_GLOBAL_KEY = Symbol.for("eve.context-storage");

const USAGE = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function createBarrier(parties: number) {
  let arrived = 0;
  const gate = Promise.withResolvers<void>();
  return {
    async arrive(): Promise<void> {
      arrived += 1;
      if (arrived >= parties) gate.resolve();
      await gate.promise;
    },
    count: () => arrived,
  };
}

function createStreamingModel(
  handler: (
    callIndex: number,
    options: Parameters<MockLanguageModelV3["doStream"]>[0],
  ) => Promise<ReadableStream<LanguageModelV3StreamPart>>,
) {
  let callIndex = 0;
  return new MockLanguageModelV3({
    doStream: async (options) => {
      callIndex += 1;
      return { stream: await handler(callIndex, options) };
    },
  });
}

function textChunks(id: string, parts: readonly string[]): LanguageModelV3StreamPart[] {
  return [
    { id, type: "text-start" },
    ...parts.map((delta) => ({ delta, id, type: "text-delta" as const })),
    { id, type: "text-end" },
    { finishReason: { raw: "stop", unified: "stop" }, type: "finish", usage: USAGE },
  ];
}

function streamFromChunks(chunks: readonly LanguageModelV3StreamPart[]) {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("browser fallback overlapping LLM concurrency (!hasNativeAsyncContext)", () => {
  let restoreAsyncContext!: () => void;

  let containerMod!: typeof import("#context/container.js");
  let coreHostMod!: typeof import("#context/core-host.js");
  let emissionMod!: typeof import("#execution/model-port/stream/emission.js");
  let sessionMod!: typeof import("#embed/core-session.js");
  let stateMod!: typeof import("#definitions/authoring/state.js");
  let harnessMod!: typeof import("#shared/harness-definition.js");
  let toolMod!: typeof import("#tools/definition.js");
  let usageMod!: typeof import("#harness/usage-sink.js");
  let scriptedMod!: typeof import("#testing/scripted-model.js");

  beforeAll(async () => {
    const globalRecord = globalThis as Record<PropertyKey, unknown>;
    const prevStorage = globalRecord[STORAGE_GLOBAL_KEY];
    const prevAls = Object.getOwnPropertyDescriptor(globalThis, "AsyncLocalStorage");
    const prevAsyncContext = Object.getOwnPropertyDescriptor(globalThis, "AsyncContext");
    const originalGetBuiltinModule = process.getBuiltinModule;

    delete globalRecord[STORAGE_GLOBAL_KEY];
    delete globalRecord.AsyncLocalStorage;
    delete globalRecord.AsyncContext;
    process.getBuiltinModule = ((id: string) =>
      id === "node:async_hooks"
        ? undefined
        : originalGetBuiltinModule?.call(process, id)) as typeof process.getBuiltinModule;
    vi.resetModules();

    restoreAsyncContext = () => {
      process.getBuiltinModule = originalGetBuiltinModule;
      if (prevAls === undefined) delete globalRecord.AsyncLocalStorage;
      else Object.defineProperty(globalThis, "AsyncLocalStorage", prevAls);
      if (prevAsyncContext === undefined) delete globalRecord.AsyncContext;
      else Object.defineProperty(globalThis, "AsyncContext", prevAsyncContext);
      if (prevStorage === undefined) delete globalRecord[STORAGE_GLOBAL_KEY];
      else globalRecord[STORAGE_GLOBAL_KEY] = prevStorage;
      vi.resetModules();
    };

    [
      containerMod,
      coreHostMod,
      emissionMod,
      sessionMod,
      stateMod,
      harnessMod,
      toolMod,
      usageMod,
      scriptedMod,
    ] = await Promise.all([
      import("#context/container.js"),
      import("#context/core-host.js"),
      import("#execution/model-port/stream/emission.js"),
      import("#embed/core-session.js"),
      import("#definitions/authoring/state.js"),
      import("#shared/harness-definition.js"),
      import("#tools/definition.js"),
      import("#harness/usage-sink.js"),
      import("#testing/scripted-model.js"),
    ]);
    expect(containerMod.hasNativeAsyncContext).toBe(false);
  });

  afterAll(() => {
    restoreAsyncContext();
  });

  it("overlaps parallel subagents across their LLM waits on a 2-party barrier", async () => {
    const subagentBarrier = createBarrier(2);
    let inFlight = 0;
    let maxInFlight = 0;

    const makeWorkerModel = (reply: string) =>
      createStreamingModel(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await subagentBarrier.arrive();
        } finally {
          inFlight -= 1;
        }
        return streamFromChunks(textChunks(`sub-${reply}`, [reply]));
      });

    const parentModel = scriptedMod.createScriptedModel([
      {
        toolCalls: [
          {
            id: "bg-alpha",
            input: { background: true, prompt: "Compute alpha", target: "alpha" },
            name: "agent",
          },
          {
            id: "bg-beta",
            input: { background: true, prompt: "Compute beta", target: "beta" },
            name: "agent",
          },
        ],
      },
      {
        toolCalls: [
          { id: "wait-alpha", input: { taskId: "bg-alpha" }, name: "task_wait" },
          { id: "wait-beta", input: { taskId: "bg-beta" }, name: "task_wait" },
        ],
      },
      "Combined alpha and beta.",
    ]);

    const parent = sessionMod.createCoreSession({
      agent: {
        instructions: "Coordinate alpha and beta.",
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          alpha: {
            description: "Alpha worker.",
            instructions: "Work on alpha.",
            model: makeWorkerModel("Alpha done"),
            modelContextWindowTokens: 128_000,
          },
          beta: {
            description: "Beta worker.",
            instructions: "Work on beta.",
            model: makeWorkerModel("Beta done"),
            modelContextWindowTokens: 128_000,
          },
        },
      },
      sessionId: "parallel-subagents-parent",
      storage: sessionMod.memory(),
    });

    try {
      const result = await parent.send("Run both workers concurrently");
      expect(result.status).toBe("idle");
      expect(result.settledTurn?.output).toBe("Combined alpha and beta.");
      expect(subagentBarrier.count()).toBe(2);
      expect(maxInFlight).toBe(2);
      const finalPrompt = JSON.stringify(parentModel.calls[2]?.prompt);
      expect(finalPrompt).toContain("Alpha done");
      expect(finalPrompt).toContain("Beta done");
    } finally {
      parent.close();
    }
  });

  it("overlaps concurrent sessions across HTTP waits and mid-stream chunks with strict state, host, and usage isolation", async () => {
    const traceState = stateMod.defineState<string[]>("browser-concurrency.trace", () => []);
    const step1Barrier = createBarrier(2);
    const step2Barrier = createBarrier(2);
    const chunkBarrier = createBarrier(2);
    let inFlight = 0;
    let maxInFlight = 0;
    const observerViolations: string[] = [];
    const observedSnapshots: Record<"A" | "B", string[][]> = { A: [], B: [] };
    const auxUsageBySession: Record<"A" | "B", number[]> = { A: [], B: [] };
    const seenAgents: Record<"A" | "B", string[]> = { A: [], B: [] };

    const makeSession = (label: "A" | "B", tokens: number) => {
      const model = createStreamingModel(async (callIndex) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await (callIndex === 1 ? step1Barrier : step2Barrier).arrive();
        } finally {
          inFlight -= 1;
        }
        if (callIndex === 1) {
          return streamFromChunks([
            {
              input: JSON.stringify({ tag: label }),
              toolCallId: `call-${label}`,
              toolName: "record_step",
              type: "tool-call",
            },
            {
              finishReason: { raw: "tool_calls", unified: "tool-calls" },
              type: "finish",
              usage: USAGE,
            },
          ]);
        }
        return new ReadableStream<LanguageModelV3StreamPart>({
          async start(controller) {
            controller.enqueue({ id: `final-${label}`, type: "text-start" });
            controller.enqueue({
              delta: `done-${label}-1 `,
              id: `final-${label}`,
              type: "text-delta",
            });
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              await chunkBarrier.arrive();
            } finally {
              inFlight -= 1;
            }
            controller.enqueue({ delta: `${label}-2`, id: `final-${label}`, type: "text-delta" });
            controller.enqueue({ id: `final-${label}`, type: "text-end" });
            controller.enqueue({
              finishReason: { raw: "stop", unified: "stop" },
              type: "finish",
              usage: USAGE,
            });
            controller.close();
          },
        });
      });

      return sessionMod.createCoreSession({
        agent: {
          harness: harnessMod.defineHarness([
            harnessMod.defineInternalHarness({
              call: async (_ctx, below) => {
                traceState.update((list) => [...list, `${label}:call-before`]);
                const result = await below();
                traceState.update((list) => [...list, `${label}:call-after`]);
                return result;
              },
            }),
            {
              context: async (_ctx, below) => {
                traceState.update((list) => [...list, `${label}:context`]);
                return await below();
              },
              instructions: async (_ctx, below) => {
                seenAgents[label]!.push(
                  coreHostMod.resolvedCoreHost().telemetry.packageUserAgent(),
                );
                await usageMod.recordUsage({ inputTokens: tokens, outputTokens: 1 });
                traceState.update((list) => [...list, `${label}:instructions`]);
                return await below();
              },
              next: async (_ctx, below) => {
                traceState.update((list) => [...list, `${label}:next-before`]);
                const decision = await below();
                traceState.update((list) => [...list, `${label}:next-after`]);
                return decision;
              },
              on: {
                "turn.settled"() {
                  const snapshot = [...traceState.get()];
                  observedSnapshots[label]!.push(snapshot);
                  if (snapshot.some((entry) => !entry.startsWith(`${label}:`))) {
                    observerViolations.push(
                      `${label} saw foreign trace: ${JSON.stringify(snapshot)}`,
                    );
                  }
                },
              },
              request: async (_ctx, below) => {
                traceState.update((list) => [...list, `${label}:request`]);
                return await below();
              },
            },
          ]),
          instructions: `Agent ${label}.`,
          model,
          modelContextWindowTokens: 128_000,
          tools: {
            record_step: toolMod.defineTool({
              description: "Record a trace step.",
              execute: async ({ tag }) => {
                traceState.update((list) => [...list, `${tag}:tool-start`]);
                await Promise.resolve();
                traceState.update((list) => [...list, `${tag}:tool-end`]);
                return { trace: [...traceState.get()] };
              },
              inputSchema: z.object({ tag: z.string() }),
            }),
          },
        },
        hostPorts: {
          telemetry: {
            packageUserAgent: () => `browser-${label}/1.0.0`,
            recordErrorOnActiveSpan: () => {},
          },
        },
        onEvent(publication) {
          const list = Array.isArray(publication) ? publication : [publication];
          for (const event of list) {
            if (event.type === "usage.recorded" && event.data.kind === "auxiliary") {
              auxUsageBySession[label]!.push(event.data.usage.inputTokens);
            }
          }
        },
        sessionId: `state-iso-${label}`,
        storage: sessionMod.memory(),
      });
    };

    const sessionA = makeSession("A", 11);
    const sessionB = makeSession("B", 22);

    try {
      const [resA, resB] = await Promise.all([sessionA.send("Run A"), sessionB.send("Run B")]);
      expect(resA.settledTurn?.output).toBe("done-A-1 A-2");
      expect(resB.settledTurn?.output).toBe("done-B-1 B-2");
      expect(step1Barrier.count()).toBe(2);
      expect(step2Barrier.count()).toBe(2);
      expect(chunkBarrier.count()).toBe(2);
      expect(maxInFlight).toBe(2);
      expect(observerViolations).toEqual([]);

      expect(auxUsageBySession.A.length).toBeGreaterThan(0);
      expect(auxUsageBySession.B.length).toBeGreaterThan(0);
      expect(auxUsageBySession.A.every((n) => n === 11)).toBe(true);
      expect(auxUsageBySession.B.every((n) => n === 22)).toBe(true);
      expect(seenAgents.A.length).toBeGreaterThan(0);
      expect(seenAgents.B.length).toBeGreaterThan(0);
      expect(seenAgents.A.every((ua) => ua === "browser-A/1.0.0")).toBe(true);
      expect(seenAgents.B.every((ua) => ua === "browser-B/1.0.0")).toBe(true);

      const recordA = await sessionA.runtime.getRecord("state-iso-A");
      const recordB = await sessionB.runtime.getRecord("state-iso-B");
      const traceA = recordA?.userState?.["browser-concurrency.trace"] as string[];
      const traceB = recordB?.userState?.["browser-concurrency.trace"] as string[];

      expect(traceA.length).toBeGreaterThanOrEqual(8);
      expect(traceB.length).toBeGreaterThanOrEqual(8);
      expect(traceA.every((entry) => entry.startsWith("A:"))).toBe(true);
      expect(traceB.every((entry) => entry.startsWith("B:"))).toBe(true);
      expect(traceA).toContain("A:instructions");
      expect(traceA).toContain("A:request");
      expect(traceA).toContain("A:call-before");
      expect(traceA).toContain("A:call-after");
      expect(traceA).toContain("A:next-before");
      expect(traceA).toContain("A:next-after");
      expect(traceA).toContain("A:tool-start");
      expect(traceA).toContain("A:tool-end");
      expect(traceB).toContain("B:tool-start");
      expect(traceB).toContain("B:tool-end");
      expect(observedSnapshots.A.length).toBeGreaterThan(0);
      expect(observedSnapshots.B.length).toBeGreaterThan(0);
    } finally {
      sessionA.close();
      sessionB.close();
    }
  });

  it("handles mid-stream abort while suspended without deadlocking sibling or subsequent sessions", async () => {
    const aChunkSent = Promise.withResolvers<void>();
    const bEntered = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const abortA = new AbortController();

    const modelA = createStreamingModel(async (_callIndex, options) => {
      return new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ id: "a1", type: "text-start" });
          controller.enqueue({ delta: "partial-", id: "a1", type: "text-delta" });
          aChunkSent.resolve();
          options.abortSignal?.addEventListener(
            "abort",
            () => {
              controller.error(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        },
      });
    });

    const modelB = createStreamingModel(async () => {
      bEntered.resolve();
      await releaseB.promise;
      return streamFromChunks(textChunks("b1", ["Sibling B finished."]));
    });

    const modelC = createStreamingModel(async () =>
      streamFromChunks(textChunks("c1", ["Follow-up C finished."])),
    );

    const sessionA = sessionMod.createCoreSession({
      agent: { instructions: "A.", model: modelA, modelContextWindowTokens: 128_000 },
      sessionId: "abort-A",
      storage: sessionMod.memory(),
    });
    const sessionB = sessionMod.createCoreSession({
      agent: { instructions: "B.", model: modelB, modelContextWindowTokens: 128_000 },
      sessionId: "abort-B",
      storage: sessionMod.memory(),
    });
    const sessionC = sessionMod.createCoreSession({
      agent: { instructions: "C.", model: modelC, modelContextWindowTokens: 128_000 },
      sessionId: "abort-C",
      storage: sessionMod.memory(),
    });

    try {
      const pA = sessionA.send("Start A", { abortSignal: abortA.signal });
      const pB = sessionB.send("Start B");

      await Promise.all([aChunkSent.promise, bEntered.promise]);
      abortA.abort();
      releaseB.resolve();

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA.cancelled).toBe(true);
      expect(resA.status).toBe("idle");
      expect(resB.status).toBe("idle");
      expect(resB.settledTurn?.output).toBe("Sibling B finished.");

      const resC = await sessionC.send("Start C");
      expect(resC.status).toBe("idle");
      expect(resC.settledTurn?.output).toBe("Follow-up C finished.");
    } finally {
      sessionA.close();
      sessionB.close();
      sessionC.close();
    }
  });

  it("handles mid-stream model errors while suspended even when a sibling holds the exclusive scope", async () => {
    const aChunkSent = Promise.withResolvers<void>();
    const bToolEntered = Promise.withResolvers<void>();
    const releaseBTool = Promise.withResolvers<void>();
    let failA!: (error: Error) => void;

    const modelA = createStreamingModel(async () => {
      return new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ id: "ae1", type: "text-start" });
          controller.enqueue({ delta: "before-fail", id: "ae1", type: "text-delta" });
          aChunkSent.resolve();
          failA = (error) => controller.error(error);
        },
      });
    });

    const modelB = createStreamingModel(async (callIndex) => {
      if (callIndex === 1) {
        return streamFromChunks([
          {
            input: "{}",
            toolCallId: "b-tool-1",
            toolName: "hold_lock",
            type: "tool-call",
          },
          {
            finishReason: { raw: "tool_calls", unified: "tool-calls" },
            type: "finish",
            usage: USAGE,
          },
        ]);
      }
      return streamFromChunks(textChunks("be2", ["Sibling B survived."]));
    });

    const modelC = createStreamingModel(async () =>
      streamFromChunks(textChunks("ce1", ["After-error C ok."])),
    );

    const loggingMod = await import("#context/logging.js");
    const telemetryErrorsA: string[] = [];
    const telemetryErrorsB: string[] = [];
    const seenByB = stateMod.defineState<string>("browser-concurrency.error-sibling", () => "init");
    const sessionA = sessionMod.createCoreSession({
      agent: { instructions: "A.", model: modelA, modelContextWindowTokens: 128_000 },
      hostPorts: {
        telemetry: {
          recordErrorOnActiveSpan: (message) => telemetryErrorsA.push(message),
        },
      },
      sessionId: "err-A",
      storage: sessionMod.memory(),
    });
    const sessionB = sessionMod.createCoreSession({
      agent: {
        instructions: "B.",
        model: modelB,
        modelContextWindowTokens: 128_000,
        tools: {
          hold_lock: toolMod.defineTool({
            description: "Hold the exclusive fallback scope while sibling errors.",
            execute: async () => {
              seenByB.update(() => "holding-B");
              bToolEntered.resolve();
              await releaseBTool.promise;
              return { state: seenByB.get() };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      hostPorts: {
        telemetry: {
          recordErrorOnActiveSpan: (message) => telemetryErrorsB.push(message),
        },
      },
      sessionId: "err-B",
      storage: sessionMod.memory(),
    });
    const sessionC = sessionMod.createCoreSession({
      agent: { instructions: "C.", model: modelC, modelContextWindowTokens: 128_000 },
      sessionId: "err-C",
      storage: sessionMod.memory(),
    });

    loggingMod.setLogRecordSubscriber(() => {});
    try {
      const pA = sessionA.send("Run failing A");
      const pB = sessionB.send("Run sibling B");

      await Promise.all([aChunkSent.promise, bToolEntered.promise]);
      failA(new Error("upstream 502"));
      await Promise.resolve();
      await Promise.resolve();
      releaseBTool.resolve();

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA.status).toBe("idle");
      expect(resA.settledTurn?.isError).toBe(true);
      expect(resB.status).toBe("idle");
      expect(resB.settledTurn?.output).toBe("Sibling B survived.");
      expect(telemetryErrorsA.length).toBeGreaterThan(0);
      expect(telemetryErrorsB).toEqual([]);
      const recordB = await sessionB.runtime.getRecord("err-B");
      expect(recordB?.userState?.["browser-concurrency.error-sibling"]).toBe("holding-B");

      const resC = await sessionC.send("Run follow-up C");
      expect(resC.status).toBe("idle");
      expect(resC.settledTurn?.output).toBe("After-error C ok.");
    } finally {
      loggingMod.setLogRecordSubscriber(undefined);
      sessionA.close();
      sessionB.close();
      sessionC.close();
    }
  });

  it("does not re-invoke emitFn in fallback mode after publish fails during cancellation", async () => {
    const interrupt = new AbortController();
    const publishError = new Error("cancelled during publish");
    let emitCalls = 0;

    async function* parts() {
      yield { id: "p1", text: "hello", type: "text-delta" as const };
      yield { id: "p1", text: " world", type: "text-delta" as const };
    }

    await expect(
      emissionMod.emitStreamContent(
        async () => {
          emitCalls += 1;
          if (emitCalls === 2) {
            interrupt.abort(publishError);
            throw publishError;
          }
        },
        { runId: "r1", sequence: 0, sessionStarted: true, stepIndex: 0, turnId: "t1" },
        parts(),
        {
          excludedActionToolNames: new Set(),
          interruptSignal: interrupt.signal,
          sessionCall: () => undefined,
          tools: { get: () => undefined } as never,
        },
      ),
    ).rejects.toThrow(publishError);

    expect(emitCalls).toBe(2);
  });
});
