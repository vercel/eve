// Overhead follows durable-harness /compare, except that concurrent tool time
// counts once, tool hops sample whole batches, and compaction is model work.
import { client, collectSamples, durable, mapFields, measured, server } from "./schema.mjs";
import {
  eventKey,
  notApplicable,
  selectEvents,
  timestamp,
  unavailable,
} from "./measurements/events.mjs";
import { coveredLengthBetween } from "./measurements/intervals.mjs";
import { hopStart, toolBatches } from "./measurements/marks.mjs";

export { median } from "./schema.mjs";

const spans = (tools) => tools.map((tool) => ({ startAt: tool.start.t, endAt: tool.end.t }));

// Clip compaction to the interval and exclude work already charged elsewhere.
const compactionClock =
  (intervals) =>
  (startAt, endAt, excluding = []) =>
    endAt > startAt
      ? coveredLengthBetween(intervals, { within: [{ startAt, endAt }], excluding })
      : 0;

function unreadable(roots) {
  for (const { marks, timeline } of roots) {
    if (marks.status !== "ready") return marks;
    if (timeline.compactions.status !== "ready") return timeline.compactions;
  }
}

/** A hop can only start once every tool in the requesting step's batch has finished. */
function* finishedBatches(turn) {
  for (const batch of toolBatches(turn)) {
    if (batch.some((tool) => tool.end === undefined)) continue;
    const intervals = spans(batch);
    yield {
      first: batch[0],
      intervals,
      end: Math.max(...intervals.map((i) => i.endAt)),
      hop: hopStart(turn, batch),
      duration: coveredLengthBetween(intervals),
    };
  }
}

export function serverOverheads(roots, bySession) {
  return collectSamples(server, (bins) => {
    const broken = unreadable(roots);
    if (broken) return broken;
    let missingChild = false;
    // Before v27 a step had one start, upgraded to a request and a start at the
    // same instant, so the work between them was not recorded.
    const predatesModelStart = roots.some(({ events }) =>
      events.some((event) => typeof event.meta?.id === "string"),
    );
    for (const { index, marks, timeline } of roots) {
      const compacted = compactionClock(timeline.compactions.intervals);
      const gap = (start, end) => end - start - compacted(start, end);
      for (const run of index.steps) {
        const start = timestamp(run.requested);
        const end = timestamp(run.started);
        if (start !== undefined && end !== undefined)
          bins["overhead.model_start_ms"].push(gap(start, end));
      }
      for (const turn of marks.turns.values()) {
        const [first] = turn.steps;
        if (first) bins["overhead.pre_model_ms"].push(gap(turn.started.t, first.request.t));
        const ends = [
          ...turn.steps.map((s) => s.done?.t),
          ...turn.tools.map((t) => t.end?.t),
        ].filter((t) => t !== undefined);
        if (turn.idle && ends.length)
          bins["overhead.finalize_ms"].push(turn.idle.t - Math.max(...ends));
        for (const { end, hop, duration, intervals } of finishedBatches(turn)) {
          const next = turn.steps.find((step) => step.request.t >= end)?.request.t;
          if (hop !== undefined && next !== undefined)
            bins["overhead.tool_hop_ms"].push(
              next - hop - duration - compacted(hop, next, intervals),
            );
        }
      }
      const toolStarts = new Map(
        [...marks.turns.values()].flatMap((turn) => turn.tools.map((tool) => [tool.callId, tool])),
      );
      for (const opened of index.children) {
        const call = toolStarts.get(opened.callId);
        const child = bySession.get(opened.sessionId);
        if (call === undefined) continue;
        const childStarts = selectEvents(child ?? [], "turn.started")
          .map(timestamp)
          .filter((t) => t !== undefined);
        if (childStarts.length === 0) missingChild = true;
        else bins["overhead.agent_start_ms"].push(Math.min(...childStarts) - call.start.t);
      }
    }
    if (predatesModelStart) bins["overhead.model_start_ms"] = unavailable("predates-model-start");
    if (!bins["overhead.agent_start_ms"].length && missingChild)
      bins["overhead.agent_start_ms"] = unavailable("missing-child-session");
  });
}

/** The accepted send excludes retries. Map server marks onto the client clock
 * with the smallest observed delivery lag; a steer never starts a new turn. */
