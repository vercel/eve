// eve v27 stored stream lines (protocol/session-events/envelope.ts). A cursor counts
// stored lines, never facts, progress deltas, or HTTP transport records.
export function acceptV27Record(state, record) {
  if (record?.$eve === "position") {
    if (!Number.isSafeInteger(record.next) || record.next < state.cursor)
      throw new Error("invalid stream position");
    state.cursor = record.next;
    return [];
  }
  if (typeof record?.$eve === "string") return [];
  if (
    record &&
    typeof record === "object" &&
    !Array.isArray(record) &&
    ((Array.isArray(record.facts) && typeof record.at === "string") ||
      (record.progress && typeof record.progress === "object"))
  ) {
    state.cursor++;
    if (Array.isArray(record.facts)) {
      if (!record.facts.length || !record.facts.every((f) => typeof f?.type === "string"))
        throw new Error("invalid commit facts");
      return record.facts.map((fact) => ({ ...fact, at: record.at }));
    }
    return [];
  }
  throw new Error("invalid v27 stream record");
}

export function v27Boundary(event) {
  return (
    event.type === "session.ended" ||
    event.type === "turn.settled" ||
    (event.type === "turn.paused" && event.data?.awaiting?.length > 0)
  );
}

export function v27FinalMessage(events) {
  const settled = events.findLast((e) => e.type === "turn.settled");
  if (!settled || settled.data?.outcome !== "completed") return undefined;
  const parts = settled.data.reply;
  if (!Array.isArray(parts)) return undefined;
  const byId = new Map(
    events.filter((e) => e.type === "content.completed").map((e) => [e.data?.partId, e]),
  );
  const referenced = parts.map((id) => byId.get(id));
  if (referenced.some((e) => !e)) return undefined;
  const texts = referenced
    .filter(
      (e) =>
        e.data?.kind === "text" && e.data.phase === "reply" && typeof e.data.value === "string",
    )
    .map((e) => e.data.value);
  return texts.length ? texts.join("\n") : undefined;
}

export function v27Usage(events) {
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  let count = 0;
  let priced = 0;
  let costUsd = 0;
  const completedRuns = new Set();
  const usedRuns = new Set();
  for (const event of events) {
    if (event.type === "model.started" || event.type === "model.settled") {
      if (typeof event.data?.runId !== "string" || !event.data.runId) return undefined;
      if (event.type === "model.settled" && event.data.outcome === "completed") {
        completedRuns.add(event.data.runId);
      }
    }
    if (
      event.type !== "usage.recorded" ||
      (event.data?.kind !== "model" && event.data?.kind !== "delegated-late")
    ) {
      continue;
    }
    const owner = event.data.owner;
    const u = event.data.usage;
    if (
      ![u?.inputTokens, u?.outputTokens, u?.cacheReadTokens, u?.cacheWriteTokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      (owner?.runId !== undefined && (typeof owner.runId !== "string" || !owner.runId))
    ) {
      return undefined;
    }
    count++;
    if (owner?.runId) usedRuns.add(owner.runId);
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    usage.cachedTokens += u.cacheReadTokens;
    if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
      priced++;
      costUsd += u.costUsd;
    }
  }
  if (!count || [...completedRuns].some((id) => !usedRuns.has(id))) return undefined;
  return priced === count ? { ...usage, costUsd } : usage;
}

