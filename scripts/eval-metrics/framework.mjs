// Framework overhead: the time and durable work in an eval attempt that is
// neither the model nor the tools. Definitions follow durable-harness's
// /compare page (packages/demo-ui/src/compare-glossary.ts at
// METRIC_DEFINITIONS.commit in standard.mjs), so a value here means what the
// same name means there, except as noted below. fixtures/durable-harness/
// holds the conformance data.
//
// One deliberate difference: /compare subtracts every tool's full duration,
// so time that concurrent tools share is subtracted once per tool, and a
// turn's overhead can go negative. Here concurrent tools count once
// (the time at least one was running), and tool hops are measured per batch
// (the calls one model step requested), since the next model call waits for
// the whole batch. For a single tool both give the same value. A compaction's
// summary run is model work, so compaction time is overhead in none of them.
//
// Per-occurrence metrics (per turn, step, batch, or send) are the attempt's p50,
// with `count` and the raw `samples` so quantiles can be recomputed across
// attempts. An occurrence the definition does not cover (a tool that ended
// its turn has no next model call) is left out, never estimated.
import {
  eventKey,
  notApplicable,
  selectEvents,
  timestamp,
  unavailable,
} from "./measurements/events.mjs";
import {
  clipIntervals,
  coveredLengthBetween,
  subtractIntervals,
} from "./measurements/intervals.mjs";
import { hopStart, toolBatches } from "./measurements/marks.mjs";

const spans = (tools) => tools.map((tool) => ({ startAt: tool.start.t, endAt: tool.end.t }));

/** Time at least one of `tools` was running, so concurrent calls count once. */
function toolTime(tools) {
  return coveredLengthBetween(spans(tools));
}

/** Compaction time between two server times, outside `excluding`. */
function compactionTime(compactions, startAt, endAt, excluding = []) {
  if (!(endAt > startAt)) return 0;
  return coveredLengthBetween(compactions, { within: [{ startAt, endAt }], excluding });
}

/** A root whose marks or compactions can't be read, as the measurement to report. */
function unreadable(roots) {
  for (const { marks, timeline } of roots) {
    if (marks.status !== "ready") return marks;
    if (timeline.compactions.status !== "ready") return timeline.compactions;
  }
  return undefined;
}

/** The latest end in a batch whose calls all ended, else undefined. */
function batchEnd(batch) {
  if (batch.some((tool) => tool.end === undefined)) return undefined;
  return Math.max(...batch.map((tool) => tool.end.t));
}

/**
 * Server-clock phase occurrences with both exact wall durations (matching
 * durable-harness /compare) and their disjoint time windows for CPU attribution.
 *
 * @param {{ sessionId: string, events: object[], index: ReturnType<typeof import("./measurements/session.mjs").indexSession>, marks: ReturnType<typeof import("./measurements/marks.mjs").sessionMarks>, timeline: { compactions: object } }[]} roots
 * @param {Map<string, object[]>} bySession every captured session's events
 */
