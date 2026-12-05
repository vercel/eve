import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { jsonSchema, type LanguageModel, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { conversationOf } from "#client/conversation.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { requestAuthorization } from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { suspendedSteps } from "#harness/session-machine/view.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { HarnessSession } from "#harness/types.js";
import { stampTestEvent } from "#internal/testing/events.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { textReply } from "#internal/testing/openai-responses.js";
import { eachEvent } from "#internal/testing/session-machine.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { canPromoteToTask, promoteToTask } from "#tools/task-handoff.js";
import { recordUsage } from "#harness/usage-sink.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function controlledStream() {
  let controller!: ReadableStreamDefaultController<StreamPart>;
  const stream = new ReadableStream<StreamPart>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    close: () => controller.close(),
    enqueue: (part: StreamPart) => controller.enqueue(part),
    result: { stream } satisfies StreamResult,
  };
}

function streamOf(parts: readonly StreamPart[]): StreamResult {
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

const finish = (
  unified: "content-filter" | "length" | "other" | "stop" | "tool-calls",
): StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage,
});

const replyStream = (text: string): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { id: "t", type: "text-start" },
    { delta: text, id: "t", type: "text-delta" },
    { id: "t", type: "text-end" },
    finish("stop"),
  ]);

function session(id: string): HarnessSession {
  return {
    compaction: {},
    continuationToken: `http:${id}`,
    history: [],
    sessionId: id,
  };
}

function toolResultOrder(messages: readonly ModelMessage[]): string[] {
  const toolMessage = messages.findLast((message) => message.role === "tool");
  if (toolMessage === undefined || !Array.isArray(toolMessage.content)) return [];
  return toolMessage.content.flatMap((part) =>
    part.type === "tool-result" ? [part.toolCallId] : [],
  );
}

