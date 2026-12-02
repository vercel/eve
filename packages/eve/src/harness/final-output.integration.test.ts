// @linux-only: structured output turn retry
import { jsonSchema, type LanguageModel } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createTestKernel } from "#internal/testing/kernel.js";
import { eachEvent } from "#internal/testing/session-machine.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";

const usage = {
  inputTokens: {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: 1,
    total: 1,
  },
  outputTokens: {
    reasoning: undefined,
    text: 1,
    total: 1,
  },
};

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function scriptedStreams(responses: readonly (readonly StreamPart[])[]) {
  const queue = [...responses];
  return async () => {
    const parts = queue.shift();
    if (parts === undefined) throw new Error("No scripted response left.");
    return { stream: convertArrayToReadableStream([...parts]) };
  };
}

function proseStep(text: string, finishReason: "length" | "stop" = "stop"): readonly StreamPart[] {
  return [
    { id: "reply", type: "text-start" },
    { delta: text, id: "reply", type: "text-delta" },
    { id: "reply", type: "text-end" },
    { finishReason: { raw: undefined, unified: finishReason }, type: "finish", usage },
  ];
}

function toolCallStep(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): readonly StreamPart[] {
  return [
    { input: JSON.stringify(input), toolCallId, toolName, type: "tool-call" },
    { finishReason: { raw: undefined, unified: "tool-calls" }, type: "finish", usage },
  ];
}

const summarySchema = {
  additionalProperties: false,
  properties: {
    count: { type: "number" },
    title: { type: "string" },
  },
  required: ["title", "count"],
  type: "object",
} as const;

async function runTurn(
  runStep: ReturnType<typeof createTestKernel>,
  session: HarnessSession,
  input: HarnessStepInput,
): Promise<StepResult> {
  let step = await runStep(session, input);
  while (typeof step.next === "function") {
    step = await step.next(step.session);
  }
  return step;
}

describe("outputSchema missing eve__reply retry", () => {
  it("retries when a step ends in prose and settles with the structured reply", async () => {
    const model = new MockLanguageModelV4({
      doStream: scriptedStreams([
        proseStep("Opened the PR and finished the work."),
        toolCallStep("reply-1", REPLY_TOOL_NAME, { count: 1, title: "Done" }),
      ]),
      modelId: "output-schema-prose-model",
      provider: "eve-integration-mock",
    });
    const events: SessionEvent[] = [];
    const runStep = createTestKernel({
      agent: { model: { id: "output-schema-prose-model" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map(),
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:output-schema-prose",
      history: [],
      outputSchema: summarySchema,
      sessionId: "output-schema-prose",
    };

    const settled = await runTurn(runStep, session, { message: "Finish the task." });

    expect(model.doStreamCalls).toHaveLength(2);
    expect(settled.next).toBeNull();
    expect(settled.settledTurn).toEqual({ output: { count: 1, title: "Done" } });
    expect(settled.session.outputSchema).toBeUndefined();
    const retryPrompt = model.doStreamCalls[1]?.prompt ?? [];
    expect(
      retryPrompt.some(
        (message) =>
          message.role === "user" &&
          message.content.some(
            (part) => part.type === "text" && part.text.includes(REPLY_TOOL_NAME),
          ),
      ),
    ).toBe(true);
    const turnSettled = events.find((event) => event.type === "turn.settled");
    expect(turnSettled).toMatchObject({
      data: {
        outcome: "completed",
        reply: ["run_1.result"],
        turnId: "turn_0",
      },
      type: "turn.settled",
    });
  });

  it("fails with OUTPUT_SCHEMA_NOT_FULFILLED after bounded retries and resets on the next turn", async () => {
    const checkStatus = vi.fn(async () => ({ ok: true }));
    const model = new MockLanguageModelV4({
      doStream: scriptedStreams([
        proseStep("First prose attempt."),
        toolCallStep("check-1", "check_status", {}),
        proseStep("Second prose attempt after tool call."),
        proseStep("Third prose attempt after second nudge."),
        proseStep("Next turn prose attempt."),
        toolCallStep("reply-2", REPLY_TOOL_NAME, { count: 2, title: "Recovered" }),
      ]),
      modelId: "output-schema-cap-model",
      provider: "eve-integration-mock",
    });
    const events: SessionEvent[] = [];
    const runStep = createTestKernel({
      agent: { model: { id: "output-schema-cap-model" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map([
        [
          "check_status",
          {
            description: "Check task status.",
            execute: checkStatus,
            inputSchema: jsonSchema({ type: "object" }),
            name: "check_status",
          },
        ],
      ]),
    });
    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "http:output-schema-cap",
      history: [],
      outputSchema: summarySchema,
      sessionId: "output-schema-cap",
    };

    const firstTurn = await runTurn(runStep, initialSession, { message: "Run turn 1." });

    expect(checkStatus).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(4);
    expect(firstTurn.next).toBeNull();
    expect(firstTurn.settledTurn).toEqual({
      isError: true,
      output: "The agent could not produce a result matching the requested schema.",
    });
    expect(firstTurn.session.outputSchema).toBeUndefined();
    const settledTurns = events.filter((event) => event.type === "turn.settled");
    expect(settledTurns).toHaveLength(1);
    expect(settledTurns[0]).toMatchObject({
      data: {
        error: { code: "OUTPUT_SCHEMA_NOT_FULFILLED" },
        outcome: "failed",
        turnId: "turn_0",
      },
    });

    const secondTurn = await runTurn(
      runStep,
      { ...firstTurn.session, outputSchema: summarySchema },
      { message: "Run turn 2." },
    );

    expect(model.doStreamCalls).toHaveLength(6);
    expect(secondTurn.next).toBeNull();
    expect(secondTurn.settledTurn).toEqual({ output: { count: 2, title: "Recovered" } });
    expect(secondTurn.session.outputSchema).toBeUndefined();
    const allSettledTurns = events.filter((event) => event.type === "turn.settled");
    expect(allSettledTurns).toHaveLength(2);
    expect(allSettledTurns[1]).toMatchObject({
      data: {
        outcome: "completed",
        turnId: "turn_1",
      },
    });
  });

  it("does not add missing-reply retries after length continuations are exhausted", async () => {
    const model = new MockLanguageModelV4({
      doStream: scriptedStreams([
        proseStep("Part 1", "length"),
        proseStep("Part 2", "length"),
        proseStep("Part 3", "length"),
        proseStep("Part 4", "length"),
      ]),
      modelId: "output-schema-length-model",
      provider: "eve-integration-mock",
    });
    const runStep = createTestKernel({
      agent: { model: { id: "output-schema-length-model" } },
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map(),
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:output-schema-length",
      history: [],
      outputSchema: summarySchema,
      sessionId: "output-schema-length",
    };

    const settled = await runTurn(runStep, session, { message: "Write a huge summary." });

    expect(model.doStreamCalls).toHaveLength(4);
    expect(settled.next).toBeNull();
    expect(settled.settledTurn).toEqual({
      isError: true,
      output: "The agent could not produce a result matching the requested schema.",
    });
  });
});
