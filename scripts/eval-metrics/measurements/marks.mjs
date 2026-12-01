// durable-harness marks have server time `t` and an arrival carrier `via`.
// model.done is the first call request or the last output, which can predate
// the settled record that actually delivered it. See fixtures/durable-harness.
import { hasOwnTime, selectEvents, timestamp, unavailable } from "./events.mjs";
import { indexSession } from "./session.mjs";

const FIRST_TOKEN = new Set(["content.delta", "call.input", "call.requested"]);
const STREAMED_KINDS = new Set(["text", "reasoning"]);

/**
 * @typedef {{ t: number, via: object }} Mark
 * @typedef {{ key: string, turnId: string, request: Mark, firstToken?: Mark, untimed: boolean, done?: Mark, outputs: object[] }} StepMarks
 *   `key` is the run id. `outputs` are the events a client shows: streamed text, or calls starting.
 *   `untimed`: the step streamed output it can't place in time, so it has no first token.
 * @typedef {{ callId: string, runId: string, turnId: string | undefined, start: Mark, end?: Mark }} ToolMarks
 * @typedef {{ turnId: string, started: Mark, deliveries: Set<string>, idle?: Mark, steps: StepMarks[], tools: ToolMarks[] }} TurnMarks
 *   `deliveries` are the deliveries that started the turn.
 * @typedef {{ status: "ready", turns: Map<string, TurnMarks>, carriers: object[] }} SessionMarks
 */

export function sessionMarks(events, { index = indexSession(events), arrival } = {}) {
  const mark = (via) => ({ t: timestamp(via), via });
  const earliest = (a, b) => (!a || b.t < a.t ? b : a);
  const turns = new Map();
  const starts = selectEvents(events, "turn.started");
  for (const event of starts) {
    const started = mark(event);
    if (started.t === undefined) return unavailable("missing-timestamp");
    const turnId = event.data?.turnId;
    if (typeof turnId !== "string") return unavailable("missing-turn-identity");
    if (turns.has(turnId)) return unavailable("ambiguous-turn");
    const deliveries = index.deliveries.get(turnId) ?? new Set();
    turns.set(turnId, { turnId, started, deliveries, steps: [], tools: [] });
  }
  const requests = selectEvents(events, "model.requested").map((e) => e.data?.runId);
  if (requests.length !== new Set(requests).size) return unavailable("ambiguous-step");
  const runs = new Map(index.steps.map((run) => [run.runId, run]));
  const calls = [...index.calls.values()].filter((call) => runs.has(call.runId));
  const ends = selectEvents(events, "turn.settled");
  const completed = (run) => (run.settled?.data?.outcome === "completed" ? run.settled : undefined);
  const endpoints = (start, end) => (end === undefined ? [start] : [start, end]);
  const own = [
    ...starts,
    ...ends,
    ...index.steps.flatMap((run) => endpoints(run.started, completed(run))),
    ...calls.flatMap((call) => endpoints(call.requested, call.end)),
  ];
  if (own.some((e) => timestamp(e) === undefined)) return unavailable("missing-timestamp");
  const isOutput = (e) =>
    FIRST_TOKEN.has(e.type) || (e.type === "content.completed" && e.data?.kind === "text");
  const seen = Map.groupBy(events.filter(isOutput), (e) => index.runOf(e));
  for (const [id, outputs] of seen) {
    if (!runs.has(id)) continue;
    const streamed = outputs.filter(
      (e) => e.type !== "content.delta" || STREAMED_KINDS.has(partKind(index, e)),
    );
    if (streamed.some((e) => hasOwnTime(e) && timestamp(e) === undefined))
      return unavailable("missing-timestamp");
    seen.set(id, streamed);
  }
  const timeOf = progressClock(events, own, arrival);
  for (const { runId: key, turnId, started, settled } of runs.values()) {
    const records = seen.get(key) ?? [];
    const timed = records.map((via) => ({ t: timeOf(via), via }));
    const tokens = timed.filter((m) => FIRST_TOKEN.has(m.via.type));
    const untimed = tokens.some((m) => m.t === undefined);
    const firstToken = untimed ? undefined : tokens.reduce(earliest, undefined);
    const step = {
      key,
      turnId,
      request: mark(started),
      outputs: records.filter((e) => isVisibleOutput(e, index)),
      firstToken,
      untimed,
    };
    const requested = timed
      .filter((m) => m.via.type === "call.requested" && m.t !== undefined)
      .reduce(earliest, undefined);
    if (requested) step.done = requested;
    else if (settled?.data?.outcome === "completed") {
      const times = timed.map((m) => m.t).filter((t) => t !== undefined);
      step.done = {
        t: times.length ? times.reduce((a, b) => Math.max(a, b)) : timestamp(settled),
        via: settled,
      };
    }
    turns.get(turnId)?.steps.push(step);
  }
  for (const event of ends) {
    const turn = turns.get(event.data?.turnId);
    if (turn) turn.idle = earliest(turn.idle, mark(event));
  }
  for (const { callId, runId, requested, end } of calls) {
    const { turnId } = runs.get(runId);
    turns
      .get(turnId)
      ?.tools.push({ callId, runId, turnId, start: mark(requested), end: end && mark(end) });
  }
  const carriers = new Set();
  for (const turn of turns.values()) {
    turn.steps.sort((a, b) => a.request.t - b.request.t);
    turn.tools.sort((a, b) => a.start.t - b.start.t);
    if (turn.idle) carriers.add(turn.idle.via);
    for (const [, , mark] of workMarks(turn)) carriers.add(mark.via);
  }
  return { status: "ready", turns, carriers: [...carriers] };
}

