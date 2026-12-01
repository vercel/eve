import { timestamp } from "./events.mjs";

/**
 * @typedef {{
 *   runId: string,
 *   turnId: string | undefined,
 *   changeId: string | undefined,
 *   requested: object,
 *   started: object | undefined,
 *   settled: object | undefined,
 *   usage: object[],
 * }} Run `started` is the run's first `model.started`; a run without one never reached a model.
 * @typedef {{
 *   callId: string,
 *   runId: string | undefined,
 *   parentCallId: string | undefined,
 *   requested: object,
 *   taskStarted: object | undefined,
 *   settled: object | undefined,
 *   end: object | undefined,
 * }} Call `taskStarted` is the `call.started` that handed the call to a task.
 *   `end` is where the call's own work ends: the earlier of `taskStarted` and `settled`.
 */

const earliest = (events = []) =>
  events.reduce(
    (best, event) =>
      !best || (timestamp(event) ?? Infinity) < (timestamp(best) ?? Infinity) ? event : best,
    undefined,
  );

/** Index facts by identity rather than assuming captures arrived in stream order. */
export function indexSession(events) {
  const byType = Map.groupBy(events, (event) => event.type);
  const facts = (type) => byType.get(type) ?? [];
  const group = (type, key) => Map.groupBy(facts(type), (event) => key(event.data ?? {}));
  const identify = (type, field, make) =>
    new Map(
      [...group(type, (data) => data[field])]
        .filter(([id]) => typeof id === "string")
        .map(([id, group]) => [id, make(id, group)]),
    );
  const runIdOf = (data) => data.runId ?? data.owner?.runId;
  const started = group("model.started", runIdOf);
  const settled = group("model.settled", runIdOf);
  const usage = group("usage.recorded", runIdOf);
  const runs = identify("model.requested", "runId", (runId, [requested]) => ({
    runId,
    turnId: requested.data.owner?.turnId,
    changeId: requested.data.owner?.changeId,
    requested,
    started: earliest(started.get(runId)),
    settled: earliest(settled.get(runId)),
    usage: usage.get(runId) ?? [],
  }));
  const handoffs = Map.groupBy(
    facts("call.started").filter((e) => typeof e.data?.taskId === "string"),
    (e) => e.data.callId,
  );
  const ends = group("call.settled", (data) => data.callId);
  const calls = identify("call.requested", "callId", (callId, requests) => {
    const { owner, capability } = requests[0].data;
    const taskStarted = earliest(handoffs.get(callId));
    const settled = earliest(ends.get(callId));
    return {
      callId,
      runId: owner?.runId,
      parentCallId: owner?.callId,
      capability,
      requested: earliest(requests),
      taskStarted,
      settled,
      end: earliest([taskStarted, settled].filter(Boolean)),
    };
  });
  const parts = new Map();
  for (const { type, data = {}, scope } of events) {
    const partId = data?.partId;
    if (type === "content.completed" && typeof partId === "string")
      parts.set(partId, { runId: data.runId, kind: data.kind });
    else if (type === "content.delta" && typeof scope?.runId === "string" && !parts.has(partId))
      parts.set(partId, { runId: scope.runId, kind: data?.kind });
  }
  const tasks = identify("task.started", "taskId", (_, records) => records.at(-1));
  const startingCall = (taskId) => tasks.get(taskId)?.data?.startedBy?.callId;
  const callTurn = (callId) => {
    const seen = new Set();
    for (
      let call = calls.get(callId);
      call && !seen.has(call);
      call = calls.get(call.parentCallId)
    ) {
      if (call.runId !== undefined) return runs.get(call.runId)?.turnId;
      seen.add(call);
    }
  };
  const turnOf = (event) => {
    const data = event?.data ?? {};
    if (typeof data.turnId === "string") return data.turnId;
    const runId = runIdOf(data) ?? parts.get(data.partId)?.runId;
    if (typeof runId === "string") return runs.get(runId)?.turnId;
    const callId = data.callId ?? data.owner?.callId ?? data.subject?.callId;
    if (typeof callId === "string") return callTurn(callId);
    const taskId = data.owner?.taskId ?? data.subject?.taskId;
    return typeof taskId === "string" ? callTurn(startingCall(taskId)) : data.subject?.turnId;
  };
  const runOf = ({ type, data }) => {
    if (type === "content.delta" || type === "content.completed")
      return parts.get(data?.partId)?.runId;
    if (type === "call.input" || type === "call.requested") return calls.get(data?.callId)?.runId;
  };

  // Only deliveries consumed in the starting commit start a turn (not steers).
  const starts = identify("turn.started", "turnId", (_, records) => earliest(records));
  const deliveries = new Map(
    [...starts].map(([id, start]) => {
      const cause = start.data.cause?.deliveryId;
      return [id, new Set(typeof cause === "string" ? [cause] : [])];
    }),
  );
  for (const event of facts("delivery.consumed")) {
    const id = event.data?.turnId;
    const line = starts.get(id)?.meta?.position?.line;
    if (line !== undefined && event.meta?.position?.line === line)
      deliveries.get(id).add(event.data.deliveryId);
  }
  const steps = [...runs.values()].filter(
    (run) => run.turnId !== undefined && run.started !== undefined,
  );
  const children = facts("child.opened")
    .filter((e) => typeof e.data?.sessionId === "string")
    .map((event) => ({
      sessionId: event.data.sessionId,
      callId: event.data.owner?.callId ?? startingCall(event.data.owner?.taskId),
      event,
    }));
  return { runs, calls, parts, steps, children, deliveries, turnOf, runOf };
}

export function sessionFailures(events, index) {
  const failures = [];
  const record = (type, data) => {
    if (data?.outcome === "failed") failures.push({ type, error: data.error ?? {} });
  };
  for (const run of index.steps) record("step.failed", run.settled?.data);
  for (const event of events) {
    if (event.type === "turn.settled") record("turn.failed", event.data);
    if (event.type === "session.ended") record("session.failed", event.data);
  }
  return failures;
}