export function v27Metrics(events) {
  if (!events.some((e) => e.type === "session.started")) return undefined;
  const valid = (id) => typeof id === "string" && id.length > 0;
  const turns = new Map();
  const calls = new Set();
  const runs = new Map();
  const changes = new Map();
  for (const event of events) {
    if (event.type === "turn.started") {
      if (!valid(event.data?.turnId) || turns.has(event.data.turnId)) return undefined;
      turns.set(event.data.turnId, { settled: false, count: 0 });
    }
    if (event.type === "context.started") {
      if (!valid(event.data?.changeId) || !turns.has(event.data?.turnId)) return undefined;
      changes.set(event.data.changeId, event.data.turnId);
    }
    if (event.type === "model.requested") {
      const turn = event.data?.owner?.turnId ?? changes.get(event.data?.owner?.changeId);
      if (!valid(event.data?.runId) || !turns.has(turn)) return undefined;
      runs.set(event.data.runId, turn);
    }
    if (event.type === "call.requested" && event.data?.capability?.kind === "tool") {
      const id = event.data?.callId;
      const turn = event.scope?.turnId ?? runs.get(event.data?.owner?.runId);
      if (!turns.has(turn) || turns.get(turn).settled || !valid(id)) return undefined;
      if (!calls.has(id)) {
        calls.add(id);
        turns.get(turn).count++;
      }
    }
    if (event.type === "turn.settled") {
      if (
        !valid(event.data?.turnId) ||
        !turns.has(event.data.turnId) ||
        turns.get(event.data.turnId).settled
      )
        return undefined;
      turns.get(event.data.turnId).settled = true;
    }
  }
  if (
    [...turns.values()].some((t) => !t.settled) ||
    (!turns.size && !events.some((e) => e.type === "session.ended"))
  )
    return undefined;
  return [{ toolCallsPerTurn: [...turns.values()].map((t) => t.count) }];
}

// Root-session overhead: completed model steps, the first step's input tokens (cache included,
// as v27Usage counts them), and tool calls by capability name, all from the root's model runs.
export function v27Overhead(events) {
  if (!events.some((e) => e.type === "session.started")) return undefined;
  const valid = (id) => typeof id === "string" && id.length > 0;
  const runs = [];
  for (const event of events) {
    if (event.type !== "model.requested") continue;
    if (!valid(event.data?.runId)) return undefined;
    if (!runs.includes(event.data.runId)) runs.push(event.data.runId);
  }
  if (!runs.length && events.some((e) => e.type === "turn.started")) return undefined;
  const inputByRun = new Map();
  const calls = new Map();
  const dispatchers = new Set();
  let modelSteps = 0;
  for (const event of events) {
    const data = event.data;
    if (event.type.startsWith("model.")) {
      if (!runs.includes(data?.runId)) return undefined;
      if (event.type === "model.settled" && data.outcome === "completed") modelSteps++;
    }
    if (
      event.type === "usage.recorded" &&
      data?.kind === "model" &&
      runs.includes(data.owner?.runId) &&
      Number.isSafeInteger(data.usage?.inputTokens) &&
      data.usage.inputTokens >= 0 &&
      !inputByRun.has(data.owner.runId)
    ) {
      inputByRun.set(data.owner.runId, data.usage.inputTokens);
    }
    if (event.type === "call.requested") {
      const owner = data?.owner;
      const known = valid(owner?.runId)
        ? runs.includes(owner.runId)
        : valid(owner?.callId) && calls.has(owner.callId);
      if (!known || !valid(data.callId) || !valid(data.capability?.name)) return undefined;
      calls.set(data.callId, data.capability.name);
      if (valid(owner.callId)) dispatchers.add(owner.callId);
    }
  }
  const toolCalls = new Map();
  for (const [callId, name] of calls)
    if (!dispatchers.has(callId)) toolCalls.set(name, (toolCalls.get(name) ?? 0) + 1);
  const firstStepInputTokens = runs.length ? inputByRun.get(runs[0]) : undefined;
  return {
    ...(firstStepInputTokens === undefined ? {} : { firstStepInputTokens }),
    modelSteps,
    toolCalls: Object.fromEntries(toolCalls),
  };
}

const POST_COMPACTION_STEPS = 5;

