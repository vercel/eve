import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { jsonSchema, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { HarnessEmitFn, HarnessSession } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createTestKernel, type TestKernelConfig } from "#testing/kernel.js";
import { captureLogRecords } from "#testing/log-records.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";
import type { ToolExecuteOptions } from "#tools/definition.js";

const FAILURE_EVENT_TYPES = ["step.failed", "turn.failed", "session.failed"] as const;

const createSession = (): HarnessSession => ({
  compaction: {},
  continuationToken: "http:integration-session",
  history: [],
  sessionId: "integration-session",
});

function createEventCollector(): { emit: HarnessEmitFn; events: SessionEvent[] } {
  const events: SessionEvent[] = [];
  return { emit: eachEvent(async (event) => void events.push(event)), events };
}

const createConfig = (
  model: LanguageModel,
  emit: HarnessEmitFn,
  overrides?: Partial<TestKernelConfig>,
): TestKernelConfig => ({
  agent: { model: { id: "integration-model" } },
  handleEvent: emit,
  resolveModel: vi.fn().mockResolvedValue(model),
  tools: new Map(),
  ...overrides,
});

const createHangingStreamModel = (onStreamStarted: () => void) =>
  new MockLanguageModelV4({
    modelId: "integration-model",
    provider: "eve-integration-mock",
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ id: "text-1", type: "text-start" });
          controller.enqueue({ delta: "Working on it", id: "text-1", type: "text-delta" });
          onStreamStarted();
        },
      }),
    }),
  });

describe("tool loop cancellation (real AI SDK)", () => {
  it("aborting mid-stream settles with the canonical cancellation and no failure events", async () => {
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError();
    const model = createHangingStreamModel(() => abortController.abort(cancellation));
    const { emit, events } = createEventCollector();
    const runStep = createTestKernel(
      createConfig(model, emit, { abortSignal: abortController.signal }),
    );

    await expect(runStep(createSession(), { message: "Do a lot of work" })).rejects.toBe(
      cancellation,
    );
    const eventTypes = events.map((event) => event.type);
    for (const failureType of FAILURE_EVENT_TYPES) expect(eventTypes).not.toContain(failureType);
  });

  it("neither fails nor retries the model call a cancellation cuts short", async () => {
    const abortController = new AbortController();
    const model = new MockLanguageModelV4({
      modelId: "integration-model",
      provider: "eve-integration-mock",
      doStream: async () => {
        abortController.abort();
        throw abortController.signal.reason;
      },
    });
    const { emit, events } = createEventCollector();
    const runStep = createTestKernel(
      createConfig(model, emit, { abortSignal: abortController.signal }),
    );

    await expect(
      runStep(createSession(), { message: "Summarize Alice's notes." }),
    ).rejects.toBeInstanceOf(TurnCancelledError);

    expect(events.filter((event) => event.type === "model.started")).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.type === "model.retried" ||
          (event.type === "model.settled" && event.data.outcome === "failed"),
      ),
    ).toEqual([]);
  });

  it("propagates a model resolver cancellation raised before the signal aborts", async () => {
    const logs = captureLogRecords();
    const cancellation = new TurnCancelledError();
    const { emit, events } = createEventCollector();
    const runStep = createTestKernel(
      createConfig(new MockLanguageModelV4(), emit, {
        abortSignal: new AbortController().signal,
        resolveModel: vi.fn().mockRejectedValue(cancellation),
      }),
    );

    await expect(runStep(createSession(), { message: "Hi" })).rejects.toBe(cancellation);
    expect(events.map((event) => event.type)).not.toContain("session.ended");
    expect(logs.records).not.toContainEqual(
      expect.objectContaining({ message: "model selection failed terminally" }),
    );
  });

  it("fails the session when the model resolver throws an ordinary error", async () => {
    const { emit, events } = createEventCollector();
    const runStep = createTestKernel(
      createConfig(new MockLanguageModelV4(), emit, {
        abortSignal: new AbortController().signal,
        resolveModel: vi.fn().mockRejectedValue(new Error("No provider for integration-model.")),
      }),
    );

    await runStep(createSession(), { message: "Hi" });

    expect(events).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({ code: "MODEL_SELECTION_FAILED" }),
          outcome: "failed",
        }),
        type: "session.ended",
      }),
    );
  });

  it("forwards a live signal to executing tools and discards the straggler result", async () => {
    const logs = captureLogRecords();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError();
    let toolSignal: AbortSignal | undefined;
    let toolSignalAborted = false;

    const doStream = vi.fn(async () =>
      toolCallStreamResult({ input: "{}", toolCallId: "call-wait-1", toolName: "wait_for_cancel" }),
    );
    const model = new MockLanguageModelV4({
      modelId: "integration-model",
      provider: "eve-integration-mock",
      doStream,
    });
    const tools: TestKernelConfig["tools"] = new Map([
      [
        "wait_for_cancel",
        {
          description: "Waits until the turn is cancelled.",
          execute: (_input: unknown, options?: ToolExecuteOptions) => {
            toolSignal = options?.abortSignal;
            return new Promise((_resolve, reject) => {
              options?.abortSignal?.addEventListener(
                "abort",
                () => {
                  toolSignalAborted = true;
                  reject(options.abortSignal?.reason);
                },
                { once: true },
              );
              abortController.abort(cancellation);
            });
          },
          inputSchema: jsonSchema({ type: "object" }),
          name: "wait_for_cancel",
        },
      ],
    ]);

    const { emit, events } = createEventCollector();
    const runStep = createTestKernel(
      createConfig(model, emit, { abortSignal: abortController.signal, tools }),
    );

    await expect(runStep(createSession(), { message: "wait for cancel" })).rejects.toBe(
      cancellation,
    );

    expect(doStream).toHaveBeenCalledTimes(1);
    expect(toolSignal).toBeInstanceOf(AbortSignal);
    expect(toolSignalAborted).toBe(true);
    const eventTypes = events.map((event) => event.type);
    for (const failureType of FAILURE_EVENT_TYPES) expect(eventTypes).not.toContain(failureType);
    expect(logs.records).not.toContainEqual(
      expect.objectContaining({ message: "tool execution failed" }),
    );
  });

  it("leaves behavior unchanged when the signal never aborts", async () => {
    const buildModel = () =>
      new MockLanguageModelV4({
        modelId: "integration-model",
        provider: "eve-integration-mock",
        doStream: async () => textStreamResult("All done."),
      });

    const inert = createEventCollector();
    const inertResult = await createTestKernel(
      createConfig(buildModel(), inert.emit, { abortSignal: new AbortController().signal }),
    )(createSession(), { message: "Hi" });

    const bare = createEventCollector();
    const bareResult = await createTestKernel(createConfig(buildModel(), bare.emit))(
      createSession(),
      { message: "Hi" },
    );

    expect(inertResult.outcome).toEqual(bareResult.outcome);
    expect(inert.events.map((event) => event.type)).toEqual(bare.events.map((event) => event.type));
  });
});