describe("eager inline tool execution with carried-forward history (real AI SDK)", () => {
  it("runs auto-approved inline tools as each tool-call arrives before the stream ends", async () => {
    const stream = controlledStream();
    const settledGates = [deferred(), deferred(), deferred()];
    const events: SessionEvent[] = [];
    const timeline: string[] = [];

    const readSlack: HarnessToolDefinition = {
      description: "Reads a Slack conversation.",
      execute: async (input: { readonly channel: string }) => {
        timeline.push(`exec:${input.channel}`);
        return { channel: input.channel, messages: ["hello"] };
      },
      inputSchema: jsonSchema({
        properties: { channel: { type: "string" } },
        required: ["channel"],
        type: "object",
      }),
      name: "read_slack_conversation",
    };

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Summarized all three channels."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled") {
          timeline.push(`settled:${event.data.callId}`);
          if (event.data.callId === "call_1") settledGates[0]!.resolve();
          if (event.data.callId === "call_2") settledGates[1]!.resolve();
          if (event.data.callId === "call_3") settledGates[2]!.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([[readSlack.name, readSlack]]),
    });

    const stepPromise = runStep(session("eager-multi"), { message: "Check three channels." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ channel: "C1" }),
      toolCallId: "call_1",
      toolName: "read_slack_conversation",
      type: "tool-call",
    });
    await settledGates[0]!.promise;

    stream.enqueue({
      input: JSON.stringify({ channel: "C2" }),
      toolCallId: "call_2",
      toolName: "read_slack_conversation",
      type: "tool-call",
    });
    await settledGates[1]!.promise;

    stream.enqueue({
      input: JSON.stringify({ channel: "C3" }),
      toolCallId: "call_3",
      toolName: "read_slack_conversation",
      type: "tool-call",
    });
    await settledGates[2]!.promise;

    timeline.push("stream:finish");
    stream.enqueue(finish("tool-calls"));
    stream.close();

    const firstStep = await stepPromise;
    expect(timeline).toEqual([
      "exec:C1",
      "settled:call_1",
      "exec:C2",
      "settled:call_2",
      "exec:C3",
      "settled:call_3",
      "stream:finish",
    ]);

    for (const callId of ["call_1", "call_2", "call_3"]) {
      const lifecycle = events
        .filter(
          (event) =>
            (event.type === "call.requested" ||
              event.type === "call.started" ||
              event.type === "call.settled") &&
            event.data.callId === callId,
        )
        .map((event) => event.type);
      expect(lifecycle).toEqual(["call.requested", "call.started", "call.settled"]);
    }
    const modelSettledIndex = events.findIndex((event) => event.type === "model.settled");
    const lastCallSettledIndex = events.findLastIndex((event) => event.type === "call.settled");
    expect(lastCallSettledIndex).toBeLessThan(modelSettledIndex);
    expect(toolResultOrder(firstStep.session.history)).toEqual(["call_1", "call_2", "call_3"]);
  });

  it("runs promotesToTask tools eagerly while deferring endsTurn tools and preserving result order", async () => {
    const stream = controlledStream();
    const normalDone = deferred();
    const promotableDone = deferred();
    const timeline: string[] = [];

    const normalTool: HarnessToolDefinition = {
      description: "Normal inline tool.",
      execute: async () => {
        timeline.push("exec:normal");
        return "normal-ok";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "normal_tool",
    };
    const endsTurnTool: HarnessToolDefinition = {
      description: "Ends turn tool.",
      endsTurn: true,
      execute: async () => {
        timeline.push("exec:ends_turn");
        return "done";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "ends_turn_tool",
    };
    const promotableTool: HarnessToolDefinition = {
      description: "Promotable tool.",
      execute: async () => {
        timeline.push("exec:promotable");
        return "promoted-ok";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "promotable_tool",
      promotesToTask: true,
    };

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_normal") {
          normalDone.resolve();
        }
        if (event.type === "call.settled" && event.data.callId === "call_promotable") {
          promotableDone.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [normalTool.name, normalTool],
        [endsTurnTool.name, endsTurnTool],
        [promotableTool.name, promotableTool],
      ]),
    });

    const stepPromise = runStep(session("eager-exclusions"), { message: "Run three tools." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_ends",
      toolName: "ends_turn_tool",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_promotable",
      toolName: "promotable_tool",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_normal",
      toolName: "normal_tool",
      type: "tool-call",
    });
    await Promise.all([promotableDone.promise, normalDone.promise]);

    expect(new Set(timeline)).toEqual(new Set(["exec:promotable", "exec:normal"]));

    timeline.push("stream:finish");
    stream.enqueue(finish("tool-calls"));
    stream.close();

    const step = await stepPromise;
    expect(timeline.slice(2)).toEqual(["stream:finish", "exec:ends_turn"]);
    expect(toolResultOrder(step.session.history)).toEqual([
      "call_ends",
      "call_promotable",
      "call_normal",
    ]);
  });

  it("respects approval policies without double-evaluating", async () => {
    const stream = controlledStream();
    const approvedDone = deferred();
    const askPolicy = vi.fn(() => "user-approval" as const);
    const denyPolicy = vi.fn(() => ({ reason: "Blocked by policy", type: "denied" as const }));
    const allowPolicy = vi.fn(() => "approved" as const);
    const executed: string[] = [];

    const makeTool = (
      name: string,
      approval: HarnessToolDefinition["approval"],
    ): HarnessToolDefinition => ({
      approval,
      description: name,
      execute: async () => {
        executed.push(name);
        return `${name}-ok`;
      },
      inputSchema: jsonSchema({ type: "object" }),
      name,
    });

    const events: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-approval",
      turn: { id: "turn_0", sequence: 0 },
    });
    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      capabilities: { requestInput: true },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled" && event.data.callId === "call_allow") {
          approvedDone.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        ["ask_tool", makeTool("ask_tool", askPolicy)],
        ["deny_tool", makeTool("deny_tool", denyPolicy)],
        ["allow_tool", makeTool("allow_tool", allowPolicy)],
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-approval"), { message: "Check three gated calls." }),
    );

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_ask",
      toolName: "ask_tool",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_deny",
      toolName: "deny_tool",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_allow",
      toolName: "allow_tool",
      type: "tool-call",
    });
    await approvedDone.promise;

    expect(executed).toEqual(["allow_tool"]);
    expect(events.some((e) => e.type === "call.settled" && e.data.callId === "call_deny")).toBe(
      false,
    );

    stream.enqueue(finish("tool-calls"));
    stream.close();

    await stepPromise;
    expect(executed).toEqual(["allow_tool"]);
    expect(askPolicy).toHaveBeenCalledTimes(1);
    expect(denyPolicy).toHaveBeenCalledTimes(1);
    expect(allowPolicy).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ callId: "call_deny", outcome: "rejected" }),
        type: "call.settled",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ subject: { callId: "call_ask" } }),
        type: "interaction.opened",
      }),
    );
  });

  it("hands off in-flight streaming eager tools cleanly across orderedEmitter close", async () => {
    const stream = controlledStream();
    const firstChunkEmitted = deferred();
    const releaseTool = deferred();
    const events: SessionEvent[] = [];

    const streamingTool: HarnessToolDefinition = {
      description: "Streams progress while running.",
      async *execute() {
        yield { step: "started-during-stream" };
        await releaseTool.promise;
        yield { step: "finished-after-stream" };
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "stream_tool",
    };

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.progress" && event.data.callId === "call_stream") {
          firstChunkEmitted.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([[streamingTool.name, streamingTool]]),
    });

    const stepPromise = runStep(session("eager-handoff"), { message: "Stream tool." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_stream",
      toolName: "stream_tool",
      type: "tool-call",
    });
    await firstChunkEmitted.promise;

    stream.enqueue(finish("tool-calls"));
    stream.close();

    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseTool.resolve();

    await stepPromise;

    const callEvents = events
      .filter(
        (event) =>
          event.type === "model.settled" ||
          ((event.type === "call.requested" ||
            event.type === "call.started" ||
            event.type === "call.progress" ||
            event.type === "call.settled") &&
            event.data.callId === "call_stream"),
      )
      .map((event) => event.type);
    expect(callEvents).toEqual([
      "call.requested",
      "call.started",
      "call.progress",
      "call.progress",
      "call.settled",
      "model.settled",
    ]);
  });

  it("waits out in-flight calls on mid-stream error and carries results in emission order into retry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const stream = controlledStream();
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const secondSettled = deferred();
    let firstAborted = false;
    const events: SessionEvent[] = [];

    const postMessage = vi.fn(
      async (input: { readonly id: string }, options: { readonly abortSignal?: AbortSignal }) => {
        if (input.id === "first") {
          firstStarted.resolve();
          options.abortSignal?.addEventListener("abort", () => {
            firstAborted = true;
          });
          await releaseFirst.promise;
          return { posted: "first" };
        }
        return { posted: "second" };
      },
    );

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Both already posted."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled" && event.data.callId === "call_2") {
          secondSettled.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "post_message",
          {
            description: "Posts a message.",
            execute: postMessage,
            inputSchema: jsonSchema({
              properties: { id: { type: "string" } },
              required: ["id"],
              type: "object",
            }),
            name: "post_message",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-carry-retry"), { message: "Post two updates." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ id: "first" }),
      toolCallId: "call_1",
      toolName: "post_message",
      type: "tool-call",
    });
    stream.enqueue({
      input: JSON.stringify({ id: "second" }),
      toolCallId: "call_2",
      toolName: "post_message",
      type: "tool-call",
    });
    await Promise.all([firstStarted.promise, secondSettled.promise]);

    stream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    stream.close();

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(firstAborted).toBe(false);
    releaseFirst.resolve();

    const step = await stepPromise;
    expect(step.next).toBeNull();
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(doStream).toHaveBeenCalledTimes(2);

    const retryPrompt = doStream.mock.calls[1]?.[0]?.prompt ?? [];
    const carriedAssistant = retryPrompt.find(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "tool-call" && part.toolCallId === "call_1"),
    );
    const carriedTool = retryPrompt.find(
      (message) =>
        message.role === "tool" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "tool-result" && part.toolCallId === "call_1"),
    );
    expect(carriedAssistant).toBeDefined();
    expect(carriedTool).toBeDefined();
    expect(
      (carriedAssistant!.content as { readonly toolCallId: string }[]).map((p) => p.toolCallId),
    ).toEqual(["call_1", "call_2"]);
    expect(
      (carriedTool!.content as { readonly toolCallId: string }[]).map((p) => p.toolCallId),
    ).toEqual(["call_1", "call_2"]);

    const modelSettled = events.filter((e) => e.type === "model.settled");
    expect(
      modelSettled.map((e) => ({
        hasError: e.data.error !== undefined,
        outcome: e.data.outcome,
        runId: e.data.runId,
      })),
    ).toEqual([
      { hasError: true, outcome: "interrupted", runId: "run_0" },
      { hasError: false, outcome: "completed", runId: "run_1" },
    ]);
    const call1Settled = events.filter(
      (e): e is Extract<SessionEvent, { type: "call.settled" }> =>
        e.type === "call.settled" && e.data.callId === "call_1",
    );
    expect(call1Settled).toHaveLength(1);
    expect(call1Settled[0]?.data.outcome).toBe("completed");

    const projected = conversationOf(events.map((event, index) => stampTestEvent(event, index)));
    const toolParts = projected.messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool");
    expect(toolParts.map((part) => part.callId)).toEqual(["call_1", "call_2"]);
  });

  it("persists carried-forward eager work on session history when a step fails terminally", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = controlledStream();
    const callSettled = deferred();

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_write") {
          callSettled.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "charge_card",
          {
            description: "Charges a card.",
            execute: async () => ({ receipt: "rcpt_123" }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "charge_card",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-fail-persist"), { message: "Charge card." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_write",
      toolName: "charge_card",
      type: "tool-call",
    });
    await callSettled.promise;

    stream.enqueue(finish("content-filter"));
    stream.close();

    const step = await stepPromise;
    expect(step.settledTurn?.isError).toBe(true);
    expect(toolResultOrder(step.session.history)).toEqual(["call_write"]);
  });

  it("preserves original catalog route names when carrying deferred tool calls across retry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const stream = controlledStream();
    const callSettled = deferred();
    const execute = vi.fn(async (input: { readonly id: string }) => ({ ok: input.id }));

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Deferred call completed."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_deferred") {
          callSettled.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "deferred_write",
          {
            deferred: true,
            description: "Deferred write tool.",
            execute,
            inputSchema: jsonSchema({
              properties: { id: { type: "string" } },
              required: ["id"],
              type: "object",
            }),
            name: "deferred_write",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-deferred-carry"), {
      message: "Run deferred write.",
    });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ input: { id: "item-1" }, name: "deferred_write" }),
      toolCallId: "call_deferred",
      toolName: CALL_TOOL_NAME,
      type: "tool-call",
    });
    await callSettled.promise;

    stream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    stream.close();

    await stepPromise;
    expect(execute).toHaveBeenCalledTimes(1);
    const retryPrompt = doStream.mock.calls[1]?.[0]?.prompt ?? [];
    expect(retryPrompt).toContainEqual(
      expect.objectContaining({
        content: [
          expect.objectContaining({
            input: { input: { id: "item-1" }, name: "deferred_write" },
            toolCallId: "call_deferred",
            toolName: CALL_TOOL_NAME,
            type: "tool-call",
          }),
        ],
        role: "assistant",
      }),
    );
    expect(retryPrompt).toContainEqual(
      expect.objectContaining({
        content: [
          expect.objectContaining({
            toolCallId: "call_deferred",
            toolName: CALL_TOOL_NAME,
            type: "tool-result",
          }),
        ],
        role: "tool",
      }),
    );
  });

  it("blocks retrying a failed attempt when an eager call returned an authorization signal", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = controlledStream();
    const authReturned = deferred();
    const execute = vi.fn(async () => {
      authReturned.resolve();
      return requestAuthorization([
        {
          challenge: { url: "https://auth.example/start" },
          hookUrl: "https://agent.example/hook",
          name: "slack",
        },
      ]);
    });

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Should never retry."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "auth_tool",
          {
            description: "Requires sign-in.",
            execute,
            inputSchema: jsonSchema({ type: "object" }),
            name: "auth_tool",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-signin-no-retry"), { message: "Run auth tool." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_auth",
      toolName: "auth_tool",
      type: "tool-call",
    });
    await authReturned.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));

    stream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    stream.close();

    const step = await stepPromise;
    expect(step.settledTurn?.isError).toBe(true);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("cancels in-flight eager calls on turn cancellation without failure events", async () => {
    const stream = controlledStream();
    const execStarted = deferred();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("User cancelled");
    let toolAborted = false;
    const events: SessionEvent[] = [];

    const runStep = createTestKernel({
      eagerToolExecution: true,
      abortSignal: abortController.signal,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "slow_tool",
          {
            description: "Slow tool.",
            execute: async (_input, options) => {
              execStarted.resolve();
              await new Promise<void>((resolve) => {
                options.abortSignal?.addEventListener(
                  "abort",
                  () => {
                    toolAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              return "cancelled";
            },
            inputSchema: jsonSchema({ type: "object" }),
            name: "slow_tool",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-cancel"), { message: "Run slow tool." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_cancel",
      toolName: "slow_tool",
      type: "tool-call",
    });
    await execStarted.promise;

    abortController.abort(cancellation);
    await expect(stepPromise).rejects.toBe(cancellation);
    expect(toolAborted).toBe(true);
    expect(events.some((e) => e.type === "turn.settled" && e.data.outcome === "failed")).toBe(
      false,
    );
  });

  it("rethrows SessionStreamWriteError from eager execution without retrying", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = controlledStream();
    const doStream = vi.fn<MockLanguageModelV3["doStream"]>().mockResolvedValueOnce(stream.result);
    let dead = false;
    let writesAfterDeath = 0;

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (dead) {
          writesAfterDeath += 1;
          throw new SessionStreamWriteError(new Error("stream dead"));
        }
        if (event.type === "call.started" && event.data.callId === "call_dead") {
          dead = true;
          throw new SessionStreamWriteError(new Error("HTTP 503"));
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "lookup",
          {
            description: "Lookup.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "lookup",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-dead-stream"), { message: "Lookup." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_dead",
      toolName: "lookup",
      type: "tool-call",
    });

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(writesAfterDeath).toBe(0);
  });

  it("does not hang cancellation when an eager approval policy ignores abortSignal", async () => {
    const stream = controlledStream();
    const policyEntered = deferred();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("Cancelled during approval");
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-uncooperative-approval",
      turn: { id: "turn_0", sequence: 0 },
    });

    const runStep = createTestKernel({
      eagerToolExecution: true,
      abortSignal: abortController.signal,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "gated_tool",
          {
            approval: () => {
              policyEntered.resolve();
              return new Promise(() => {});
            },
            description: "Gated tool.",
            execute: async () => "never",
            inputSchema: jsonSchema({ type: "object" }),
            name: "gated_tool",
          },
        ],
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-uncooperative-approval"), { message: "Check gated tool." }),
    );

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_gate",
      toolName: "gated_tool",
      type: "tool-call",
    });
    await policyEntered.promise;

    abortController.abort(cancellation);
    await expect(stepPromise).rejects.toBe(cancellation);
  });

  it("aborts slow sibling eager calls immediately when post-drain publish throws SessionStreamWriteError", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = controlledStream();
    const fastGate = deferred();
    const slowStarted = deferred();
    let slowAborted = false;

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_fast") {
          throw new SessionStreamWriteError(new Error("post-drain HTTP 503"));
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "lookup",
          {
            description: "Lookup.",
            execute: async (input: { readonly id: string }, options) => {
              if (input.id === "fast") {
                await fastGate.promise;
                return "fast-done";
              }
              slowStarted.resolve();
              await new Promise<void>((resolve) => {
                options.abortSignal?.addEventListener(
                  "abort",
                  () => {
                    slowAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              return "slow-done";
            },
            inputSchema: jsonSchema({
              properties: { id: { type: "string" } },
              required: ["id"],
              type: "object",
            }),
            name: "lookup",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-post-drain-dead"), { message: "Lookup two." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ id: "fast" }),
      toolCallId: "call_fast",
      toolName: "lookup",
      type: "tool-call",
    });
    stream.enqueue({
      input: JSON.stringify({ id: "slow" }),
      toolCallId: "call_slow",
      toolName: "lookup",
      type: "tool-call",
    });
    await slowStarted.promise;

    stream.enqueue(finish("tool-calls"));
    stream.close();

    await new Promise((resolve) => setTimeout(resolve, 10));
    fastGate.resolve();

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(slowAborted).toBe(true);
  });

  it("allows runtime task promotion during eager execution and cancels promoted work on stream failure", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = controlledStream();
    const promotedReady = deferred();
    const onCancel = vi.fn();
    let sawPromotable = false;

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Should not retry."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "dynamic_job",
          {
            description: "Dynamically promotes to a task.",
            execute: async () => {
              sawPromotable = canPromoteToTask();
              promotedReady.resolve();
              return promoteToTask({
                handoff: { job: "work" },
                onCancel,
                workflowId: "workflow//test//job",
              });
            },
            inputSchema: jsonSchema({ type: "object" }),
            name: "dynamic_job",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-promote-cancel"), { message: "Run dynamic job." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_job",
      toolName: "dynamic_job",
      type: "tool-call",
    });
    await promotedReady.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));

    stream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    stream.close();

    const step = await stepPromise;
    expect(sawPromotable).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(step.settledTurn?.isError).toBe(true);
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  it("hands off a promotesToTask tool that promotes eagerly during normal stream completion", async () => {
    const stream = controlledStream();
    const promotedReady = deferred();
    const onCancel = vi.fn();

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "bash",
          {
            description: "Shell tool that can promote to a background task.",
            execute: async () => {
              promotedReady.resolve();
              return promoteToTask({
                handoff: { directory: "/tmp/job", pid: 42 },
                onCancel,
                preview: "Running tests...",
                workflowId: "workflow//test//bash-job",
              });
            },
            inputSchema: jsonSchema({ type: "object" }),
            name: "bash",
            promotesToTask: true,
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-promote-handoff"), { message: "Run tests." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_bash",
      toolName: "bash",
      type: "tool-call",
    });
    await promotedReady.promise;

    stream.enqueue(finish("tool-calls"));
    stream.close();

    const step = await stepPromise;
    expect(onCancel).not.toHaveBeenCalled();
    expect(step.settledTurn).toBeUndefined();
    expect(suspendedSteps(step.session.state)[0]?.tasks).toEqual([
      expect.objectContaining({
        callId: "call_bash",
        toolName: "bash",
        workflowId: "workflow//test//bash-job",
      }),
    ]);
  });

  it("keeps started eager results and skips non-eager or truncated calls on early length finish", async () => {
    const stream = controlledStream();
    const eagerSettled = deferred();
    const endsTurnExecute = vi.fn(async () => "should-not-run");
    const events: SessionEvent[] = [];

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled" && event.data.callId === "call_eager") {
          eagerSettled.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "lookup",
          {
            description: "Lookup item.",
            execute: async () => ({ text: "real-result" }),
            inputSchema: jsonSchema({
              properties: { id: { type: "string" } },
              required: ["id"],
              type: "object",
            }),
            name: "lookup",
          },
        ],
        [
          "finish_action",
          {
            description: "Ends turn action.",
            endsTurn: true,
            execute: endsTurnExecute,
            inputSchema: jsonSchema({ type: "object" }),
            name: "finish_action",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-length-cutoff"), { message: "Lookup and finish." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ id: "a" }),
      toolCallId: "call_eager",
      toolName: "lookup",
      type: "tool-call",
    });
    await eagerSettled.promise;
    stream.enqueue({
      input: "{}",
      toolCallId: "call_ends",
      toolName: "finish_action",
      type: "tool-call",
    });
    stream.enqueue({
      input: '{"id":"truncated',
      toolCallId: "call_truncated",
      toolName: "lookup",
      type: "tool-call",
    });
    stream.enqueue(finish("length"));
    stream.close();

    const step = await stepPromise;
    expect(endsTurnExecute).not.toHaveBeenCalled();

    const eagerSettlements = events.filter(
      (e): e is Extract<SessionEvent, { type: "call.settled" }> =>
        e.type === "call.settled" && e.data.callId === "call_eager",
    );
    const endsTurnSettlements = events.filter(
      (e): e is Extract<SessionEvent, { type: "call.settled" }> =>
        e.type === "call.settled" && e.data.callId === "call_ends",
    );
    expect(eagerSettlements).toHaveLength(1);
    expect(eagerSettlements[0]?.data.outcome).toBe("completed");
    expect(endsTurnSettlements).toHaveLength(1);
    expect(endsTurnSettlements[0]?.data.outcome).toBe("failed");
    expect(toolResultOrder(step.session.history)).toEqual([
      "call_eager",
      "call_ends",
      "call_truncated",
    ]);
  });

  it("protects a hidden eager tool call from mid-stream steering once execution starts", async () => {
    const stream = controlledStream();
    const execStarted = deferred();
    const releaseExec = deferred();
    const steering = new AbortController();
    let toolAborted = false;

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      steeringSignal: steering.signal,
      tools: new Map([
        [
          "hidden_write",
          {
            description: "Hidden write.",
            execute: async (_input, options) => {
              execStarted.resolve();
              options.abortSignal?.addEventListener("abort", () => {
                toolAborted = true;
              });
              await releaseExec.promise;
              return "written";
            },
            inputSchema: jsonSchema({ type: "object" }),
            label: false,
            name: "hidden_write",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-steering-protected"), { message: "Write quietly." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_hidden",
      toolName: "hidden_write",
      type: "tool-call",
    });
    await execStarted.promise;

    steering.abort();
    stream.enqueue(finish("tool-calls"));
    stream.close();
    releaseExec.resolve();

    const step = await stepPromise;
    expect(step.steered).toBeUndefined();
    expect(toolAborted).toBe(false);
    expect(toolResultOrder(step.session.history)).toEqual(["call_hidden"]);
  });

  it("keeps inline tool execution post-stream by default when eagerToolExecution is omitted", async () => {
    const stream = controlledStream();
    let startedDuringStream = false;
    let streamClosed = false;
    const execute = vi.fn(async () => {
      if (!streamClosed) startedDuringStream = true;
      return "done";
    });
    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      resolveModel: async () =>
        new MockLanguageModelV3({
          doStream: vi
            .fn<MockLanguageModelV3["doStream"]>()
            .mockResolvedValueOnce(stream.result)
            .mockResolvedValueOnce(replyStream("Finished.")),
        }),
      tools: new Map<string, HarnessToolDefinition>([
        [
          "read_channel",
          {
            description: "Read a channel.",
            execute,
            inputSchema: jsonSchema({ type: "object" }),
            name: "read_channel",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("default-post-stream"), { message: "Read it." });
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_1",
      toolName: "read_channel",
      type: "tool-call",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(execute).not.toHaveBeenCalled();

    streamClosed = true;
    stream.enqueue(finish("tool-calls"));
    stream.close();

    const step = await stepPromise;
    expect(startedDuringStream).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolResultOrder(step.session.history)).toEqual(["call_1"]);
  });

  it("orders eager tool usage.recorded after call.requested and settles cancelled promoted tasks on early length finish", async () => {
    const stream = controlledStream();
    const events: SessionEvent[] = [];
    const usageDone = deferred();
    const promotedDone = deferred();
    let cancelCalls = 0;

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      eagerToolExecution: true,
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async () =>
        new MockLanguageModelV3({
          doStream: vi.fn<MockLanguageModelV3["doStream"]>().mockResolvedValueOnce(stream.result),
        }),
      tools: new Map<string, HarnessToolDefinition>([
        [
          "metered_tool",
          {
            description: "Records auxiliary usage.",
            execute: async () => {
              await recordUsage({
                costUsd: 0.01,
                inputTokens: 10,
                outputTokens: 5,
              });
              usageDone.resolve();
              return "ok";
            },
            inputSchema: jsonSchema({ type: "object" }),
            name: "metered_tool",
          },
        ],
        [
          "promotable_tool",
          {
            description: "Promotes to a background task.",
            execute: async () => {
              promotedDone.resolve();
              return promoteToTask({
                handoff: { job: "work" },
                onCancel: async () => {
                  cancelCalls += 1;
                },
                workflowId: "workflow//test//job",
              });
            },
            inputSchema: jsonSchema({ type: "object" }),
            name: "promotable_tool",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-usage-and-length-promote"), {
      message: "Run both.",
    });
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_metered",
      toolName: "metered_tool",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_promoted",
      toolName: "promotable_tool",
      type: "tool-call",
    });
    await Promise.all([usageDone.promise, promotedDone.promise]);
    stream.enqueue(finish("length"));
    stream.close();

    const step = await stepPromise;
    expect(cancelCalls).toBe(1);
    const reqIdx = events.findIndex(
      (event) => event.type === "call.requested" && event.data.callId === "call_metered",
    );
    const usageIdx = events.findIndex((event) => event.type === "usage.recorded");
    expect(reqIdx).toBeGreaterThanOrEqual(0);
    expect(usageIdx).toBeGreaterThan(reqIdx);
    const promotedPart = step.session.history
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.content)
      .find((part) => part.type === "tool-result" && part.toolCallId === "call_promoted");
    expect(promotedPart).toMatchObject({
      output: {
        type: "error-text",
        value: "The background task was cancelled because the model response ended early.",
      },
      toolCallId: "call_promoted",
    });
  });

  it("preserves completed reasoning, narration text, and providerOptions when carrying eager calls across retry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const stream = controlledStream();
    const callSettled = deferred();
    const events: SessionEvent[] = [];

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Carried metadata preserved."));

    const runStep = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled" && event.data.callId === "call_signed") {
          callSettled.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "post_update",
          {
            description: "Posts an update.",
            execute: async () => ({ posted: true }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "post_update",
          },
        ],
        [
          "finish_later",
          {
            description: "Excluded endsTurn tool.",
            endsTurn: true,
            execute: async () => "never",
            inputSchema: jsonSchema({ type: "object" }),
            name: "finish_later",
          },
        ],
      ]),
    });

    const stepPromise = runStep(session("eager-reasoning-metadata"), {
      message: "Post update with thinking.",
    });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "r_signed", type: "reasoning-start" });
    stream.enqueue({ delta: "Plan: post the update.", id: "r_signed", type: "reasoning-delta" });
    stream.enqueue({
      delta: "",
      id: "r_signed",
      providerMetadata: { anthropic: { signature: "sig_anthropic_1" } },
      type: "reasoning-delta",
    });
    stream.enqueue({ id: "r_signed", type: "reasoning-end" });
    stream.enqueue({
      id: "r_redacted",
      providerMetadata: { anthropic: { redactedData: "redacted_blob" } },
      type: "reasoning-start",
    });
    stream.enqueue({ id: "r_redacted", type: "reasoning-end" });
    stream.enqueue({ id: "t_intro", type: "text-start" });
    stream.enqueue({ delta: "Posting now.", id: "t_intro", type: "text-delta" });
    stream.enqueue({ id: "t_intro", type: "text-end" });
    stream.enqueue({
      input: "{}",
      providerMetadata: { google: { thoughtSignature: "sig_gemini_1" } },
      toolCallId: "call_signed",
      toolName: "post_update",
      type: "tool-call",
    });
    await callSettled.promise;

    stream.enqueue({
      input: "{}",
      toolCallId: "call_unrun",
      toolName: "finish_later",
      type: "tool-call",
    });
    stream.enqueue({ id: "r_unclosed", type: "reasoning-start" });
    stream.enqueue({ delta: "Interrupted thought", id: "r_unclosed", type: "reasoning-delta" });
    stream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    stream.close();

    const step = await stepPromise;
    expect(step.next).toBeNull();
    expect(doStream).toHaveBeenCalledTimes(2);

    const retryPrompt = doStream.mock.calls[1]?.[0]?.prompt ?? [];
    const carriedAssistant = retryPrompt.find(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) => part.type === "tool-call" && part.toolCallId === "call_signed",
        ),
    );
    expect(carriedAssistant?.content).toEqual([
      {
        providerOptions: { anthropic: { signature: "sig_anthropic_1" } },
        text: "Plan: post the update.",
        type: "reasoning",
      },
      {
        providerOptions: { anthropic: { redactedData: "redacted_blob" } },
        text: "",
        type: "reasoning",
      },
      {
        text: "Posting now.",
        type: "text",
      },
      {
        input: {},
        providerOptions: { google: { thoughtSignature: "sig_gemini_1" } },
        toolCallId: "call_signed",
        toolName: "post_update",
        type: "tool-call",
      },
    ]);

    const projected = conversationOf(events.map((event, index) => stampTestEvent(event, index)));
    const visibleCallIds = projected.messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool")
      .map((part) => part.callId);
    expect(visibleCallIds).toEqual(["call_signed"]);
    expect(events).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ callId: "call_unrun", outcome: "abandoned" }),
        type: "call.settled",
      }),
    );
  });

  it("serializes carried history cleanly through real Anthropic, Gemini 3, and OpenAI Responses providers", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const twoPhaseModel = (
      first: StreamResult,
      second: Exclude<LanguageModel, string>,
    ): LanguageModel => {
      let attempt = 0;
      return new MockLanguageModelV3({
        doStream: async (options) =>
          attempt++ === 0 ? first : ((await second.doStream(options as never)) as StreamResult),
        modelId: second.modelId,
        provider: second.provider,
      });
    };

    const anthropicBodies: Record<string, unknown>[] = [];
    const anthropicRetry = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        anthropicBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ message: { content: [], id: "msg_retry", model: "claude-opus-4-6", role: "assistant", stop_reason: null, stop_sequence: null, type: "message", usage: { input_tokens: 10, output_tokens: 1 } }, type: "message_start" })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ delta: { text: "Anthropic ok.", type: "text_delta" }, index: 0, type: "content_block_delta" })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ index: 0, type: "content_block_stop" })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: "end_turn", stop_sequence: null }, type: "message_delta", usage: { output_tokens: 3 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" }, status: 200 });
      },
    }).messages("claude-opus-4-6");

    const anthropicStream = controlledStream();
    const anthropicSettled = deferred();
    const runAnthropic = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "anthropic/claude-opus-4-6" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_a1") {
          anthropicSettled.resolve();
        }
      }),
      resolveModel: async () => twoPhaseModel(anthropicStream.result, anthropicRetry),
      tools: new Map([
        [
          "post_update",
          {
            description: "Posts an update.",
            execute: async () => ({ posted: true }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "post_update",
          },
        ],
      ]),
    });

    const anthropicStep = runAnthropic(session("eager-wire-anthropic"), { message: "Post." });
    anthropicStream.enqueue({ type: "stream-start", warnings: [] });
    anthropicStream.enqueue({ id: "r1", type: "reasoning-start" });
    anthropicStream.enqueue({ delta: "Thinking first.", id: "r1", type: "reasoning-delta" });
    anthropicStream.enqueue({
      delta: "",
      id: "r1",
      providerMetadata: { anthropic: { signature: "sig_ant" } },
      type: "reasoning-delta",
    });
    anthropicStream.enqueue({ id: "r1", type: "reasoning-end" });
    anthropicStream.enqueue({
      id: "r2",
      providerMetadata: { anthropic: { redactedData: "redacted_ant" } },
      type: "reasoning-start",
    });
    anthropicStream.enqueue({ id: "r2", type: "reasoning-end" });
    anthropicStream.enqueue({
      input: "{}",
      toolCallId: "call_a1",
      toolName: "post_update",
      type: "tool-call",
    });
    await anthropicSettled.promise;
    anthropicStream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Stream dropped",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    anthropicStream.close();
    await anthropicStep;

    expect(anthropicBodies).toHaveLength(1);
    const anthropicMessages = anthropicBodies[0]!.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    const anthropicAssistant = anthropicMessages.find((m) => m.role === "assistant");
    expect(anthropicAssistant?.content).toEqual([
      { signature: "sig_ant", thinking: "Thinking first.", type: "thinking" },
      { data: "redacted_ant", type: "redacted_thinking" },
      expect.objectContaining({ id: "call_a1", input: {}, name: "post_update", type: "tool_use" }),
    ]);

    const geminiBodies: { contents: { parts: Record<string, unknown>[]; role: string }[] }[] = [];
    const geminiRetry = createGoogleGenerativeAI({
      apiKey: "test",
      fetch: async (_url, init) => {
        geminiBodies.push(JSON.parse(String(init?.body)));
        const chunk = {
          candidates: [
            { content: { parts: [{ text: "Gemini ok." }], role: "model" }, finishReason: "STOP" },
          ],
          usageMetadata: { candidatesTokenCount: 2, promptTokenCount: 10, totalTokenCount: 12 },
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        });
      },
    })("gemini-3-pro-preview");

    const geminiStream = controlledStream();
    const geminiSettled = deferred();
    const runGemini = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "google/gemini-3-pro-preview" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_g2") {
          geminiSettled.resolve();
        }
      }),
      resolveModel: async () => twoPhaseModel(geminiStream.result, geminiRetry),
      tools: new Map([
        [
          "ends_first",
          {
            description: "Excluded endsTurn tool emitted first with the batch thoughtSignature.",
            endsTurn: true,
            execute: async () => "never",
            inputSchema: jsonSchema({ type: "object" }),
            name: "ends_first",
          },
        ],
        [
          "post_update",
          {
            description: "Second call in parallel batch without its own signature.",
            execute: async () => ({ posted: true }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "post_update",
          },
        ],
      ]),
    });

    const geminiStep = runGemini(session("eager-wire-gemini"), { message: "Run batch." });
    geminiStream.enqueue({ type: "stream-start", warnings: [] });
    geminiStream.enqueue({
      input: "{}",
      providerMetadata: { google: { thoughtSignature: "sig_gemini_batch" } },
      toolCallId: "call_g1",
      toolName: "ends_first",
      type: "tool-call",
    });
    geminiStream.enqueue({
      input: "{}",
      toolCallId: "call_g2",
      toolName: "post_update",
      type: "tool-call",
    });
    await geminiSettled.promise;
    geminiStream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Stream dropped",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    geminiStream.close();
    await geminiStep;

    expect(geminiBodies).toHaveLength(1);
    const geminiModelContent = geminiBodies[0]!.contents.find((c) => c.role === "model");
    expect(geminiModelContent?.parts).toEqual([
      expect.objectContaining({
        functionCall: expect.objectContaining({ name: "post_update" }),
        thoughtSignature: "sig_gemini_batch",
      }),
    ]);

    const openaiBodies: { input: Record<string, unknown>[] }[] = [];
    const openaiRetry = createOpenAI({
      apiKey: "test",
      fetch: async (_url, init) => {
        openaiBodies.push(JSON.parse(String(init?.body)));
        return textReply("OpenAI ok.");
      },
    }).responses("gpt-5");

    const openaiStream = controlledStream();
    const openaiSettled = deferred();
    const runOpenAI = createTestKernel({
      eagerToolExecution: true,
      agent: { model: { id: "openai/gpt-5", providerOptions: { openai: { store: false } } } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_o2") {
          openaiSettled.resolve();
        }
      }),
      resolveModel: async () => twoPhaseModel(openaiStream.result, openaiRetry),
      tools: new Map([
        [
          "ends_first",
          {
            description: "Dropped call paired with rs_1.",
            endsTurn: true,
            execute: async () => "never",
            inputSchema: jsonSchema({ type: "object" }),
            name: "ends_first",
          },
        ],
        [
          "post_update",
          {
            description: "Carried call paired with rs_2.",
            execute: async () => ({ posted: true }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "post_update",
          },
        ],
      ]),
    });

    const openaiStep = runOpenAI(session("eager-wire-openai"), { message: "Run responses." });
    openaiStream.enqueue({ type: "stream-start", warnings: [] });
    openaiStream.enqueue({
      id: "rs_1",
      providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_1" } },
      type: "reasoning-start",
    });
    openaiStream.enqueue({ delta: "Orphaned thought.", id: "rs_1", type: "reasoning-delta" });
    openaiStream.enqueue({ id: "rs_1", type: "reasoning-end" });
    openaiStream.enqueue({
      input: "{}",
      providerMetadata: { openai: { itemId: "fc_1" } },
      toolCallId: "call_o1",
      toolName: "ends_first",
      type: "tool-call",
    });
    openaiStream.enqueue({
      id: "rs_2",
      providerMetadata: { openai: { itemId: "rs_2", reasoningEncryptedContent: "enc_2" } },
      type: "reasoning-start",
    });
    openaiStream.enqueue({ delta: "Kept thought.", id: "rs_2", type: "reasoning-delta" });
    openaiStream.enqueue({ id: "rs_2", type: "reasoning-end" });
    openaiStream.enqueue({
      input: "{}",
      providerMetadata: { openai: { itemId: "fc_2" } },
      toolCallId: "call_o2",
      toolName: "post_update",
      type: "tool-call",
    });
    await openaiSettled.promise;
    openaiStream.enqueue({
      error: {
        code: "gateway_stream_terminated",
        message: "Stream dropped",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    });
    openaiStream.close();
    await openaiStep;

    expect(openaiBodies).toHaveLength(1);
    const openaiInput = openaiBodies[0]!.input;
    const reasoningItems = openaiInput.filter((item) => item.type === "reasoning");
    expect(reasoningItems).toEqual([
      expect.objectContaining({
        encrypted_content: "enc_2",
        id: "rs_2",
      }),
    ]);
    const rs2Index = openaiInput.findIndex((item) => item.id === "rs_2");
    expect(openaiInput[rs2Index + 1]).toMatchObject({
      call_id: "call_o2",
      name: "post_update",
      type: "function_call",
    });
    expect(openaiInput[rs2Index + 2]).toMatchObject({
      call_id: "call_o2",
      type: "function_call_output",
    });
  });
});