// Compaction behavior over the root session: completed and failed compactions, the input
// tokens that triggered each and how long each took, the first steps after each completed
// compaction, and requests the provider refused for exceeding the context window. A turn step is
// requested before the compaction it waits on and only starts on the compacted prompt, so a step
// joins a window when it starts after the window opens. A retried step keeps its last usage. An
// event missing a field the reader needs is skipped and counted in `malformedEvents`, so one bad
// event never discards the counters the valid ones produced.
export function v27Compaction(events) {
  if (!events.some((e) => e.type === "session.started")) return undefined;
  const valid = (id) => typeof id === "string" && id.length > 0;
  const overflow = (event) => /context window/iu.test(String(event.data?.error?.message ?? ""));
  const compactions = new Map();
  const windows = [];
  let open;
  const turnRuns = new Set();
  let overflowErrors = 0;
  const refuse = (event) => {
    if (overflow(event)) overflowErrors++;
  };
  const windowOf = new Map();
  const completedRuns = new Set();
  const usageByRun = new Map();
  const triggerTokens = [];
  const latencyMs = [];
  let count = 0;
  let failed = 0;
  let malformedEvents = 0;
  for (const event of events) {
    const data = event.data;
    if (event.type === "context.started" && data?.kind === "compaction") {
      if (!valid(data.changeId)) {
        malformedEvents++;
        continue;
      }
      compactions.set(data.changeId, {
        at: Date.parse(event.at),
        trigger: data.trigger?.inputTokens,
      });
      open = undefined;
    }
    if (event.type === "context.settled") {
      if (!valid(data?.changeId)) {
        malformedEvents++;
        continue;
      }
      if (data.outcome === "failed") refuse(event);
      const started = compactions.get(data.changeId);
      if (started && data.outcome === "completed") {
        count++;
        if (Number.isSafeInteger(started.trigger) && started.trigger >= 0)
          triggerTokens.push(started.trigger);
        const elapsed = Date.parse(event.at) - started.at;
        if (Number.isFinite(elapsed) && elapsed >= 0) latencyMs.push(elapsed);
        open = [];
        windows.push(open);
      }
      if (started && data.outcome === "failed") failed++;
    }
    if (event.type === "model.requested") {
      if (!valid(data?.runId)) {
        malformedEvents++;
        continue;
      }
      if (valid(data.owner?.turnId)) turnRuns.add(data.runId);
    }
    if (event.type === "model.started") {
      if (!valid(data?.runId)) {
        malformedEvents++;
        continue;
      }
      if (open && turnRuns.has(data.runId) && windowOf.get(data.runId) !== open) {
        const earlier = windowOf.get(data.runId);
        if (earlier) earlier.splice(earlier.indexOf(data.runId), 1);
        open.push(data.runId);
        windowOf.set(data.runId, open);
      }
    }
    if (event.type === "model.retried") refuse(event);
    if (event.type === "model.settled") {
      if (!valid(data?.runId)) {
        malformedEvents++;
        continue;
      }
      if (data.outcome === "completed") completedRuns.add(data.runId);
      if (
        data.outcome === "failed" &&
        turnRuns.has(data.runId) &&
        data.error?.code !== "COMPACTION_FAILED"
      )
        refuse(event);
    }
    if (event.type === "usage.recorded" && data?.kind === "model" && valid(data.owner?.runId)) {
      const u = data.usage;
      if ([u?.inputTokens, u?.cacheReadTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
        usageByRun.set(data.owner.runId, u);
      else malformedEvents++;
    }
  }
  const postCompaction = { steps: 0, inputTokens: 0, cachedTokens: 0 };
  for (const requested of windows) {
    const steps = requested
      .filter((runId) => completedRuns.has(runId) && usageByRun.has(runId))
      .slice(0, POST_COMPACTION_STEPS);
    for (const runId of steps) {
      postCompaction.steps++;
      postCompaction.inputTokens += usageByRun.get(runId).inputTokens;
      postCompaction.cachedTokens += usageByRun.get(runId).cacheReadTokens;
    }
  }
  return {
    count,
    failed,
    triggerTokens,
    latencyMs,
    postCompaction,
    overflowErrors,
    malformedEvents,
  };
}