export function clientOverheads(clock, roots) {
  return collectSamples(client, (bins) => {
    if (clock === undefined) return unavailable("missing-client-clock");
    const broken = unreadable(roots);
    if (broken) return broken;
    for (const { sessionId, marks, timeline } of roots) {
      const sends = clock.sends.get(sessionId) ?? [];
      const arrival = (event) => clock.arrivals.get(eventKey(sessionId, event));
      const lags = marks.carriers.map((e) => arrival(e) - timestamp(e)).filter(Number.isFinite);
      const offset = Math.min(...lags);
      const turns = lags.length
        ? [...marks.turns.values()].sort((a, b) => a.started.t - b.started.t)
        : [];
      const compacted = compactionClock(timeline.compactions.intervals);
      for (const send of sends) {
        let turn;
        if (send.kind === "create" || send.kind === "prewarm")
          bins["session.create_ms"].push(send.acceptedAt - send.startedAt);
        if (send.kind === "create") turn = turns[0];
        if (send.kind === "message") {
          bins["session.not_ready_ms"].push(send.notReadyMs);
          turn = turns.find((candidate) => candidate.deliveries.has(send.deliveryId));
        }
        if (turn && lags.length)
          measureTurn(bins, turn, send.startedAt + send.notReadyMs, arrival, offset, compacted);
      }
    }
  });
}

function measureTurn(bins, turn, sent, arrival, offset, compacted) {
  const received = (mark) => mark && arrival(mark.via);
  const idleAt = received(turn.idle);
  const inWindow = (at) => at !== undefined && at >= sent && (idleAt === undefined || at <= idleAt);
  const requestsAt = (step) => received(step.request);
  const calls = turn.steps.filter((step) => inWindow(requestsAt(step)));
  const outputs = turn.steps
    .flatMap(({ key, outputs }) => (outputs ?? []).map((event) => ({ at: arrival(event), key })))
    .filter(({ at }) => inWindow(at))
    .sort((a, b) => a.at - b.at);
  // Subtract the model work visible by this output: its whole call if already
  // done, otherwise only until its first token.
  function recordOutput(series, out, step, elapsed, start, excluding) {
    if (!step) return;
    const model = received(step.done) <= out.at ? step.done : step.firstToken;
    if (model)
      series.push(
        elapsed - (model.t - step.request.t) - compacted(start, step.request.t, excluding),
      );
  }
  const [first] = outputs;
  if (first) {
    const before = calls.filter((step) => requestsAt(step) <= first.at);
    const step = before.findLast((step) => step.firstToken || step.done) ?? before.at(-1);
    recordOutput(bins["overhead.first_output_ms"], first, step, first.at - sent, turn.started.t);
  }
  if (idleAt !== undefined && calls.length && calls.every((step) => step.done)) {
    const models = calls.map((step) => ({ startAt: step.request.t, endAt: step.done.t }));
    const modelMs = models.reduce((sum, { startAt, endAt }) => sum + endAt - startAt, 0);
    const tools = spans(turn.tools.filter((tool) => tool.end && inWindow(received(tool.start))));
    const compactionMs = compacted(turn.started.t, turn.idle.t, [...models, ...tools]);
    bins["overhead.turn_ms"].push(
      idleAt - sent - modelMs - coveredLengthBetween(tools) - compactionMs,
    );
  }
  for (const { first, end, hop, duration, intervals } of finishedBatches(turn)) {
    const at = received(first.start);
    if (!inWindow(at)) continue;
    const out = outputs.find((output) => output.at >= at && output.key !== first.runId);
    if (!out) continue;
    const next =
      calls.find((step) => step.request.t >= end && requestsAt(step) <= out.at) ??
      calls.find((step) => requestsAt(step) >= at && requestsAt(step) <= out.at);
    const start = hop ?? end;
    const elapsed = out.at - (start + offset) - (hop === undefined ? 0 : duration);
    recordOutput(bins["overhead.tool_call_ms"], out, next, elapsed, start, intervals);
  }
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

/** World probes store step payload sizes. Missing payloads and turns with no
 * recorded workflow work indicate incomplete exports, never measured zeros. */
export function durability(roots, world) {
  const missing = (reason) => {
    const failure = unavailable(reason);
    return mapFields(durable, () => failure);
  };
  if (world === undefined) return missing("missing-world-probe");
  const totals = { steps: 0, input: 0, result: 0, turns: 0, modelSteps: 0 };
  for (const { sessionId, events, index } of roots) {
    const run = world.get(sessionId);
    if (!Array.isArray(run?.events)) return missing("missing-world-run");
    const turns = selectEvents(events, "turn.started").length;
    const before = totals.steps;
    for (const event of run.events) {
      let field;
      if (event?.eventType === "step_created") {
        totals.steps++;
        field = "input";
      } else if (event?.eventType === "step_completed") field = "result";
      else continue;
      const bytes = event.payloadBytes?.[field];
      if (bytes === undefined) return missing("missing-step-payload");
      totals[field] += bytes;
    }
    if (turns && totals.steps === before) return missing("empty-world-run");
    totals.turns += turns;
    totals.modelSteps += index.steps.length;
  }
  return mapFields(durable, ([, numerator, denominator]) =>
    totals[denominator]
      ? measured(totals[numerator] / totals[denominator])
      : notApplicable(denominator === "turns" ? "no-turns" : "no-model-steps"),
  );
}
