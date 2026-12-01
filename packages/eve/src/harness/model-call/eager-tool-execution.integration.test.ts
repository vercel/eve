import { jsonSchema, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { HarnessSession } from "#harness/types.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { eachEvent } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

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

const finish = (unified: "length" | "other" | "stop" | "tool-calls"): StreamPart => ({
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

describe("eager inline tool execution (real AI SDK)", () => {
  it("runs eligible read-only calls as each tool-call arrives before the stream ends", async () => {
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
      readOnly: true,
    };

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Summarized all three channels."));

    const runStep = createTestKernel({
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

  it("keeps non-readOnly tools waiting until stream completion and preserves result order", async () => {
    const stream = controlledStream();
    const readDone = deferred();
    const timeline: string[] = [];

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
      execute: async () => {
        timeline.push("exec:read");
        return "read-ok";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "read_item",
      readOnly: true,
    };
    const writeTool: HarnessToolDefinition = {
      description: "Mutating write.",
      execute: async () => {
        timeline.push("exec:write");
        return "write-ok";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "write_item",
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_read") {
          readDone.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [readTool.name, readTool],
        [writeTool.name, writeTool],
      ]),
    });

    const stepPromise = runStep(session("eager-mixed"), { message: "Write then read." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_write",
      toolName: "write_item",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_read",
      toolName: "read_item",
      type: "tool-call",
    });
    await readDone.promise;

    expect(timeline).toEqual(["exec:read"]);

    timeline.push("stream:finish");
    stream.enqueue(finish("tool-calls"));
    stream.close();

    const step = await stepPromise;
    expect(timeline).toEqual(["exec:read", "stream:finish", "exec:write"]);
    expect(toolResultOrder(step.session.history)).toEqual(["call_write", "call_read"]);
  });

  it("respects approval policies on readOnly tools without double-evaluating", async () => {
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
      readOnly: true,
    });

    const events: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-approval",
      turn: { id: "turn_0", sequence: 0 },
    });
    const runStep = createTestKernel({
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
        ["ask_read", makeTool("ask_read", askPolicy)],
        ["deny_read", makeTool("deny_read", denyPolicy)],
        ["allow_read", makeTool("allow_read", allowPolicy)],
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-approval"), { message: "Check three gated reads." }),
    );

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_ask",
      toolName: "ask_read",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_deny",
      toolName: "deny_read",
      type: "tool-call",
    });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_allow",
      toolName: "allow_read",
      type: "tool-call",
    });
    await approvedDone.promise;

    expect(executed).toEqual(["allow_read"]);
    expect(events.some((e) => e.type === "call.settled" && e.data.callId === "call_deny")).toBe(
      false,
    );

    stream.enqueue(finish("tool-calls"));
    stream.close();

    await stepPromise;
    expect(executed).toEqual(["allow_read"]);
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

    const streamingRead: HarnessToolDefinition = {
      description: "Streams progress while reading.",
      async *execute() {
        yield { step: "started-during-stream" };
        await releaseTool.promise;
        yield { step: "finished-after-stream" };
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "stream_read",
      readOnly: true,
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.progress" && event.data.callId === "call_stream") {
          firstChunkEmitted.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([[streamingRead.name, streamingRead]]),
    });

    const stepPromise = runStep(session("eager-handoff"), { message: "Stream read." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_stream",
      toolName: "stream_read",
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

  it("aborts in-flight eager calls on mid-stream error and retries cleanly on a new run", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const stream = controlledStream();
    const execStarted = deferred();
    let abortedByStreamFailure = false;
    const events: SessionEvent[] = [];

    const slowRead: HarnessToolDefinition = {
      description: "Slow read-only tool.",
      execute: async (_input, options) => {
        execStarted.resolve();
        await new Promise<void>((resolve) => {
          if (options.abortSignal?.aborted) {
            abortedByStreamFailure = true;
            resolve();
            return;
          }
          options.abortSignal?.addEventListener(
            "abort",
            () => {
              abortedByStreamFailure = true;
              resolve();
            },
            { once: true },
          );
        });
        return "should-not-publish";
      },
      inputSchema: jsonSchema({ type: "object" }),
      name: "slow_read",
      readOnly: true,
    };

    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(replyStream("Recovered cleanly."));

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([[slowRead.name, slowRead]]),
    });

    const stepPromise = runStep(session("eager-retry"), { message: "Read slowly." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_slow",
      toolName: "slow_read",
      type: "tool-call",
    });
    await execStarted.promise;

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
    expect(abortedByStreamFailure).toBe(true);
    expect(step.next).toBeNull();

    const modelSettled = events.filter((e) => e.type === "model.settled");
    expect(modelSettled.map((e) => ({ outcome: e.data.outcome, runId: e.data.runId }))).toEqual([
      { outcome: "abandoned", runId: "run_0" },
      { outcome: "completed", runId: "run_1" },
    ]);
    const callSettled = events.filter(
      (e) => e.type === "call.settled" && e.data.callId === "call_slow",
    );
    expect(callSettled).toEqual([]);
  });

  it("keeps started readOnly results and skips non-readOnly calls on early length finish", async () => {
    const stream = controlledStream();
    const readDone = deferred();
    const writeExecute = vi.fn(async () => "should-not-run");
    const events: SessionEvent[] = [];

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
      execute: async () => "alice-note",
      inputSchema: jsonSchema({ type: "object" }),
      name: "read_note",
      readOnly: true,
    };
    const writeTool: HarnessToolDefinition = {
      description: "Write note.",
      execute: writeExecute,
      inputSchema: jsonSchema({ type: "object" }),
      name: "write_note",
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
        if (event.type === "call.settled" && event.data.callId === "call_read") {
          readDone.resolve();
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [readTool.name, readTool],
        [writeTool.name, writeTool],
      ]),
    });

    const stepPromise = runStep(session("eager-length"), { message: "Read and write." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_read",
      toolName: "read_note",
      type: "tool-call",
    });
    await readDone.promise;
    stream.enqueue({
      input: "{}",
      toolCallId: "call_write",
      toolName: "write_note",
      type: "tool-call",
    });
    stream.enqueue(finish("length"));
    stream.close();

    const step = await stepPromise;
    expect(writeExecute).not.toHaveBeenCalled();

    const readSettlements = events.filter(
      (e): e is Extract<SessionEvent, { type: "call.settled" }> =>
        e.type === "call.settled" && e.data.callId === "call_read",
    );
    const writeSettlements = events.filter(
      (e): e is Extract<SessionEvent, { type: "call.settled" }> =>
        e.type === "call.settled" && e.data.callId === "call_write",
    );
    expect(readSettlements).toHaveLength(1);
    expect(readSettlements[0]?.data.outcome).toBe("completed");
    expect(writeSettlements).toHaveLength(1);
    expect(writeSettlements[0]?.data.outcome).toBe("failed");
    expect(toolResultOrder(step.session.history)).toEqual(["call_read", "call_write"]);
  });

  it("cancels in-flight eager calls on turn cancellation without failure events", async () => {
    const stream = controlledStream();
    const execStarted = deferred();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("User cancelled");
    let toolAborted = false;
    const events: SessionEvent[] = [];

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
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
      name: "read_note",
      readOnly: true,
    };

    const runStep = createTestKernel({
      abortSignal: abortController.signal,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([[readTool.name, readTool]]),
    });

    const stepPromise = runStep(session("eager-cancel"), { message: "Read note." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_cancel",
      toolName: "read_note",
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

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
      execute: async () => "ok",
      inputSchema: jsonSchema({ type: "object" }),
      name: "read_note",
      readOnly: true,
    };

    const runStep = createTestKernel({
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
      tools: new Map([[readTool.name, readTool]]),
    });

    const stepPromise = runStep(session("eager-dead-stream"), { message: "Read note." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_dead",
      toolName: "read_note",
      type: "tool-call",
    });

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(writesAfterDeath).toBe(0);
  });

  it("still allows steering after an eager readOnly call starts without visible output", async () => {
    const stream = controlledStream();
    const execStarted = deferred();
    const steering = new AbortController();
    let toolAborted = false;

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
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
        return "aborted";
      },
      inputSchema: jsonSchema({ type: "object" }),
      label: false,
      name: "read_note",
      readOnly: true,
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      steeringSignal: steering.signal,
      tools: new Map([[readTool.name, readTool]]),
    });

    const stepPromise = runStep(session("eager-steered"), { message: "Read note." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_steer",
      toolName: "read_note",
      type: "tool-call",
    });
    await execStarted.promise;

    steering.abort();
    const result = await stepPromise;
    expect(result.steered).toBe(true);
    expect(toolAborted).toBe(true);
  });

  it("does not hang cancellation on uncooperative async readOnly or approval checks", async () => {
    const stream = controlledStream();
    const policyEntered = deferred();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("Cancelled during gate");
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-uncooperative-gate",
      turn: { id: "turn_0", sequence: 0 },
    });

    const gatedRead: HarnessToolDefinition = {
      approval: () => {
        policyEntered.resolve();
        return new Promise(() => {});
      },
      description: "Gated read.",
      execute: async () => "never",
      inputSchema: jsonSchema({ type: "object" }),
      name: "gated_read",
      readOnly: () => new Promise((resolve) => resolve(true)),
    };

    const runStep = createTestKernel({
      abortSignal: abortController.signal,
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async () => {}),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([[gatedRead.name, gatedRead]]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-uncooperative-gate"), { message: "Check gated read." }),
    );

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: "{}",
      toolCallId: "call_gate",
      toolName: "gated_read",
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

    const readTool: HarnessToolDefinition = {
      description: "Read-only lookup.",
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
      name: "read_note",
      readOnly: true,
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_fast") {
          throw new SessionStreamWriteError(new Error("post-drain HTTP 503"));
        }
      }),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([[readTool.name, readTool]]),
    });

    const stepPromise = runStep(session("eager-post-drain-dead"), { message: "Read two." });

    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({
      input: JSON.stringify({ id: "fast" }),
      toolCallId: "call_fast",
      toolName: "read_note",
      type: "tool-call",
    });
    stream.enqueue({
      input: JSON.stringify({ id: "slow" }),
      toolCallId: "call_slow",
      toolName: "read_note",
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
});