export function collectServerPhaseOccurrences(roots, bySession) {
  const broken = unreadable(roots);
  if (broken !== undefined) return { status: "broken", measurement: broken };
  const preModel = [];
  const modelStart = [];
  const toolHop = [];
  const finalize = [];
  const agentStart = [];
  let missingChild = false;
  // Before v27 a step had one start, upgraded to a request and a start at the
  // same instant, so the work between them was not recorded.
  const predatesModelStart = roots.some(({ events }) =>
    events.some((event) => typeof event.meta?.id === "string"),
  );
  for (const { index, marks, timeline } of roots) {
    const compactions = timeline.compactions.intervals;
    // From the run's request to its provider call: model selection, the step's
    // tool catalog, and preparing the call.
    for (const run of index.steps) {
      const requestedAt = timestamp(run.requested);
      const startedAt = timestamp(run.started);
      if (requestedAt === undefined || startedAt === undefined) continue;
      modelStart.push({
        wallMs: startedAt - requestedAt - compactionTime(compactions, requestedAt, startedAt),
        windows: subtractIntervals([{ startAt: requestedAt, endAt: startedAt }], compactions),
      });
    }
    for (const turn of marks.turns.values()) {
      const [first] = turn.steps;
      if (first !== undefined)
        preModel.push({
          wallMs:
            first.request.t -
            turn.started.t -
            compactionTime(compactions, turn.started.t, first.request.t),
          windows: subtractIntervals(
            [{ startAt: turn.started.t, endAt: first.request.t }],
            compactions,
          ),
        });

      // A tool that ends its turn finishes the turn's work, so finalization
      // starts at the later of the last model.done and the last tool.end.
      const workEnds = [
        ...turn.steps.map((step) => step.done?.t),
        ...turn.tools.map((tool) => tool.end?.t),
      ].filter((t) => t !== undefined);
      if (turn.idle !== undefined && workEnds.length > 0) {
        const startAt = Math.max(...workEnds);
        finalize.push({
          wallMs: turn.idle.t - startAt,
          windows: turn.idle.t > startAt ? [{ startAt, endAt: turn.idle.t }] : [],
        });
      }

      for (const batch of toolBatches(turn)) {
        const end = batchEnd(batch);
        if (end === undefined) continue;
        const hop = hopStart(turn, batch);
        const next = turn.steps.find((step) => step.request.t >= end);
        if (hop === undefined || next === undefined) continue;
        const batchSpans = spans(batch);
        toolHop.push({
          wallMs:
            next.request.t -
            hop -
            toolTime(batch) -
            compactionTime(compactions, hop, next.request.t, batchSpans),
          windows: subtractIntervals(
            [{ startAt: hop, endAt: next.request.t }],
            [...batchSpans, ...compactions],
          ),
        });
      }
    }

    const toolStarts = new Map(
      [...marks.turns.values()].flatMap((turn) => turn.tools.map((tool) => [tool.callId, tool])),
    );
    for (const opened of index.children) {
      const call = toolStarts.get(opened.callId);
      const child = bySession.get(opened.sessionId);
      if (call === undefined) continue;
      if (child === undefined) {
        missingChild = true;
        continue;
      }
      const childStarts = selectEvents(child, "turn.started")
        .map(timestamp)
        .filter((t) => t !== undefined);
      if (childStarts.length === 0) missingChild = true;
      else {
        const endAt = Math.min(...childStarts);
        agentStart.push({
          wallMs: endAt - call.start.t,
          windows: endAt > call.start.t ? [{ startAt: call.start.t, endAt }] : [],
        });
      }
    }
  }
  return {
    status: "ready",
    predatesModelStart,
    missingChild,
    phases: {
      pre_model: preModel,
      model_start: modelStart,
      tool_hop: toolHop,
      finalize,
      agent_start: agentStart,
    },
  };
}

/**
 * Server-clock parts, from the root sessions' marks.
 *
 * @param {{ sessionId: string, events: object[], index: ReturnType<typeof import("./measurements/session.mjs").indexSession>, marks: ReturnType<typeof import("./measurements/marks.mjs").sessionMarks>, timeline: { compactions: object } }[]} roots
 * @param {Map<string, object[]>} bySession every captured session's events
 */
export function serverOverheads(roots, bySession) {
  const collected = collectServerPhaseOccurrences(roots, bySession);
  if (collected.status !== "ready") {
    return Object.fromEntries(
      ["pre_model_ms", "model_start_ms", "tool_hop_ms", "finalize_ms", "agent_start_ms"].map(
        (name) => [`overhead.${name}`, collected.measurement],
      ),
    );
  }
  const { phases, predatesModelStart, missingChild } = collected;
  const walls = (list) => list.map((item) => item.wallMs);
  return {
    "overhead.pre_model_ms": perOccurrence(walls(phases.pre_model), "no-model-steps"),
    "overhead.model_start_ms": predatesModelStart
      ? unavailable("predates-model-start")
      : perOccurrence(walls(phases.model_start), "no-model-steps"),
    "overhead.tool_hop_ms": perOccurrence(walls(phases.tool_hop), "no-tool-hops"),
    "overhead.finalize_ms": perOccurrence(walls(phases.finalize), "no-finished-turns"),
    "overhead.agent_start_ms":
      phases.agent_start.length === 0 && missingChild
        ? unavailable("missing-child-session")
        : perOccurrence(walls(phases.agent_start), "no-agent-starts"),
  };
}

const CLIENT_METRICS = [
  "overhead.first_output_ms",
  "overhead.turn_ms",
  "overhead.tool_call_ms",
  "session.not_ready_ms",
  "session.create_ms",
];

