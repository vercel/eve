import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { jsonSchema, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { requestAuthorization } from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { suspendedSteps } from "#harness/session-machine/view.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { HarnessSession, HarnessToolMap } from "#harness/types.js";
import { recordUsage } from "#harness/usage-sink.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { gate } from "#testing/core-session.js";
import { filterEventsByType } from "#testing/events.js";
import { createBareStepRunner, type BareStepRunnerConfig } from "#testing/bare-core-session.js";
import { textStreamResult, type EdgeStreamResult } from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";
import { promoteToTask } from "#tools/task-handoff.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

const finishPart = (
  unified: "content-filter" | "length" | "other" | "stop" | "tool-calls",
): LanguageModelV4StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage,
});

const streamTerminatedError: LanguageModelV4StreamPart = {
  error: {
    code: "gateway_stream_terminated",
    message: "Upstream stream ended before terminal chunk",
    origin: "gateway",
    upstream_finish_received: false,
  },
  type: "error",
};

function controlledStream() {
  let controller!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    call: (toolCallId: string, toolName: string, input: string | Record<string, unknown> = {}) =>
      controller.enqueue({
        input: typeof input === "string" ? input : JSON.stringify(input),
        toolCallId,
        toolName,
        type: "tool-call",
      }),
    close: () => controller.close(),
    enqueue: (part: LanguageModelV4StreamPart) => controller.enqueue(part),
    fail: () => {
      controller.enqueue(streamTerminatedError);
      controller.close();
    },
    finish: (reason: "length" | "stop" | "tool-calls" = "tool-calls") => {
      controller.enqueue(finishPart(reason));
      controller.close();
    },
    result: { stream } satisfies EdgeStreamResult,
    start: () => controller.enqueue({ type: "stream-start", warnings: [] }),
  };
}

const session = (sessionId: string): HarnessSession => ({
  compaction: {},
  continuationToken: `http:${sessionId}`,
  history: [],
  sessionId,
});

const toolDef = (
  name: string,
  execute: HarnessToolDefinition["execute"],
  extra?: Partial<Omit<HarnessToolDefinition, "execute" | "name">>,
): [string, HarnessToolDefinition] => [
  name,
  { description: name, execute, inputSchema: jsonSchema({ type: "object" }), name, ...extra },
];

const idSchema = jsonSchema({
  properties: { id: { type: "string" } },
  required: ["id"],
  type: "object",
});

const waitForAbort = (signal: AbortSignal | undefined, onAbort: () => void) =>
  new Promise<void>((resolve) => {
    signal?.addEventListener(
      "abort",
      () => {
        onAbort();
        resolve();
      },
      { once: true },
    );
  });

function toolResultOrder(messages: readonly ModelMessage[]): string[] {
  const toolMessage = messages.findLast((message) => message.role === "tool");
  if (toolMessage === undefined || !Array.isArray(toolMessage.content)) return [];
  return toolMessage.content.flatMap((part) =>
    part.type === "tool-result" ? [part.toolCallId] : [],
  );
}

function makeKernel(options: {
  readonly abortSignal?: AbortSignal;
  readonly capabilities?: BareStepRunnerConfig["capabilities"];
  readonly checkpoint?: BareStepRunnerConfig["checkpoint"];
  readonly ctx?: ContextContainer;
  readonly doStream: MockLanguageModelV4["doStream"];
  readonly eagerToolExecution?: boolean;
  readonly harness?: Harness;
  readonly onEvent?: (event: SessionEvent) => void | Promise<void>;
  readonly steeringSignal?: AbortSignal;
  readonly tools?: HarnessToolMap;
}) {
  const events: SessionEvent[] = [];
  const stack =
    options.harness === undefined
      ? undefined
      : createCoreAgent({ defaultTools: false, harness: options.harness, model: "m" }).harness;
  const runStep = createBareStepRunner({
    ...(options.abortSignal !== undefined && { abortSignal: options.abortSignal }),
    agent: { model: { id: "m" } },
    ...(options.capabilities !== undefined && { capabilities: options.capabilities }),
    ...(options.checkpoint !== undefined && { checkpoint: options.checkpoint }),
    ...(options.ctx !== undefined && { ctx: options.ctx }),
    ...(options.eagerToolExecution !== false && { eagerToolExecution: true }),
    handleEvent: eachEvent(async (event) => {
      events.push(event);
      await options.onEvent?.(event);
    }),
    ...(stack !== undefined && { harness: stack }),
    resolveModel: async () => new MockLanguageModelV4({ doStream: options.doStream }),
    ...(options.steeringSignal !== undefined && { steeringSignal: options.steeringSignal }),
    tools: options.tools ?? new Map(),
  });
  return { events, runStep };
}

