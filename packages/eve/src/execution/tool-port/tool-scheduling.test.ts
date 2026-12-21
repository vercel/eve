import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { jsonSchema, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { stackOf } from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  createLockQueue,
  resolveAdmittedLengthCalls,
  resolveToolCallSchedule,
} from "#execution/tool-port/tool-scheduling.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession, HarnessToolMap } from "#harness/types.js";
import {
  defineInternalHarness,
  type Harness,
  type HarnessToolScheduleContext,
} from "#shared/harness-definition.js";
import { gate } from "#testing/core-session.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { type EdgeStreamResult } from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";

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
): [string, HarnessToolDefinition] => [
  name,
  { description: name, execute, inputSchema: jsonSchema({ type: "object" }), name },
];

function toolResultsByCallId(
  messages: readonly ModelMessage[],
): ReadonlyMap<string, { readonly output: unknown; readonly toolName: string }> {
  const out = new Map<string, { readonly output: unknown; readonly toolName: string }>();
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-result") {
        out.set(part.toolCallId, { output: part.output, toolName: part.toolName });
      }
    }
  }
  return out;
}

function makeKernel(options: {
  readonly doStream: MockLanguageModelV4["doStream"];
  readonly eagerToolExecution?: boolean;
  readonly harness?: Harness;
  readonly tools: HarnessToolMap;
}) {
  const stack =
    options.harness === undefined
      ? undefined
      : createCoreAgent({ defaultTools: false, harness: options.harness, model: "m" }).harness;
  return createBareStepRunner({
    agent: { model: { id: "m" } },
    ...(options.eagerToolExecution === true && { eagerToolExecution: true }),
    handleEvent: eachEvent(() => {}),
    ...(stack !== undefined && { harness: stack }),
    resolveModel: async () => new MockLanguageModelV4({ doStream: options.doStream }),
    tools: options.tools,
  });
}

describe("tool-scheduling helpers", () => {
  it("serializes same-key work in FIFO order while running distinct keys in parallel", async () => {
    const queue = createLockQueue();
    const order: string[] = [];
    const firstGate = gate();
    const secondKeyStarted = gate();

    const p1 = queue.run("file:/a.ts", async () => {
      order.push("start:a1");
      await firstGate.wait;
      order.push("end:a1");
    });
    const p2 = queue.run("file:/a.ts", async () => {
      order.push("start:a2");
      order.push("end:a2");
    });
    const p3 = queue.run("file:/b.ts", async () => {
      order.push("start:b1");
      secondKeyStarted.open();
      order.push("end:b1");
    });

    await secondKeyStarted.wait;
    expect(order).toEqual(["start:a1", "start:b1", "end:b1"]);
    firstGate.open();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(["start:a1", "start:b1", "end:b1", "end:a1", "start:a2", "end:a2"]);
  });

  it("merges record and positional directives across layers with outer precedence and read-only state", async () => {
    const counter = defineState("test.schedule.counter", () => 0);
    const inner = defineInternalHarness({
      scheduleToolCalls: (_ctx, calls) => calls.map(() => ({ eager: false, lock: "inner-lock" })),
    });
    const outer = defineInternalHarness({
      scheduleToolCalls: () => {
        expect(() => counter.update((n) => n + 1)).toThrow(/read-only/i);
        return {
          call_1: { lock: "outer-lock" },
        };
      },
    });
    const stack = stackOf([
      { harness: outer, label: "outer" },
      { harness: inner, label: "inner" },
    ]);
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "sess-1",
      turn: { id: "turn_0", sequence: 0 },
    });
    const scheduleCtx: HarnessToolScheduleContext = {
      model: { id: "m" },
      session: { id: "sess-1", turnId: "turn_0" },
      state: Object.freeze({}),
      step: 0,
    };

    const schedule = await contextStorage.run(ctx, () =>
      resolveToolCallSchedule(stack, scheduleCtx, [
        { input: {}, toolCallId: "call_1", toolName: "edit" },
        { input: {}, toolCallId: "call_2", toolName: "edit" },
      ]),
    );

    expect(schedule?.get("call_1")).toEqual({ eager: false, lock: "outer-lock" });
    expect(schedule?.get("call_2")).toEqual({ eager: false, lock: "inner-lock" });
  });

  it("normalizes boolean and id-list return values in resolveAdmittedLengthCalls", async () => {
    const scheduleCtx: HarnessToolScheduleContext = {
      model: { id: "m" },
      session: { id: "sess-1" },
      state: Object.freeze({}),
      step: 0,
    };
    const calls = [
      { input: {}, toolCallId: "call_1", toolName: "a" },
      { input: {}, toolCallId: "call_2", toolName: "b" },
    ];

    const allowAll = stackOf([
      { harness: defineInternalHarness({ admitLengthCalls: () => true }), label: "allowAll" },
    ]);
    expect([...(await resolveAdmittedLengthCalls(allowAll, scheduleCtx, calls))]).toEqual([
      "call_1",
      "call_2",
    ]);

    const allowSubset = stackOf([
      {
        harness: defineInternalHarness({ admitLengthCalls: () => ["call_2", "unknown"] }),
        label: "allowSubset",
      },
    ]);
    expect([...(await resolveAdmittedLengthCalls(allowSubset, scheduleCtx, calls))]).toEqual([
      "call_2",
    ]);

    const allowNone = stackOf([
      { harness: defineInternalHarness({ admitLengthCalls: () => false }), label: "allowNone" },
    ]);
    expect([...(await resolveAdmittedLengthCalls(allowNone, scheduleCtx, calls))]).toEqual([]);
  });
});