/**
 * Client-clock phase occurrences with both exact wall durations and disjoint
 * server-timeline windows for CPU attribution.
 *
 * @param {ReturnType<typeof readClock>} clock
 * @param {{ sessionId: string, marks: object, timeline: { compactions: object } }[]} roots
 */
export function collectClientPhaseOccurrences(clock, roots) {
  if (clock === undefined)
    return { status: "broken", measurement: unavailable("missing-client-clock") };
  const broken = unreadable(roots);
  if (broken !== undefined) return { status: "broken", measurement: broken };

  const firstOutput = [];
  const turnOverhead = [];
  const toolCall = [];
  const notReady = [];
  const create = [];
  for (const { sessionId, marks, timeline } of roots) {
    const sends = clock.sends.get(sessionId) ?? [];
    for (const send of sends) {
      if (send.kind === "prewarm" || send.kind === "create") {
        create.push({
          wallMs: send.acceptedAt - send.startedAt,
          windows:
            send.acceptedAt > send.startedAt
              ? [{ startAt: send.startedAt, endAt: send.acceptedAt }]
              : [],
        });
      }
      if (send.kind === "message") notReady.push(send.notReadyMs);
    }
    const arrival = (event) => clock.arrivals.get(eventKey(sessionId, event));
    const lags = marks.carriers
      .map((event) => arrival(event) - timestamp(event))
      .filter((lag) => Number.isFinite(lag));
    if (lags.length === 0) continue;
    const offset = Math.min(...lags);

    const turns = [...marks.turns.values()].sort((a, b) => a.started.t - b.started.t);
    for (const send of sends) {
      // A message starts the turn that carries its delivery (a steer joins a
      // running turn and starts none); a session created with a message
      // starts with that message's turn.
      const turn =
        send.kind === "create"
          ? turns[0]
          : send.kind === "message"
            ? turns.find((candidate) => candidate.deliveries.has(send.deliveryId))
            : undefined;
      if (turn === undefined) continue;
      const measuredTurn = measureTurn(turn, send.startedAt + send.notReadyMs, {
        arrival,
        offset,
        compactions: timeline.compactions.intervals,
      });
      if (measuredTurn === undefined) continue;
      if (measuredTurn.firstOutput !== undefined) firstOutput.push(measuredTurn.firstOutput);
      if (measuredTurn.turn !== undefined) turnOverhead.push(measuredTurn.turn);
      toolCall.push(...measuredTurn.tools);
    }
  }
  return {
    status: "ready",
    notReady,
    phases: {
      first_output: firstOutput,
      turn: turnOverhead,
      tool_call: toolCall,
      session_create: create,
    },
  };
}

/**
 * Headline metrics on the eval client's clock, as /compare measures them from
 * the page. `sent` is the accepted attempt of a send; time spent retrying
 * `409 session_not_ready` before it is `session.not_ready_ms` and in no other
 * number. A session created with its first message has no prewarm, so that
 * turn's numbers include creating it. Server times map onto the client clock
 * with the smallest delivery lag (`arrival − meta.at`) the session's marks had.
 *
 * @param {ReturnType<typeof readClock>} clock
 * @param {{ sessionId: string, marks: object }[]} roots
 */
export function clientOverheads(clock, roots) {
  const collected = collectClientPhaseOccurrences(clock, roots);
  if (collected.status !== "ready") return everyClientMetric(collected.measurement);
  const { phases, notReady } = collected;
  const walls = (list) => list.map((item) => item.wallMs);
  return {
    "overhead.first_output_ms": perOccurrence(walls(phases.first_output), "no-sent-turns"),
    "overhead.turn_ms": perOccurrence(walls(phases.turn), "no-sent-turns"),
    "overhead.tool_call_ms": perOccurrence(walls(phases.tool_call), "no-tool-hops"),
    "session.not_ready_ms": perOccurrence(notReady, "no-message-sends"),
    "session.create_ms": perOccurrence(walls(phases.session_create), "no-created-sessions"),
  };
}