// A delta lies between the surrounding commits. Use the next commit's delivery
// lag, or the smallest lag of any mark carrier when there is no later commit.
function progressClock(events, carriers, arrival) {
  if (arrival === undefined) return (event) => (hasOwnTime(event) ? timestamp(event) : undefined);
  const lag = (event) => arrival(event) - timestamp(event);
  const lags = carriers.map(lag).filter(Number.isFinite);
  const offset = lags.length ? Math.min(...lags) : undefined;
  const position = (event) => {
    const { line, index } = event.meta?.position ?? {};
    return Number.isInteger(line) && Number.isInteger(index) ? line * 1e6 + index : undefined;
  };
  const ordered = events
    .filter((e) => position(e) !== undefined)
    .sort((a, b) => position(a) - position(b));
  let next;
  const following = new Map();
  for (let i = ordered.length - 1; i >= 0; i--) {
    const event = ordered[i];
    if (!hasOwnTime(event)) following.set(event, next);
    else if (timestamp(event) !== undefined) next = event;
  }
  return (event) => {
    if (hasOwnTime(event)) return timestamp(event);
    const at = arrival(event);
    if (!Number.isFinite(at)) return undefined;
    const commit = following.get(event);
    const nextLag = commit && lag(commit);
    const delay = Number.isFinite(nextLag) ? nextLag : offset;
    if (delay === undefined) return undefined;
    return Math.min(
      Math.max(at - delay, timestamp(event) ?? -Infinity),
      timestamp(commit) ?? Infinity,
    );
  };
}

function partKind(index, event) {
  return index.parts.get(event.data?.partId)?.kind ?? event.data?.kind;
}

function isVisibleOutput(event, index) {
  if (event.type === "content.delta")
    return (
      partKind(index, event) === "text" &&
      typeof event.data?.delta === "string" &&
      event.data.delta.length > 0
    );
  return event.type === "call.requested";
}

function* workMarks(turn) {
  for (const step of turn.steps) {
    yield ["model.request", step.key, step.request];
    if (step.firstToken) yield ["model.first_token", step.key, step.firstToken];
    if (step.done) yield ["model.done", step.key, step.done];
  }
  for (const tool of turn.tools) {
    yield ["tool.start", tool.callId, tool.start];
    if (tool.end) yield ["tool.end", tool.callId, tool.end];
  }
}

/** durable-harness's flat mark representation. */
export function listMarks(marks) {
  return [...marks.turns.values()].flatMap((turn) => {
    const work = [...workMarks(turn)].map(([name, key, { t }]) => ({ name, key, t }));
    if (turn.idle) work.push({ name: "idle", key: null, t: turn.idle.t });
    return work;
  });
}

export function toolBatches(turn) {
  return [...Map.groupBy(turn.tools, (tool) => tool.runId).values()];
}

/** When the work just before a batch of tools ended: the step that asked for it, or an earlier tool. */
export function hopStart(turn, batch) {
  const ends = [
    ...turn.steps.map((step) => step.done?.t),
    ...turn.tools.filter((other) => !batch.includes(other)).map((other) => other.end?.t),
  ].filter((t) => t !== undefined && t <= batch[0].start.t);
  return ends.length === 0 ? undefined : Math.max(...ends);
}
