import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";
import {
  acceptV27Record,
  v27FinalMessage,
  v27Usage,
  v27Compaction,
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

test("usage rejects missing completed model runs while preserving completed spend across in-flight or failed runs", () => {
  const spent = (runId: string, inputTokens: number, costUsd?: number) => {
    const usage: Record<string, number> = {
      inputTokens,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    if (costUsd !== undefined) usage.costUsd = costUsd;
    return {
      type: "usage.recorded",
      data: { kind: "model", owner: { runId }, usage },
    };
  };
  const one = [
    { type: "model.started", data: { runId: "one" } },
    { type: "model.settled", data: { runId: "one", outcome: "completed" } },
    spent("one", 5, 0.02),
  ];
  deepStrictEqual(v27Usage(one), {
    inputTokens: 5,
    outputTokens: 1,
    cachedTokens: 0,
    costUsd: 0.02,
  });
  // An in-flight model call interrupted by timeout or a failed attempt without usage must not erase completed spend.
  deepStrictEqual(v27Usage([...one, { type: "model.started", data: { runId: "two" } }]), {
    inputTokens: 5,
    outputTokens: 1,
    cachedTokens: 0,
    costUsd: 0.02,
  });
  deepStrictEqual(
    v27Usage([
      ...one,
      { type: "model.started", data: { runId: "failed" } },
      { type: "model.settled", data: { runId: "failed", outcome: "failed" } },
    ]),
    { inputTokens: 5, outputTokens: 1, cachedTokens: 0, costUsd: 0.02 },
  );
  // A completed model run missing usage.recorded still fails closed.
  strictEqual(
    v27Usage([
      ...one,
      { type: "model.started", data: { runId: "two" } },
      { type: "model.settled", data: { runId: "two", outcome: "completed" } },
    ]),
    undefined,
  );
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

type TestEvent = { type: string; data?: Record<string, unknown>; at?: string };
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
const usage = (runId: string, input: number, cache: number): TestEvent => ({
  type: "usage.recorded",
  data: {
    kind: "model",
    owner: { runId },
    usage: { inputTokens: input, outputTokens: 1, cacheReadTokens: cache, cacheWriteTokens: 0 },
  },
});
const run = (runId: string, input: number, cache: number, owner: object = { turnId: "t0" }) => [
  { type: "model.requested", data: { runId, owner } },
  { type: "model.started", data: { runId, attempt: 0, modelId: "m" } },
  usage(runId, input, cache),
  { type: "model.settled", data: { runId, outcome: "completed" } },
];
const compactionStart = (changeId: string, trigger: number, second?: number): TestEvent => ({
  type: "context.started",
  data: { changeId, kind: "compaction", turnId: "t0", trigger: { inputTokens: trigger } },
  at: second === undefined ? undefined : at(second),
});
const compactionSettle = (
  changeId: string,
  outcome: string,
  second?: number,
  message?: string,
): TestEvent => ({
  type: "context.settled",
  data: {
    changeId,
    kind: "compaction",
    outcome,
    error: message ? { code: "x", message } : undefined,
  },
  at: second === undefined ? undefined : at(second),
});
const sessionStart = { type: "session.started", data: {} };

test("acceptV27Record stamps each fact with its commit's time", () => {
  deepStrictEqual(
    acceptV27Record({ cursor: 0 }, { at: "2026-01-01T00:00:00Z", facts: [sessionStart] }),
    [{ ...sessionStart, at: "2026-01-01T00:00:00Z" }],
  );
});

test("compaction metrics sum the first 5 turn-owned steps after each completed compaction", () => {
  const events = [
    sessionStart,
    { type: "turn.started", data: { turnId: "t0" } },
    ...run("pre", 500, 0),
    compactionStart("c0", 90_000, 1),
    ...run("sum0", 9, 9, { changeId: "c0" }),
    compactionSettle("c0", "completed", 4),
    ...[1, 2, 3, 4, 5, 6].flatMap((n) => run(`a${n}`, 100 * n, 10 * n)),
    compactionStart("c1", 95_000, 10),
    compactionSettle("c1", "completed", 12),
    ...[1, 2].flatMap((n) => run(`b${n}`, 1000 * n, 100 * n)),
  ];
  deepStrictEqual(v27Compaction(events), {
    count: 2,
    failed: 0,
    triggerTokens: [90_000, 95_000],
    latencyMs: [3000, 2000],
    postCompaction: {
      steps: 7,
      inputTokens: 100 + 200 + 300 + 400 + 500 + 1000 + 2000,
      cachedTokens: 10 + 20 + 30 + 40 + 50 + 100 + 200,
    },
    overflowErrors: 0,
    malformedEvents: 0,
  });
});

test("a window stops at the next compaction, and only completed steps with usage count", () => {
  const events = [
    sessionStart,
    compactionStart("c0", 80_000),
    compactionSettle("c0", "completed"),
    ...run("a1", 10, 1),
    { type: "model.requested", data: { runId: "unsettled", owner: { turnId: "t0" } } },
    { type: "model.requested", data: { runId: "failed", owner: { turnId: "t0" } } },
    { type: "model.settled", data: { runId: "failed", outcome: "failed" } },
    ...run("a2", 20, 2),
    compactionStart("c1", 85_000),
    ...run("late", 99, 9),
  ];
  deepStrictEqual(v27Compaction(events), {
    count: 1,
    failed: 0,
    triggerTokens: [80_000],
    latencyMs: [],
    postCompaction: { steps: 2, inputTokens: 30, cachedTokens: 3 },
    overflowErrors: 0,
    malformedEvents: 0,
  });
});

test("failed compactions are counted apart and open no window", () => {
  const events = [
    sessionStart,
    compactionStart("c0", 80_000, 1),
    compactionSettle("c0", "failed", 2, "provider down"),
    ...run("a1", 10, 1),
  ];
  deepStrictEqual(v27Compaction(events), {
    count: 0,
    failed: 1,
    triggerTokens: [],
    latencyMs: [],
    postCompaction: { steps: 0, inputTokens: 0, cachedTokens: 0 },
    overflowErrors: 0,
    malformedEvents: 0,
  });
});

test("context window overflows count in retries, failed model runs and failed context changes", () => {
  const message = "The request exceeds the model's Context Window.";
  const events = [
    sessionStart,
    {
      type: "model.retried",
      data: { runId: "r0", attempt: 0, error: { code: "x", message } },
      at: at(1),
    },
    {
      type: "model.retried",
      data: { runId: "r0", attempt: 1, error: { code: "x", message: "429" } },
      at: at(2),
    },
    { type: "model.requested", data: { runId: "r0", owner: { turnId: "t0" } } },
    {
      type: "model.settled",
      data: { runId: "r0", outcome: "failed", error: { code: "x", message } },
      at: at(3),
    },
    compactionStart("c0", 80_000),
    compactionSettle("c0", "failed", 4, message),
  ];
  strictEqual(v27Compaction(events)?.overflowErrors, 3);
});

test("one overflowing compaction counts once although it settles its summary, change and turn runs", () => {
  const message = "The request exceeds the model's context window.";
  const failure = { code: "COMPACTION_FAILED", message };
  const events = [
    sessionStart,
    { type: "model.requested", data: { runId: "turn", owner: { turnId: "t0" } } },
    compactionStart("c0", 80_000, 1),
    { type: "model.requested", data: { runId: "sum", owner: { changeId: "c0" } } },
    { type: "model.settled", data: { runId: "sum", outcome: "failed", error: failure }, at: at(2) },
    {
      type: "model.settled",
      data: { runId: "turn", outcome: "failed", error: failure },
      at: at(3),
    },
    compactionSettle("c0", "failed", 2, message),
  ].map((e) => (e.type === "context.settled" ? { ...e, data: { ...e.data, error: failure } } : e));
  const result = v27Compaction(events);
  strictEqual(result?.overflowErrors, 1);
  strictEqual(result?.failed, 1);
});

test("the step requested before a compaction counts as the first compacted step", () => {
  const events = [
    sessionStart,
    { type: "model.requested", data: { runId: "r1", owner: { turnId: "t0" } } },
    compactionStart("c0", 90_000, 1),
    ...run("sum0", 9, 9, { changeId: "c0" }),
    compactionSettle("c0", "completed", 2),
    { type: "model.started", data: { runId: "r1", attempt: 0, modelId: "m" } },
    usage("r1", 20_000, 0),
    { type: "model.settled", data: { runId: "r1", outcome: "completed" } },
    ...run("r2", 21_000, 20_000),
  ];
  deepStrictEqual(v27Compaction(events)?.postCompaction, {
    steps: 2,
    inputTokens: 41_000,
    cachedTokens: 20_000,
  });
});

test("a retried step counts its last usage once", () => {
  const events = [
    sessionStart,
    compactionStart("c0", 90_000, 1),
    compactionSettle("c0", "completed", 2),
    { type: "model.requested", data: { runId: "r1", owner: { turnId: "t0" } } },
    { type: "model.started", data: { runId: "r1", attempt: 0, modelId: "m" } },
    usage("r1", 5, 0),
    { type: "model.started", data: { runId: "r1", attempt: 1, modelId: "m" } },
    usage("r1", 30, 10),
    { type: "model.settled", data: { runId: "r1", outcome: "completed" } },
  ];
  deepStrictEqual(v27Compaction(events)?.postCompaction, {
    steps: 1,
    inputTokens: 30,
    cachedTokens: 10,
  });
});

test("a step retried across a second compaction counts once, in the later window", () => {
  const events = [
    sessionStart,
    { type: "model.requested", data: { runId: "r1", owner: { turnId: "t0" } } },
    compactionStart("c0", 90_000, 1),
    compactionSettle("c0", "completed", 2),
    { type: "model.started", data: { runId: "r1", attempt: 0, modelId: "m" } },
    usage("r1", 5, 0),
    compactionStart("c1", 90_000, 3),
    compactionSettle("c1", "completed", 4),
    { type: "model.started", data: { runId: "r1", attempt: 1, modelId: "m" } },
    usage("r1", 30, 10),
    { type: "model.settled", data: { runId: "r1", outcome: "completed" } },
  ];
  deepStrictEqual(v27Compaction(events)?.postCompaction, {
    steps: 1,
    inputTokens: 30,
    cachedTokens: 10,
  });
});

test("compaction latency is skipped when a commit time is missing or unparseable", () => {
  const events = [
    sessionStart,
    compactionStart("c0", 1),
    compactionSettle("c0", "completed", 5),
    compactionStart("c1", 2, 6),
    { ...compactionSettle("c1", "completed"), at: "soon" },
    compactionStart("c2", 3, 8),
    compactionSettle("c2", "completed", 9),
  ];
  const metrics = v27Compaction(events);
  deepStrictEqual(metrics?.triggerTokens, [1, 2, 3]);
  deepStrictEqual(metrics?.latencyMs, [1000]);
});

test("compaction metrics are zero without a compaction and absent without a session or on malformed events", () => {
  deepStrictEqual(v27Compaction([sessionStart, ...run("r0", 1, 0)]), {
    count: 0,
    failed: 0,
    triggerTokens: [],
    latencyMs: [],
    postCompaction: { steps: 0, inputTokens: 0, cachedTokens: 0 },
    overflowErrors: 0,
    malformedEvents: 0,
  });
  strictEqual(v27Compaction([]), undefined);
});

test("a malformed event is skipped and counted while the valid events still produce counters", () => {
  const events = [
    sessionStart,
    { type: "context.started", data: { kind: "compaction" } },
    { type: "context.settled", data: { outcome: "completed" } },
    { type: "model.requested", data: { owner: { turnId: "t0" } } },
    { type: "model.started", data: {} },
    { type: "model.settled", data: { outcome: "completed" } },
    {
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId: "bad" },
        usage: { inputTokens: -1, cacheReadTokens: 0 },
      },
    },
    compactionStart("c0", 100, 1),
    compactionSettle("c0", "completed", 3),
  ];
  const metrics = v27Compaction(events);
  strictEqual(metrics?.count, 1);
  deepStrictEqual(metrics?.triggerTokens, [100]);
  deepStrictEqual(metrics?.latencyMs, [2000]);
  strictEqual(metrics?.malformedEvents, 6);
});