function measureTurn(turn, sent, { arrival, offset, compactions }) {
  const idleAt = turn.idle === undefined ? undefined : arrival(turn.idle.via);
  const inWindow = (at) => at !== undefined && at >= sent && (idleAt === undefined || at <= idleAt);
  // Outputs as the client shows them: streamed text, or a tool starting.
  const outputs = [];
  for (const step of turn.steps) {
    for (const event of step.outputs ?? []) {
      const at = arrival(event);
      if (inWindow(at)) outputs.push({ at, step: step.key });
    }
  }
  outputs.sort((a, b) => a.at - b.at);
  const calls = turn.steps
    .map((step) => ({
      step,
      reqAt: arrival(step.request.via),
      doneAt: step.done && arrival(step.done.via),
    }))
    .filter(({ reqAt }) => inWindow(reqAt));
  // The model's own time to the output the client saw: to its first token,
  // or to its end when that output only appeared once it was done.
  const visibleModelMs = (call, outAt) => {
    if (call === undefined) return undefined;
    const { step, doneAt } = call;
    if (step.done !== undefined && doneAt !== undefined && doneAt <= outAt)
      return step.done.t - step.request.t;
    return step.firstToken === undefined ? undefined : step.firstToken.t - step.request.t;
  };

  const result = { tools: [] };
  const [firstOut] = outputs;
  if (firstOut !== undefined) {
    const before = calls.filter(({ reqAt }) => reqAt <= firstOut.at);
    const call =
      before
        .filter(({ step }) => step.firstToken !== undefined || step.done !== undefined)
        .at(-1) ?? before.at(-1);
    const modelMs = visibleModelMs(call, firstOut.at);
    if (modelMs !== undefined) {
      result.firstOutput = {
        wallMs:
          firstOut.at -
          sent -
          modelMs -
          compactionTime(compactions, turn.started.t, call.step.request.t),
        windows: subtractIntervals(
          [{ startAt: sent, endAt: firstOut.at }],
          [
            { startAt: call.step.request.t, endAt: call.step.request.t + modelMs },
            ...clipIntervals(compactions, turn.started.t, call.step.request.t),
          ],
        ),
      };
    }
  }

  if (idleAt !== undefined && calls.length > 0 && calls.every(({ step }) => step.done)) {
    const modelSum = calls.reduce((sum, { step }) => sum + step.done.t - step.request.t, 0);
    const tools = turn.tools.filter(
      (tool) => tool.end !== undefined && inWindow(arrival(tool.start.via)),
    );
    const models = calls.map(({ step }) => ({ startAt: step.request.t, endAt: step.done.t }));
    const toolSpans = spans(tools);
    const compactionMs = compactionTime(compactions, turn.started.t, turn.idle.t, [
      ...models,
      ...toolSpans,
    ]);
    result.turn = {
      wallMs: idleAt - sent - modelSum - toolTime(tools) - compactionMs,
      windows: subtractIntervals(
        [{ startAt: sent, endAt: idleAt }],
        [...models, ...toolSpans, ...clipIntervals(compactions, turn.started.t, turn.idle.t)],
      ),
    };
  }

  for (const batch of toolBatches(turn)) {
    const batchStep = batch[0].runId;
    const startAt = arrival(batch[0].start.via);
    const end = batchEnd(batch);
    if (end === undefined || !inWindow(startAt)) continue;
    // The requesting step can still stream between its calls (its later
    // requests, text flushed before each one); the next output is past it.
    const nextOut = outputs.find(({ at, step }) => at >= startAt && step !== batchStep);
    if (nextOut === undefined) continue;
    const next =
      calls.find(({ step, reqAt }) => step.request.t >= end && reqAt <= nextOut.at) ??
      calls.find(({ reqAt }) => reqAt >= startAt && reqAt <= nextOut.at);
    const nextModelMs = visibleModelMs(next, nextOut.at);
    if (nextModelMs === undefined) continue;
    const hop = hopStart(turn, batch);
    const batchSpans = spans(batch);
    const compactionMs = compactionTime(compactions, hop ?? end, next.step.request.t, batchSpans);
    const wallMs =
      hop === undefined
        ? nextOut.at - (end + offset) - nextModelMs - compactionMs
        : nextOut.at - (hop + offset) - toolTime(batch) - nextModelMs - compactionMs;
    const startServerAt = hop ?? end;
    const endServerAt = nextOut.at - offset;
    result.tools.push({
      wallMs,
      windows: subtractIntervals(
        [{ startAt: startServerAt, endAt: endServerAt }],
        [
          ...(hop === undefined ? [] : batchSpans),
          { startAt: next.step.request.t, endAt: next.step.request.t + nextModelMs },
          ...clipIntervals(compactions, startServerAt, next.step.request.t),
        ],
      ),
    });
  }
  return result;
}