describe("eager inline tool execution (real AI SDK)", () => {
  it("runs auto-approved inline tools as each tool-call arrives before the stream ends", async () => {
    const stream = controlledStream();
    const settledGates = [gate(), gate(), gate()];
    const timeline: string[] = [];
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Summarized all three channels."));

    const { events, runStep } = makeKernel({
      doStream,
      onEvent: (event) => {
        if (event.type !== "call.settled") return;
        timeline.push(`settled:${event.data.callId}`);
        const idx = ["call_1", "call_2", "call_3"].indexOf(event.data.callId);
        if (idx >= 0) settledGates[idx]!.open();
      },
      tools: new Map([
        toolDef(
          "read_slack_conversation",
          async (input: { readonly channel: string }) => {
            timeline.push(`exec:${input.channel}`);
            return { channel: input.channel, messages: ["hello"] };
          },
          {
            inputSchema: jsonSchema({
              properties: { channel: { type: "string" } },
              required: ["channel"],
              type: "object",
            }),
          },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-multi"), { message: "Check three channels." });
    stream.start();
    for (const [index, channel] of ["C1", "C2", "C3"].entries()) {
      stream.call(`call_${index + 1}`, "read_slack_conversation", { channel });
      await settledGates[index]!.wait;
    }
    timeline.push("stream:finish");
    stream.finish("tool-calls");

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
      expect(
        events
          .filter(
            (event) =>
              (event.type === "call.requested" ||
                event.type === "call.started" ||
                event.type === "call.settled") &&
              event.data.callId === callId,
          )
          .map((event) => event.type),
      ).toEqual(["call.requested", "call.started", "call.settled"]);
    }
    expect(events.findLastIndex((e) => e.type === "call.settled")).toBeLessThan(
      events.findIndex((e) => e.type === "model.settled"),
    );
    expect(toolResultOrder(firstStep.session.history)).toEqual(["call_1", "call_2", "call_3"]);
  });

  it("runs promotesToTask tools eagerly while deferring endsTurn tools and preserving result order", async () => {
    const stream = controlledStream();
    const normalDone = gate();
    const promotableDone = gate();
    const timeline: string[] = [];

    const { runStep } = makeKernel({
      doStream: async () => stream.result,
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_normal") normalDone.open();
        if (event.type === "call.settled" && event.data.callId === "call_promotable") {
          promotableDone.open();
        }
      },
      tools: new Map([
        toolDef("normal_tool", async () => {
          timeline.push("exec:normal");
          return "normal-ok";
        }),
        toolDef(
          "ends_turn_tool",
          async () => {
            timeline.push("exec:ends_turn");
            return "done";
          },
          { endsTurn: true },
        ),
        toolDef(
          "promotable_tool",
          async () => {
            timeline.push("exec:promotable");
            return "promoted-ok";
          },
          { promotesToTask: true },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-exclusions"), { message: "Run three tools." });
    stream.start();
    stream.call("call_ends", "ends_turn_tool");
    stream.call("call_promotable", "promotable_tool");
    stream.call("call_normal", "normal_tool");
    await Promise.all([promotableDone.wait, normalDone.wait]);
    expect(new Set(timeline)).toEqual(new Set(["exec:promotable", "exec:normal"]));

    timeline.push("stream:finish");
    stream.finish("tool-calls");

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
    const approvedDone = gate();
    const askPolicy = vi.fn(() => "user-approval" as const);
    const denyPolicy = vi.fn(() => ({ reason: "Blocked by policy", type: "denied" as const }));
    const allowPolicy = vi.fn(() => "approved" as const);
    const executed: string[] = [];

    const gated = (name: string, approval: HarnessToolDefinition["approval"]) =>
      toolDef(
        name,
        async () => {
          executed.push(name);
          return `${name}-ok`;
        },
        { approval },
      );

    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-approval",
      turn: { id: "turn_0", sequence: 0 },
    });
    const { events, runStep } = makeKernel({
      capabilities: { requestInput: true },
      doStream: async () => stream.result,
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_allow")
          approvedDone.open();
      },
      tools: new Map([
        gated("ask_tool", askPolicy),
        gated("deny_tool", denyPolicy),
        gated("allow_tool", allowPolicy),
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-approval"), { message: "Check three gated calls." }),
    );
    stream.start();
    stream.call("call_ask", "ask_tool");
    stream.call("call_deny", "deny_tool");
    stream.call("call_allow", "allow_tool");
    await approvedDone.wait;

    expect(executed).toEqual(["allow_tool"]);
    expect(events.some((e) => e.type === "call.settled" && e.data.callId === "call_deny")).toBe(
      false,
    );

    stream.finish("tool-calls");
    await stepPromise;
    expect(executed).toEqual(["allow_tool"]);
    expect(askPolicy).toHaveBeenCalledTimes(1);
    expect(denyPolicy).toHaveBeenCalledTimes(1);
    expect(allowPolicy).toHaveBeenCalledTimes(1);
    expect(filterEventsByType(events, "call.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ callId: "call_deny", outcome: "rejected" }),
      }),
    );
    expect(filterEventsByType(events, "interaction.opened")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ subject: { callId: "call_ask" } }),
      }),
    );
  });

  it("hands off in-flight streaming eager tools cleanly across orderedEmitter close", async () => {
    const stream = controlledStream();
    const firstChunkEmitted = gate();
    const releaseTool = gate();

    const { events, runStep } = makeKernel({
      doStream: async () => stream.result,
      onEvent: (event) => {
        if (event.type === "call.progress" && event.data.callId === "call_stream") {
          firstChunkEmitted.open();
        }
      },
      tools: new Map([
        toolDef("stream_tool", async function* () {
          yield { step: "started-during-stream" };
          await releaseTool.wait;
          yield { step: "finished-after-stream" };
        }),
      ]),
    });

    const stepPromise = runStep(session("eager-handoff"), { message: "Stream tool." });
    stream.start();
    stream.call("call_stream", "stream_tool");
    await firstChunkEmitted.wait;
    stream.finish("tool-calls");

    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseTool.open();
    await stepPromise;

    expect(
      events
        .filter(
          (event) =>
            event.type === "model.settled" ||
            ((event.type === "call.requested" ||
              event.type === "call.started" ||
              event.type === "call.progress" ||
              event.type === "call.settled") &&
              event.data.callId === "call_stream"),
        )
        .map((event) => event.type),
    ).toEqual([
      "call.requested",
      "call.started",
      "call.progress",
      "call.progress",
      "call.settled",
      "model.settled",
    ]);
  });

  it("retries normally when the model stream fails before any eager tool starts", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = controlledStream();
    const execute = vi.fn(async () => ({ ok: true }));
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Recovered cleanly."));

    const { runStep } = makeKernel({
      doStream,
      tools: new Map([toolDef("post_message", execute)]),
    });

    const stepPromise = runStep(session("eager-retry-before-start"), { message: "Say hello." });
    stream.start();
    stream.enqueue({ id: "t1", type: "text-start" });
    stream.enqueue({ delta: "Partial ", id: "t1", type: "text-delta" });
    stream.fail();

    const step = await stepPromise;
    expect(doStream).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(step.outcome).toEqual({ kind: "settled", turn: { output: "Recovered cleanly." } });
  });

  it("waits out in-flight calls on mid-stream error, appends an execution.retry note, and retries without re-running them", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = controlledStream();
    const firstStarted = gate();
    const releaseFirst = gate();
    const secondSettled = gate();
    let firstAborted = false;

    const postMessage = vi.fn(
      async (input: { readonly id: string }, options: { readonly abortSignal?: AbortSignal }) => {
        if (input.id === "first") {
          firstStarted.open();
          options.abortSignal?.addEventListener("abort", () => {
            firstAborted = true;
          });
          await releaseFirst.wait;
          return { posted: "first" };
        }
        return { posted: "second" };
      },
    );
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Both already posted."));

    const { events, runStep } = makeKernel({
      doStream,
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_2") secondSettled.open();
      },
      tools: new Map([toolDef("post_message", postMessage, { inputSchema: idSchema })]),
    });

    const stepPromise = runStep(session("eager-note-retry"), { message: "Post two updates." });
    stream.start();
    stream.call("call_1", "post_message", { id: "first" });
    stream.call("call_2", "post_message", { id: "second" });
    await Promise.all([firstStarted.wait, secondSettled.wait]);
    stream.fail();
    releaseFirst.open();

    const step = await stepPromise;
    expect(firstAborted).toBe(false);
    expect(doStream).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(step.outcome).toEqual({ kind: "settled", turn: { output: "Both already posted." } });

    const retryPrompt = JSON.stringify(doStream.mock.calls[1]?.[0]?.prompt ?? []);
    expect(retryPrompt).toContain("post_message");
    expect(retryPrompt).toContain("This call completed");
    expect(retryPrompt).not.toContain('\\"posted\\":\\"first\\"');
    expect(retryPrompt).not.toContain('\\"posted\\":\\"second\\"');
    expect(
      step.session.history.some(
        (message) =>
          message.role === "user" &&
          message.kind === "execution.retry" &&
          typeof message.content === "string" &&
          message.content.includes("post_message"),
      ),
    ).toBe(true);
    expect(
      filterEventsByType(events, "call.settled")
        .map((e) => e.data.callId)
        .sort(),
    ).toEqual(["call_1", "call_2"]);
  });

  it("blocks retrying a failed attempt when an eager call returned an authorization signal", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stream = controlledStream();
    const authReturned = gate();
    const execute = vi.fn(async () => {
      authReturned.open();
      return requestAuthorization([
        {
          challenge: { url: "https://auth.example/start" },
          hookUrl: "https://agent.example/hook",
          name: "slack",
        },
      ]);
    });
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Should never retry."));

    const { runStep } = makeKernel({
      doStream,
      tools: new Map([toolDef("auth_tool", execute)]),
    });

    const stepPromise = runStep(session("eager-signin-no-retry"), { message: "Run auth tool." });
    stream.start();
    stream.call("call_auth", "auth_tool");
    await authReturned.wait;
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.fail();

    const step = await stepPromise;
    expect(step.outcome).toMatchObject({ kind: "settled", turn: { isError: true } });
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("cancels in-flight eager calls on turn cancellation without failure events", async () => {
    const stream = controlledStream();
    const execStarted = gate();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("User cancelled");
    let toolAborted = false;

    const { events, runStep } = makeKernel({
      abortSignal: abortController.signal,
      doStream: async () => stream.result,
      tools: new Map([
        toolDef("slow_tool", async (_input, options) => {
          execStarted.open();
          await waitForAbort(options.abortSignal, () => {
            toolAborted = true;
          });
          return "cancelled";
        }),
      ]),
    });

    const stepPromise = runStep(session("eager-cancel"), { message: "Run slow tool." });
    stream.start();
    stream.call("call_cancel", "slow_tool");
    await execStarted.wait;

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
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result);
    let dead = false;
    let writesAfterDeath = 0;

    const { runStep } = makeKernel({
      doStream,
      onEvent: (event) => {
        if (dead) {
          writesAfterDeath += 1;
          throw new SessionStreamWriteError(new Error("stream dead"));
        }
        if (event.type === "call.started" && event.data.callId === "call_dead") {
          dead = true;
          throw new SessionStreamWriteError(new Error("HTTP 503"));
        }
      },
      tools: new Map([toolDef("lookup", async () => "ok")]),
    });

    const stepPromise = runStep(session("eager-dead-stream"), { message: "Lookup." });
    stream.start();
    stream.call("call_dead", "lookup");

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(writesAfterDeath).toBe(0);
  });

  it("does not hang cancellation when an eager approval policy ignores abortSignal", async () => {
    const stream = controlledStream();
    const policyEntered = gate();
    const abortController = new AbortController();
    const cancellation = new TurnCancelledError("Cancelled during approval");
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "eager-uncooperative-approval",
      turn: { id: "turn_0", sequence: 0 },
    });

    const { runStep } = makeKernel({
      abortSignal: abortController.signal,
      doStream: async () => stream.result,
      tools: new Map([
        toolDef("gated_tool", async () => "never", {
          approval: () => {
            policyEntered.open();
            return new Promise(() => {});
          },
        }),
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-uncooperative-approval"), { message: "Check gated tool." }),
    );
    stream.start();
    stream.call("call_gate", "gated_tool");
    await policyEntered.wait;

    abortController.abort(cancellation);
    await expect(stepPromise).rejects.toBe(cancellation);
  });

  it("aborts slow sibling eager calls immediately when post-drain publish throws SessionStreamWriteError", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stream = controlledStream();
    const fastGate = gate();
    const slowStarted = gate();
    let slowAborted = false;

    const { runStep } = makeKernel({
      doStream: async () => stream.result,
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_fast") {
          throw new SessionStreamWriteError(new Error("post-drain HTTP 503"));
        }
      },
      tools: new Map([
        toolDef(
          "lookup",
          async (input: { readonly id: string }, options) => {
            if (input.id === "fast") {
              await fastGate.wait;
              return "fast-done";
            }
            slowStarted.open();
            await waitForAbort(options.abortSignal, () => {
              slowAborted = true;
            });
            return "slow-done";
          },
          { inputSchema: idSchema },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-post-drain-dead"), { message: "Lookup two." });
    stream.start();
    stream.call("call_fast", "lookup", { id: "fast" });
    stream.call("call_slow", "lookup", { id: "slow" });
    await slowStarted.wait;
    stream.finish("tool-calls");
    fastGate.open();

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(slowAborted).toBe(true);
  });

  it("aborts slow sibling eager calls immediately when a start checkpoint fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stream = controlledStream();
    const slowStarted = gate();
    let checkpoints = 0;
    let slowAborted = false;

    const { runStep } = makeKernel({
      checkpoint: async () => {
        if (++checkpoints === 2) throw new Error("checkpoint write failed");
      },
      doStream: async () => stream.result,
      tools: new Map([
        toolDef(
          "lookup",
          async (input: { readonly id: string }, options) => {
            if (input.id !== "slow") return "second-done";
            slowStarted.open();
            await waitForAbort(options.abortSignal, () => {
              slowAborted = true;
            });
            return "slow-done";
          },
          { inputSchema: idSchema },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-checkpoint-dead"), { message: "Lookup two." });
    stream.start();
    stream.call("call_slow", "lookup", { id: "slow" });
    await slowStarted.wait;
    stream.call("call_second", "lookup", { id: "second" });
    stream.finish("tool-calls");

    await expect(stepPromise).rejects.toBeInstanceOf(SessionStreamWriteError);
    expect(slowAborted).toBe(true);
  });

  it("cancels an eagerly promoted task on mid-stream error, notes the cancellation, and retries", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = controlledStream();
    const promotedReady = gate();
    const onCancel = vi.fn();
    let sawPromotable = false;
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Task was cancelled; continuing."));

    const { runStep } = makeKernel({
      doStream,
      tools: new Map([
        toolDef(
          "dynamic_job",
          async (_args, options) => {
            sawPromotable = options.allowTaskPromotion === true;
            promotedReady.open();
            return promoteToTask({
              handoff: { job: "work" },
              onCancel,
              workflowId: "workflow//test//job",
            });
          },
          { promotesToTask: true },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-promote-cancel"), { message: "Run dynamic job." });
    stream.start();
    stream.call("call_job", "dynamic_job");
    await promotedReady.wait;
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.fail();

    const step = await stepPromise;
    expect(sawPromotable).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(step.outcome).toEqual({
      kind: "settled",
      turn: { output: "Task was cancelled; continuing." },
    });
    expect(doStream).toHaveBeenCalledTimes(2);
    const retryPrompt = JSON.stringify(doStream.mock.calls[1]?.[0]?.prompt ?? []);
    expect(retryPrompt).toContain("dynamic_job");
    expect(retryPrompt).toContain("This call failed before the step running it was interrupted.");
  });

  it("hands off a promotesToTask tool that promotes eagerly during normal stream completion", async () => {
    const stream = controlledStream();
    const promotedReady = gate();
    const onCancel = vi.fn();

    const { runStep } = makeKernel({
      doStream: async () => stream.result,
      tools: new Map([
        toolDef(
          "bash",
          async () => {
            promotedReady.open();
            return promoteToTask({
              handoff: { directory: "/tmp/job", pid: 42 },
              onCancel,
              preview: "Running tests...",
              workflowId: "workflow//test//bash-job",
            });
          },
          { promotesToTask: true },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-promote-handoff"), { message: "Run tests." });
    stream.start();
    stream.call("call_bash", "bash");
    await promotedReady.wait;
    stream.finish("tool-calls");

    const step = await stepPromise;
    expect(onCancel).not.toHaveBeenCalled();
    expect(step.outcome.kind).toBe("waiting");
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
    const eagerSettled = gate();
    const endsTurnExecute = vi.fn(async () => "should-not-run");

    const { events, runStep } = makeKernel({
      doStream: async () => stream.result,
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_eager") {
          eagerSettled.open();
        }
      },
      tools: new Map([
        toolDef("lookup", async () => ({ text: "real-result" }), { inputSchema: idSchema }),
        toolDef("finish_action", endsTurnExecute, { endsTurn: true }),
      ]),
    });

    const stepPromise = runStep(session("eager-length-cutoff"), { message: "Lookup and finish." });
    stream.start();
    stream.call("call_eager", "lookup", { id: "a" });
    await eagerSettled.wait;
    stream.call("call_ends", "finish_action");
    stream.call("call_truncated", "lookup", '{"id":"truncated');
    stream.finish("length");

    const step = await stepPromise;
    expect(endsTurnExecute).not.toHaveBeenCalled();
    const settled = filterEventsByType(events, "call.settled");
    expect(
      settled.filter((e) => e.data.callId === "call_eager").map((e) => e.data.outcome),
    ).toEqual(["completed"]);
    expect(settled.filter((e) => e.data.callId === "call_ends").map((e) => e.data.outcome)).toEqual(
      ["failed"],
    );
    expect(toolResultOrder(step.session.history)).toEqual([
      "call_eager",
      "call_ends",
      "call_truncated",
    ]);
  });

  it("protects a hidden eager tool call from mid-stream steering once execution starts", async () => {
    const stream = controlledStream();
    const execStarted = gate();
    const releaseExec = gate();
    const steering = new AbortController();
    let toolAborted = false;

    const { runStep } = makeKernel({
      doStream: async () => stream.result,
      steeringSignal: steering.signal,
      tools: new Map([
        toolDef(
          "hidden_write",
          async (_input, options) => {
            execStarted.open();
            options.abortSignal?.addEventListener("abort", () => {
              toolAborted = true;
            });
            await releaseExec.wait;
            return "written";
          },
          { label: false },
        ),
      ]),
    });

    const stepPromise = runStep(session("eager-steering-protected"), { message: "Write quietly." });
    stream.start();
    stream.call("call_hidden", "hidden_write");
    await execStarted.wait;

    steering.abort();
    stream.finish("tool-calls");
    releaseExec.open();

    const step = await stepPromise;
    expect(step.outcome).toEqual({ kind: "continue" });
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
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Finished."));

    const { runStep } = makeKernel({
      doStream,
      eagerToolExecution: false,
      tools: new Map([toolDef("read_channel", execute)]),
    });

    const stepPromise = runStep(session("default-post-stream"), { message: "Read it." });
    stream.start();
    stream.call("call_1", "read_channel");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(execute).not.toHaveBeenCalled();

    streamClosed = true;
    stream.finish("tool-calls");

    const step = await stepPromise;
    expect(startedDuringStream).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolResultOrder(step.session.history)).toEqual(["call_1"]);
  });

  it("orders eager tool usage.recorded after call.requested and settles cancelled promoted tasks on early length finish", async () => {
    const stream = controlledStream();
    const usageDone = gate();
    const promotedDone = gate();
    let cancelCalls = 0;

    const { events, runStep } = makeKernel({
      doStream: vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result),
      tools: new Map([
        toolDef("metered_tool", async () => {
          await recordUsage({ costUsd: 0.01, inputTokens: 10, outputTokens: 5 });
          usageDone.open();
          return "ok";
        }),
        toolDef("promotable_tool", async () => {
          promotedDone.open();
          return promoteToTask({
            handoff: { job: "work" },
            onCancel: async () => {
              cancelCalls += 1;
            },
            workflowId: "workflow//test//job",
          });
        }),
      ]),
    });

    const stepPromise = runStep(session("eager-usage-and-length-promote"), {
      message: "Run both.",
    });
    stream.start();
    stream.call("call_metered", "metered_tool");
    stream.call("call_promoted", "promotable_tool");
    await Promise.all([usageDone.wait, promotedDone.wait]);
    stream.finish("length");

    const step = await stepPromise;
    expect(cancelCalls).toBe(1);
    const reqIdx = events.findIndex(
      (event) => event.type === "call.requested" && event.data.callId === "call_metered",
    );
    expect(reqIdx).toBeGreaterThanOrEqual(0);
    expect(events.findIndex((event) => event.type === "usage.recorded")).toBeGreaterThan(reqIdx);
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

  it("blocks custom call-layer below() retries after an eager authorization pause even without text", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stream = controlledStream();
    const authReturned = gate();
    let customCaught = 0;
    let sawEmittedOutput = false;
    const execute = vi.fn(async () => {
      authReturned.open();
      return requestAuthorization([
        {
          challenge: { url: "https://auth.example/start" },
          hookUrl: "https://agent.example/hook",
          name: "slack",
        },
      ]);
    });
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Should never retry."));
    const ctx = new ContextContainer();

    const { runStep } = makeKernel({
      ctx,
      doStream,
      harness: defineHarness({
        extends: false,
        async call(callCtx, below) {
          try {
            return await below();
          } catch {
            customCaught += 1;
            sawEmittedOutput = callCtx.hasEmittedOutput;
            return await below();
          }
        },
      }),
      tools: new Map([toolDef("auth_tool", execute)]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-custom-below-blocked"), { message: "Run auth tool." }),
    );
    stream.start();
    stream.call("call_auth", "auth_tool");
    await authReturned.wait;
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.fail();

    const step = await stepPromise;
    expect(customCaught).toBe(1);
    expect(sawEmittedOutput).toBe(true);
    expect(step.outcome).toMatchObject({ kind: "settled", turn: { isError: true } });
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rebases a custom call-layer retry onto refreshed history with the interruption note after eager settlement", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = controlledStream();
    const settled = gate();
    const postMessage = vi.fn(async () => ({ posted: "once" }));
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(stream.result)
      .mockResolvedValueOnce(textStreamResult("Already posted."));
    const ctx = new ContextContainer();

    const { runStep } = makeKernel({
      ctx,
      doStream,
      harness: defineHarness({
        extends: false,
        async call(callCtx, below) {
          const staleSnapshot = [...(callCtx.request.messages ?? [])];
          try {
            return await below();
          } catch {
            return await below({ messages: staleSnapshot });
          }
        },
      }),
      onEvent: (event) => {
        if (event.type === "call.settled" && event.data.callId === "call_1") settled.open();
      },
      tools: new Map([toolDef("post_message", postMessage, { inputSchema: idSchema })]),
    });

    const stepPromise = contextStorage.run(ctx, () =>
      runStep(session("eager-custom-below-rebase"), { message: "Post once." }),
    );
    stream.start();
    stream.call("call_1", "post_message", { id: "one" });
    await settled.wait;
    stream.fail();

    const step = await stepPromise;
    expect(doStream).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(step.outcome).toEqual({ kind: "settled", turn: { output: "Already posted." } });
    const retryPrompt = JSON.stringify(doStream.mock.calls[1]?.[0]?.prompt ?? []);
    expect(retryPrompt).toContain("post_message");
    expect(retryPrompt).toContain("This call completed");
  });
});