describe("scheduleToolCalls integration", () => {
  it("serializes calls sharing a lock key while overlapping distinct locks and unlocked calls", async () => {
    const stream = controlledStream();
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result);

    const started: string[] = [];
    const finished: string[] = [];
    const a1Started = gate();
    const a1Release = gate();
    const b1Started = gate();
    const b1Release = gate();
    const readStarted = gate();
    const readRelease = gate();

    const harness = defineInternalHarness({
      scheduleToolCalls: (_ctx, calls) =>
        calls.map((call) => {
          const path = (call.input as { readonly path?: string } | undefined)?.path;
          if (call.toolName === "edit" && path !== undefined) {
            return { lock: `file:${path}` };
          }
          return {};
        }),
    });

    const runStep = makeKernel({
      doStream,
      harness,
      tools: new Map([
        toolDef("edit", async (raw: { readonly id: string; readonly path: string }) => {
          started.push(raw.id);
          if (raw.id === "a1") {
            a1Started.open();
            await a1Release.wait;
          } else if (raw.id === "b1") {
            b1Started.open();
            await b1Release.wait;
          }
          finished.push(raw.id);
          return `edited:${raw.id}`;
        }),
        toolDef("read", async (raw: { readonly id: string }) => {
          started.push(raw.id);
          readStarted.open();
          await readRelease.wait;
          finished.push(raw.id);
          return `read:${raw.id}`;
        }),
      ]),
    });

    const stepPromise = runStep(session("lock-test"), { message: "Edit files." });
    stream.start();
    stream.call("c1", "edit", { id: "a1", path: "/a.ts" });
    stream.call("c2", "edit", { id: "a2", path: "/a.ts" });
    stream.call("c3", "edit", { id: "b1", path: "/b.ts" });
    stream.call("c4", "read", { id: "r1" });
    stream.finish("tool-calls");

    await Promise.all([a1Started.wait, b1Started.wait, readStarted.wait]);
    expect(started).toContain("a1");
    expect(started).toContain("b1");
    expect(started).toContain("r1");
    expect(started).not.toContain("a2");

    b1Release.open();
    readRelease.open();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).not.toContain("a2");

    a1Release.open();
    await stepPromise;

    expect(finished.indexOf("a1")).toBeLessThan(started.indexOf("a2"));
    expect(finished).toContain("a2");
  });

  it("defers eager execution when scheduleToolCalls returns eager: false", async () => {
    const stream = controlledStream();
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result);

    const timeline: string[] = [];
    const eagerStarted = gate();

    const harness = defineInternalHarness({
      scheduleToolCalls: (_ctx, calls) =>
        calls.map((call) => ({
          eager: call.toolName === "fast_read",
        })),
    });

    const runStep = makeKernel({
      doStream,
      eagerToolExecution: true,
      harness,
      tools: new Map([
        toolDef("fast_read", async () => {
          timeline.push("exec:fast_read");
          eagerStarted.open();
          return "ok-fast";
        }),
        toolDef("deferred_write", async () => {
          timeline.push("exec:deferred_write");
          return "ok-write";
        }),
      ]),
    });

    const stepPromise = runStep(session("eager-defer"), { message: "Run tools." });
    stream.start();
    stream.call("c1", "fast_read", {});
    stream.call("c2", "deferred_write", {});
    await eagerStarted.wait;
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(timeline).toEqual(["exec:fast_read"]);

    timeline.push("stream:finish");
    stream.finish("tool-calls");
    await stepPromise;

    expect(timeline).toEqual(["exec:fast_read", "stream:finish", "exec:deferred_write"]);
  });
});