/**
 * Arrival time of every captured event (the earliest, across repeated
 * captures) and every session's sends, or undefined when the artifact
 * predates client timing.
 *
 * @param {object[]} sessionEntries the artifact's raw `result.sessions`
 */
export function readClock(sessionEntries) {
  const withClock = (sessionEntries ?? []).filter(
    (entry) =>
      Array.isArray(entry?.clock?.receivedAt) &&
      entry.clock.receivedAt.length === entry.events?.length,
  );
  if (withClock.length === 0) return undefined;
  const arrivals = new Map();
  const sends = new Map();
  for (const entry of withClock) {
    entry.events.forEach((event, index) => {
      const at = entry.clock.receivedAt[index];
      const id = eventKey(entry.sessionId, event);
      if (id === undefined || !Number.isFinite(at)) return;
      arrivals.set(id, Math.min(arrivals.get(id) ?? Infinity, at));
    });
    const valid = (entry.clock.sends ?? []).filter(
      (send) =>
        Number.isFinite(send?.startedAt) &&
        Number.isFinite(send?.acceptedAt) &&
        Number.isFinite(send?.notReadyMs),
    );
    sends.set(entry.sessionId, [...(sends.get(entry.sessionId) ?? []), ...valid]);
  }
  return { arrivals, sends };
}

function everyClientMetric(measurement) {
  return Object.fromEntries(CLIENT_METRICS.map((key) => [key, measurement]));
}

const DURABILITY_METRICS = [
  "durability.workflow_steps_per_turn",
  "durability.step_input_bytes_per_turn",
  "durability.step_output_bytes_per_turn",
  "durability.workflow_steps_per_model_step",
];

/**
 * Durable work from the world probe: the workflow event log of each root
 * session's run (a session id is its run id), exported by the run job with
 * each payload's stored size in place of the payload. A step whose payload
 * the world no longer holds (a purged run) makes the bytes unknown, not zero.
 * Every turn runs at least one workflow step, so a session with turns whose
 * run logged none is an incomplete export, not zero durable work.
 *
 * @param {{ sessionId: string, events: object[] }[]} roots
 * @param {Map<string, { events: object[] }> | undefined} world
 */
export function durability(roots, world) {
  if (world === undefined) return everyDurabilityMetric(unavailable("missing-world-probe"));
  let steps = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  let turns = 0;
  let modelSteps = 0;
  for (const { sessionId, events, index } of roots) {
    const run = world.get(sessionId);
    if (!Array.isArray(run?.events)) return everyDurabilityMetric(unavailable("missing-world-run"));
    const sessionTurns = selectEvents(events, "turn.started").length;
    let sessionSteps = 0;
    for (const event of run.events) {
      if (event?.eventType === "step_created") {
        sessionSteps += 1;
        const bytes = event.payloadBytes?.input;
        if (bytes === undefined) return everyDurabilityMetric(unavailable("missing-step-payload"));
        inputBytes += bytes;
      } else if (event?.eventType === "step_completed") {
        const bytes = event.payloadBytes?.result;
        if (bytes === undefined) return everyDurabilityMetric(unavailable("missing-step-payload"));
        outputBytes += bytes;
      }
    }
    if (sessionTurns > 0 && sessionSteps === 0)
      return everyDurabilityMetric(unavailable("empty-world-run"));
    steps += sessionSteps;
    turns += sessionTurns;
    modelSteps += index.steps.length;
  }
  const perTurn = (value) => (turns === 0 ? notApplicable("no-turns") : measured(value / turns));
  return {
    "durability.workflow_steps_per_turn": perTurn(steps),
    "durability.step_input_bytes_per_turn": perTurn(inputBytes),
    "durability.step_output_bytes_per_turn": perTurn(outputBytes),
    "durability.workflow_steps_per_model_step":
      modelSteps === 0 ? notApplicable("no-model-steps") : measured(steps / modelSteps),
  };
}

function everyDurabilityMetric(measurement) {
  return Object.fromEntries(DURABILITY_METRICS.map((key) => [key, measurement]));
}

function measured(value) {
  return { status: "measured", value };
}

function perOccurrence(samples, reason) {
  if (samples.length === 0) return notApplicable(reason);
  return { status: "measured", value: median(samples), count: samples.length, samples };
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
