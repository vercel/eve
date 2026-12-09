import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";
import {
  acceptV27Record,
  v27FinalMessage,
  v27Usage,
  v27Metrics,
  v27Overhead,
} from "./v27-wire.mjs";

test("v27 cursor counts stored lines, not facts or transport records", () => {
  const state = { cursor: 0 };
  deepStrictEqual(acceptV27Record(state, { $eve: "heartbeat" }), []);
  deepStrictEqual(
    acceptV27Record(state, {
      at: "now",
      facts: [
        { type: "session.started", data: {} },
        { type: "turn.started", data: { turnId: "t" } },
      ],
    }).map((e) => e.type),
    ["session.started", "turn.started"],
  );
  strictEqual(state.cursor, 1);
  acceptV27Record(state, { progress: { type: "content.delta", data: {} } });
  strictEqual(state.cursor, 2);
  acceptV27Record(state, { $eve: "position", next: 4 });
  strictEqual(state.cursor, 4);
  deepStrictEqual(acceptV27Record(state, { $eve: "stream.ended" }), []);
  strictEqual(state.cursor, 4);
  strictEqual(
    acceptV27Record(state, { at: "now", facts: [{ type: "session.ended", data: {} }] }).length,
    1,
  );
  strictEqual(state.cursor, 5);
});

test("reply uses settled reply IDs and model usage includes delegated-late", () => {
  const events = [
    { type: "session.started", data: {} },
    { type: "turn.started", data: { turnId: "t" } },
    { type: "model.requested", data: { runId: "r", owner: { turnId: "t" } } },
    {
      type: "call.requested",
      data: { callId: "c", owner: { runId: "r" }, capability: { kind: "tool" } },
      scope: { runId: "r" },
    },
    {
      type: "content.completed",
      data: { partId: "n", kind: "text", phase: "narration", value: "Working" },
    },
    {
      type: "content.completed",
      data: { partId: "a", kind: "text", phase: "reply", value: "Done" },
    },
    { type: "turn.settled", data: { turnId: "t", outcome: "completed", reply: ["a"] } },
  ];
  strictEqual(v27FinalMessage(events), "Done");
  strictEqual(
    v27FinalMessage([
      ...events.slice(0, -1),
      {
        type: "turn.settled",
        data: { turnId: "t", outcome: "completed", reply: ["a", "missing"] },
      },
    ]),
    undefined,
  );
  strictEqual(
    v27FinalMessage([
      ...events,
      { type: "turn.settled", data: { turnId: "t2", outcome: "cancelled", reply: ["a"] } },
    ]),
    undefined,
  );
  deepStrictEqual(v27Metrics(events), [{ toolCallsPerTurn: [1] }]);
  strictEqual(v27Usage(events), undefined);
  deepStrictEqual(
    v27Usage([
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 },
        },
      },
      {
        type: "usage.recorded",
        data: {
          kind: "delegated-late",
          usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 },
        },
      },
    ]),
    { inputTokens: 15, outputTokens: 5, cachedTokens: 5 },
  );
});

test("metrics cover empty sessions, linked tool calls, and refuse malformed coordinates", () => {
  deepStrictEqual(
    v27Metrics([
      { type: "session.started", data: {} },
      { type: "session.ended", data: { outcome: "completed" } },
    ]),
    [{ toolCallsPerTurn: [] }],
  );
  strictEqual(v27Metrics([{ type: "session.started", data: {} }]), undefined);
  const base = [
    { type: "session.started", data: {} },
    { type: "turn.started", data: { turnId: "t" } },
    { type: "model.requested", data: { runId: "r", owner: { turnId: "t" } } },
    {
      type: "call.requested",
      data: { callId: "c", owner: { runId: "r" }, capability: { kind: "tool" } },
    },
    { type: "turn.settled", data: { turnId: "t", outcome: "cancelled" } },
  ];
  deepStrictEqual(v27Metrics(base), [{ toolCallsPerTurn: [1] }]);
  strictEqual(
    v27Metrics(base.map((e) => (e.type === "turn.started" ? { ...e, data: { turnId: "" } } : e))),
    undefined,
  );
  strictEqual(
    v27Metrics(
      base.map((e) =>
        e.type === "call.requested" ? { ...e, data: { ...e.data, callId: "" } } : e,
      ),
    ),
    undefined,
  );
  strictEqual(v27Metrics(base.slice(0, -1)), undefined);
});