describe("admitLengthCalls integration", () => {
  it("preserves default behavior (skips calls on finishReason === length) when admitLengthCalls is unset", async () => {
    const stream = controlledStream();
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result);
    const executed: string[] = [];

    const runStep = makeKernel({
      doStream,
      tools: new Map([
        toolDef("ping", async (raw: { readonly id: string }) => {
          executed.push(raw.id);
          return `pong:${raw.id}`;
        }),
      ]),
    });

    const stepPromise = runStep(session("length-default"), { message: "Run tools." });
    stream.start();
    stream.call("c1", "ping", { id: "1" });
    stream.call("c2", "ping", { id: "2" });
    stream.finish("length");

    const result = await stepPromise;
    expect(executed).toEqual([]);
    const results = toolResultsByCallId(result.session.history);
    expect(results.get("c1")?.output).toEqual({
      type: "error-text",
      value: expect.stringContaining("finish reason: length"),
    });
    expect(results.get("c2")?.output).toEqual({
      type: "error-text",
      value: expect.stringContaining("finish reason: length"),
    });
  });

  it("executes only admitted complete tool calls on finishReason === length", async () => {
    const stream = controlledStream();
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>().mockResolvedValueOnce(stream.result);
    const executed: string[] = [];
    const seenCalls: string[] = [];

    const harness = defineInternalHarness({
      admitLengthCalls: (_ctx, completeCalls) => {
        seenCalls.push(...completeCalls.map((call) => call.toolCallId));
        return ["c1"];
      },
    });

    const runStep = makeKernel({
      doStream,
      harness,
      tools: new Map([
        toolDef("ping", async (raw: { readonly id: string }) => {
          executed.push(raw.id);
          return `pong:${raw.id}`;
        }),
      ]),
    });

    const stepPromise = runStep(session("length-admit-subset"), { message: "Run tools." });
    stream.start();
    stream.call("c1", "ping", { id: "1" });
    stream.call("c2", "ping", { id: "2" });
    stream.finish("length");

    const result = await stepPromise;
    expect(seenCalls).toEqual(["c1", "c2"]);
    expect(executed).toEqual(["1"]);
    const results = toolResultsByCallId(result.session.history);
    expect(results.get("c1")?.output).toEqual({ type: "text", value: "pong:1" });
    expect(results.get("c2")?.output).toEqual({
      type: "error-text",
      value: expect.stringContaining("finish reason: length"),
    });
  });

  it.each([
    { asyncDir: false, eager: true, finish: "tool-calls" as const, sameLock: true },
    { asyncDir: true, eager: true, finish: "tool-calls" as const, sameLock: true },
    { asyncDir: false, eager: false, finish: "tool-calls" as const, sameLock: true },
    { asyncDir: true, eager: false, finish: "tool-calls" as const, sameLock: false },
    { asyncDir: false, eager: true, finish: "length" as const, sameLock: true },
    { asyncDir: true, eager: true, finish: "length" as const, sameLock: true },
    { asyncDir: false, eager: false, finish: "length" as const, sameLock: false },
    { asyncDir: true, eager: true, finish: "length" as const, sameLock: false },
  ])(
    "preserves lock/admission invariants across async=$asyncDir sameLock=$sameLock eager=$eager finish=$finish",
    async ({ asyncDir, eager, finish, sameLock }) => {
      const stream = controlledStream();
      const doStream = vi
        .fn<MockLanguageModelV4["doStream"]>()
        .mockResolvedValueOnce(stream.result);
      const order: string[] = [];
      const buildSchedule = (calls: readonly { readonly toolCallId: string }[]) =>
        Object.fromEntries(
          calls.map((c, idx) => [c.toolCallId, { eager, lock: sameLock ? "res:a" : `res:${idx}` }]),
        );
      const harness = defineInternalHarness({
        ...(finish === "length" && { admitLengthCalls: () => true }),
        scheduleToolCalls: asyncDir
          ? async (_ctx, calls) => {
              await Promise.resolve();
              return buildSchedule(calls);
            }
          : (_ctx, calls) => buildSchedule(calls),
      });
      const runStep = makeKernel({
        doStream,
        eagerToolExecution: eager,
        harness,
        tools: new Map([
          toolDef("op", async (raw: { readonly id: string }) => {
            order.push(`start:${raw.id}`);
            await Promise.resolve();
            order.push(`end:${raw.id}`);
            return `ok:${raw.id}`;
          }),
        ]),
      });
      const stepPromise = runStep(session(`matrix-${asyncDir}-${sameLock}-${eager}-${finish}`), {
        message: "Run matrix ops.",
      });
      stream.start();
      stream.call("m1", "op", { id: "1" });
      stream.call("m2", "op", { id: "2" });
      stream.finish(finish);
      const result = await stepPromise;
      const results = toolResultsByCallId(result.session.history);
      expect(results.get("m1")?.output).toEqual({ type: "text", value: "ok:1" });
      expect(results.get("m2")?.output).toEqual({ type: "text", value: "ok:2" });
      if (sameLock) {
        expect(order.indexOf("end:1")).toBeLessThan(order.indexOf("start:2"));
      }
    },
  );
});
