import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { defineTool } from "#embed/bare-core-agent.js";
import { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { createBareCoreTestSession } from "#testing/bare-core-session.js";
import { captureLogRecords } from "#testing/log-records.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineJsonSchema } from "#tools/schema.js";

const FAILURE_EVENT_TYPES = ["step.failed", "turn.failed", "session.failed"] as const;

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

async function runProbe(options: {
  readonly abortSignal?: AbortSignal;
  readonly harness?: Harness;
  readonly message?: string;
  readonly model?: string | MockLanguageModelV4;
  readonly resolveModel?: Parameters<typeof createBareCoreTestSession>[0]["resolveModel"];
  readonly tools?: Parameters<typeof createBareCoreTestSession>[0]["tools"];
}) {
  const session = createBareCoreTestSession({
    ...(options.harness !== undefined && { harness: options.harness }),
    model:
      options.model ??
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("All done."),
        modelId: "integration-model",
        provider: "eve-integration-mock",
      }),
    ...(options.resolveModel !== undefined && { resolveModel: options.resolveModel }),
    ...(options.tools !== undefined && { tools: options.tools }),
  });
  const result = await session.send(options.message ?? "Hi", {
    ...(options.abortSignal !== undefined && { abortSignal: options.abortSignal }),
  });
  const events = await session.events();
  return { events, result };
}

describe("tool loop cancellation (real AI SDK)", () => {
  it("aborting mid-stream settles with the canonical cancellation and no failure events", async () => {
    const abort = new AbortController();
    const cancellation = new TurnCancelledError();
    const { events, result } = await runProbe({
      abortSignal: abort.signal,
      message: "Do a lot of work",
      model: createHangingStreamModel(() => abort.abort(cancellation)),
    });

    expect(result.cancelled).toBe(true);
    const eventTypes = events.map((event) => event.type);
    for (const failureType of FAILURE_EVENT_TYPES) expect(eventTypes).not.toContain(failureType);
  });

  it("neither fails nor retries the model call a cancellation cuts short", async () => {
    const abort = new AbortController();
    let attempts = 0;
    const { events, result } = await runProbe({
      abortSignal: abort.signal,
      harness: defineHarness({
        extends: false,
        use: [defaultRecoveryHarness],
        call: async (_ctx, below) => {
          attempts++;
          return await below();
        },
      }),
      message: "Summarize Alice's notes.",
      model: new MockLanguageModelV4({
        modelId: "integration-model",
        provider: "eve-integration-mock",
        doStream: async () => {
          abort.abort();
          throw abort.signal.reason;
        },
      }),
    });

    expect(result.cancelled).toBe(true);
    expect(attempts).toBe(1);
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
    const { events, result } = await runProbe({
      abortSignal: new AbortController().signal,
      model: "integration-model",
      resolveModel: async () => {
        throw cancellation;
      },
    });

    expect(result.cancelled).toBe(true);
    expect(events.map((event) => event.type)).not.toContain("session.ended");
    expect(logs.records).not.toContainEqual(
      expect.objectContaining({ message: "model selection failed terminally" }),
    );
  });

  it("fails the session when the model resolver throws an ordinary error", async () => {
    const { events } = await runProbe({
      abortSignal: new AbortController().signal,
      model: "integration-model",
      resolveModel: async () => {
        throw new Error("No provider for integration-model.");
      },
    });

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
    const abort = new AbortController();
    const cancellation = new TurnCancelledError();
    let toolSignal: AbortSignal | undefined;
    let toolSignalAborted = false;

    const doStream = vi.fn(async () =>
      toolCallStreamResult({ input: "{}", toolCallId: "call-wait-1", toolName: "wait_for_cancel" }),
    );
    const { events, result } = await runProbe({
      abortSignal: abort.signal,
      message: "wait for cancel",
      model: new MockLanguageModelV4({
        doStream,
        modelId: "integration-model",
        provider: "eve-integration-mock",
      }),
      tools: {
        wait_for_cancel: defineTool({
          description: "Waits until the turn is cancelled.",
          execute: (_input, ctx) => {
            toolSignal = ctx.abortSignal;
            return new Promise((_resolve, reject) => {
              ctx.abortSignal?.addEventListener(
                "abort",
                () => {
                  toolSignalAborted = true;
                  reject(ctx.abortSignal?.reason);
                },
                { once: true },
              );
              abort.abort(cancellation);
            });
          },
          inputSchema: defineJsonSchema({ type: "object" }),
        }),
      },
    });

    expect(result.cancelled).toBe(true);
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
    const inert = await runProbe({ abortSignal: new AbortController().signal });
    const bare = await runProbe({});

    expect(inert.result.status).toBe(bare.result.status);
    expect(inert.events.map((event) => event.type)).toEqual(bare.events.map((event) => event.type));
  });
});