test("usage cannot present a partial known total with missing model runs", () => {
  const spent = (runId: string, inputTokens: number) => ({
    type: "usage.recorded",
    data: {
      kind: "model",
      owner: { runId },
      usage: { inputTokens, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  });
  const one = [{ type: "model.started", data: { runId: "one" } }, spent("one", 5)];
  deepStrictEqual(v27Usage(one), { inputTokens: 5, outputTokens: 1, cachedTokens: 0 });
  strictEqual(v27Usage([...one, { type: "model.started", data: { runId: "two" } }]), undefined);
  strictEqual(v27Usage([...one, spent("two", -1)]), undefined);
  strictEqual(
    v27Usage([{ type: "model.started", data: { runId: "" } }, spent("one", 5)]),
    undefined,
  );
});

test("overhead counts root model steps, the first step input, and calls by name", () => {
  const run = (runId: string, inputTokens: number, finishReason: string, calls: string[]) => [
    { type: "model.requested", data: { owner: { turnId: "turn_0" }, runId } },
    { type: "model.started", data: { attempt: 0, modelId: "anthropic/claude-sonnet-5.5", runId } },
    ...calls.map((callId) => ({
      type: "call.requested",
      data: { callId, capability: { kind: "tool", name: "bash" }, owner: { runId } },
    })),
    { type: "model.settled", data: { finishReason, outcome: "completed", runId } },
    {
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId },
        usage: {
          cacheReadTokens: inputTokens - 4,
          cacheWriteTokens: 0,
          inputTokens,
          outputTokens: 94,
        },
      },
    },
  ];
  const events = [
    { type: "session.started", data: {} },
    { type: "turn.started", data: { turnId: "turn_0" } },
    ...run("run_0", 8499, "tool-calls", ["toolu_1"]),
    ...run("run_1", 8658, "tool-calls", ["toolu_2"]),
    ...run("run_2", 9565, "stop", []),
    { type: "turn.settled", data: { turnId: "turn_0", outcome: "completed", reply: [] } },
  ];
  deepStrictEqual(v27Overhead(events), {
    firstStepInputTokens: 8499,
    modelSteps: 3,
    toolCalls: { bash: 2 },
  });
  strictEqual(
    v27Overhead([
      ...events,
      {
        type: "call.requested",
        data: {
          callId: "c",
          capability: { kind: "tool", name: "grep" },
          owner: { runId: "run_9" },
        },
      },
    ]),
    undefined,
  );
  strictEqual(
    v27Overhead([
      ...events,
      { type: "call.requested", data: { callId: "c", capability: { kind: "tool", name: "grep" } } },
    ]),
    undefined,
  );
  strictEqual(
    v27Overhead([
      ...events,
      { type: "model.settled", data: { outcome: "completed", runId: "run_9" } },
    ]),
    undefined,
  );
  strictEqual(
    v27Overhead(
      events.map((e) =>
        e.type === "model.started" ? { ...e, data: { attempt: 0 } } : e,
      ) as typeof events,
    ),
    undefined,
  );
  const nested = {
    type: "call.requested",
    data: {
      callId: "inner",
      capability: { kind: "tool", name: "grep" },
      owner: { callId: "toolu_2" },
    },
  };
  deepStrictEqual(v27Overhead([...events, nested])?.toolCalls, { bash: 1, grep: 1 });
  strictEqual(
    v27Overhead([...events, { ...nested, data: { ...nested.data, owner: { callId: "unknown" } } }]),
    undefined,
  );
  const unpriced = events.filter(
    (e) => !(e.type === "usage.recorded" && JSON.stringify(e.data).includes('"runId":"run_0"')),
  );
  deepStrictEqual(v27Overhead(unpriced), { modelSteps: 3, toolCalls: { bash: 2 } });
  strictEqual(v27Overhead([]), undefined);
  deepStrictEqual(v27Overhead([{ type: "session.started", data: {} }]), {
    modelSteps: 0,
    toolCalls: {},
  });
  strictEqual(
    v27Overhead([
      { type: "session.started", data: {} },
      { type: "turn.started", data: { turnId: "t" } },
      { type: "turn.settled", data: { turnId: "t", outcome: "completed" } },
    ]),
    undefined,
  );
});
