import { cascade } from "#harness/session-machine/cascade.js";
import { FACT_CATALOG } from "#protocol/session-events/catalog.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import {
  type CommitLine,
  type ErrorInfo,
  isStoredLine,
  type JsonValue,
  type StoredLine,
  type UserPart,
} from "#protocol/session-events/envelope.js";
import type { Fact, FactOf } from "#protocol/session-events/facts.js";
import type { Capability, CallOutcome } from "#protocol/session-events/families/call.js";
import type { InteractionOrigin } from "#protocol/session-events/families/interaction.js";
import { traceContext } from "#protocol/session-events/families/session.js";
import {
  v26InteractionOutcome,
  v26InteractionRequest,
  v26SignInOutcome,
  v26SignInRequest,
} from "#protocol/v26-interactions.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { createEventReader } from "#protocol/session-lines.js";
import { isV26Line } from "#protocol/v26-lines.js";

type Data = Readonly<Record<string, unknown>>;
type Facts = Fact | Fact[];
type DataOf<T extends Fact["type"]> = FactOf<T>["data"];

export interface V26HistoryReader {
  read(record: unknown, position: number): StoredLine<SessionEvent> | undefined;
}

interface Context {
  readonly deliveryIds: readonly string[];
  readonly id: string;
}

interface PendingMessage {
  id?: string;
  role: "user" | "assistant";
  text: string;
}

interface UpcastState {
  readonly view: SessionView;
  turnId?: string;
  follows: string | null;
  readonly runs: Map<string, string>;
  readonly partCounts: Map<string, number>;
  reply?: { readonly runId: string; parts: string[] };
  readonly taskCalls: Set<string>;
  readonly approvals: Map<string, string>;
  readonly interactionCalls: Map<string, string>;
  readonly children: Map<string, string>;
  compaction?: string;
  pendingHistory?: PendingMessage[];
  startingDelivery?: string;
  readonly introduced: Set<string>;
}

type Build = (state: UpcastState, data: Data, context: Context) => Facts | undefined;

function fact<T extends Fact["type"]>(type: T, data: DataOf<T>): Fact {
  return { data, type } as Fact;
}

const eventId = (position: number): string => `v26_${String(position)}`;

export function createV26HistoryReader(): V26HistoryReader {
  const view = emptySessionView();
  const state: UpcastState = {
    approvals: new Map(),
    children: new Map(),
    follows: null,
    interactionCalls: new Map(),
    introduced: new Set(),
    partCounts: new Map(),
    runs: new Map(),
    taskCalls: new Set(),
    view,
  };
  return {
    read(record, position) {
      if (isStoredLine(record)) {
        const line = record as StoredLine<SessionEvent>;
        if ("facts" in line) noteIntroduced(state, line.facts);
        foldLine(view, line, position, { retention: "operational" });
        return line;
      }
      if (!isV26Line(record)) return undefined;
      const event = record as {
        readonly type: string;
        readonly data?: unknown;
        readonly meta?: unknown;
      };
      const build = V26_EVENT_UPCASTS[event.type];
      if (build === undefined) return undefined;
      const data = isRecord(event.data) ? event.data : {};
      const meta = isRecord(event.meta) ? event.meta : {};
      const built = build(state, data, {
        deliveryIds: Array.isArray(meta.deliveryIds)
          ? meta.deliveryIds.filter((id): id is string => typeof id === "string")
          : [],
        id: eventId(position),
      });
      if (built === undefined) return undefined;
      const line: CommitLine<SessionEvent> = {
        at: typeof meta.at === "string" ? meta.at : new Date(0).toISOString(),
        facts: cascade(
          view,
          JSON.parse(JSON.stringify(Array.isArray(built) ? built : [built])) as Fact[],
        ),
      };
      noteIntroduced(state, line.facts);
      foldLine(view, line, position, { retention: "operational" });
      return line;
    },
  };
}

export function v26LineStream(
  records: ReadableStream<unknown>,
  from: number,
): ReadableStream<unknown> {
  const reader = createV26HistoryReader();
  let position = 0;
  return records.pipeThrough(
    new TransformStream<unknown, unknown>({
      transform(record, controller) {
        const at = position;
        position += 1;
        const line = reader.read(record, at);
        if (at < from) return;
        controller.enqueue(line ?? { $eve: "position", next: at + 1 });
      },
    }),
  );
}

export function convertLegacyEvents(records: readonly unknown[]): SessionStreamEvent[] {
  if (!isSessionStarted(records[0])) {
    throw new TypeError(
      "Expected saved events of one session from its first, `session.started`. Each event " +
        "reads in light of those before it, so events saved from a later position can't be " +
        "converted; read the session's stream from position 0 again instead.",
    );
  }
  const history = createV26HistoryReader();
  const reader = createEventReader();
  const events: SessionStreamEvent[] = [];
  records.forEach((record, position) => {
    if (position > 0 && isSessionStarted(record)) {
      throw new TypeError(
        `Saved event ${String(position)} starts another session. Convert each session's ` +
          "events separately: split them where each `session.started` begins.",
      );
    }
    const meta = (record as { readonly meta?: unknown }).meta;
    if (!isV26Line(record) || (isRecord(meta) && meta.position !== undefined)) {
      throw new TypeError(
        `Saved event ${String(position)} isn't an event saved before the upgrade to this eve ` +
          "version. Pass only those, as they were saved, one per stored line.",
      );
    }
    const line = history.read(record, position);
    if (line !== undefined) events.push(...reader.read(line, position));
  });
  const last = events.at(-1);
  if (last !== undefined && records.length > last.meta.position.line + 1)
    events[events.length - 1] = { ...last, meta: { ...last.meta, next: records.length } };
  return events;
}

function isSessionStarted(record: unknown): boolean {
  return isV26Line(record) && (record as { readonly type: string }).type === "session.started";
}

function noteIntroduced(state: UpcastState, facts: readonly SessionEvent[]): void {
  for (const fact of facts) {
    const descriptor = FACT_CATALOG[fact.type as Fact["type"]] as
      | (typeof FACT_CATALOG)[Fact["type"]]
      | undefined;
    if (descriptor?.role !== "introduces") continue;
    const id = (fact.data as Data)[descriptor.idField];
    if (typeof id === "string") state.introduced.add(`${descriptor.family}:${id}`);
  }
}

function isIntroduced(state: UpcastState, family: string, id: string): boolean {
  return state.introduced.has(`${family}:${id}`);
}

const V26_EVENT_UPCASTS: Readonly<Record<string, Build>> = {
  "session.started": (_state, data) => ({ data: sessionStarted(data), type: "session.started" }),
  "turn.started": (state, data, context) => startTurn(state, str(data.turnId), context, data),
  "history.imported": (state, data) => {
    state.pendingHistory = importedHistory(data);
    return undefined;
  },
  "message.received": received,
  "step.started": (state, data, context) => stepStarted(state, data, context.id),
  "reasoning.completed": (state, data, context) =>
    content(state, data, "reasoning", "narration", str(data.reasoning), context.id),
  "message.completed": (state, data, context) =>
    content(
      state,
      data,
      "text",
      narrate(data) ? "narration" : "reply",
      str(data.message),
      context.id,
    ),
  "result.completed": (state, data, context) =>
    content(state, data, "result", "reply", asJson(data.result), context.id),
  "step.completed": (state, data) => stepSettled(state, data, "completed"),
  "step.failed": (state, data) => stepSettled(state, data, "failed"),
  "actions.requested": actionsRequested,
  "action.result": actionResult,
  "task.started": taskStarted,
  "task.settled": taskSettled,
  "agent.started": agentStarted,
  "input.requested": inputRequested,
  "turn.waiting": turnWaiting,
  "input.resolved": (state, data, context) => inputResolved(state, data, context),
  "authorization.required": (state, data, context) =>
    authorizationRequired(state, data, context.id),
  "authorization.completed": authorizationCompleted,
  "turn.completed": (state, data) => endTurn(state, str(data.turnId), { outcome: "completed" }),
  "turn.cancelled": (state, data) => endTurn(state, str(data.turnId), { outcome: "cancelled" }),
  "turn.failed": (state, data) =>
    endTurn(state, str(data.turnId), { error: errorOf(data), outcome: "failed" }),
  "context.cleared": (state, _data, context) => {
    state.follows = null;
    return [
      fact("context.started", { changeId: context.id, kind: "clear" }),
      fact("context.settled", {
        changeId: context.id,
        kind: "clear",
        outcome: "completed",
        selects: null,
      }),
    ];
  },
  "compaction.requested": (state, data, context) => compactionRequested(state, data, context.id),
  "compaction.completed": (state) => compactionSettled(state, "completed"),
  "session.waiting": (state) =>
    state.compaction === undefined ? undefined : compactionSettled(state, "failed"),
  "session.completed": () => fact("session.ended", { outcome: "completed" }),
  "session.failed": (_state, data, context) => sessionFailed(data, context.id),
};

function narrate(data: Data): boolean {
  return data.finishReason === "tool-calls";
}

function startTurn(
  state: UpcastState,
  turnId: string | undefined,
  context: Context,
  recorded: Data = {},
): Fact[] | undefined {
  if (turnId === undefined || isIntroduced(state, "turn", turnId)) return undefined;
  const deliveryId = unadmitted(state, context);
  const admitted = admit(state, deliveryId);
  const follows = state.follows;
  state.turnId = turnId;
  state.follows = turnId;
  state.reply = undefined;
  state.startingDelivery = deliveryId;
  return [
    ...admitted,
    fact("turn.started", {
      turnId,
      cause: { deliveryId },
      follows,
      trace: traceContext.safeParse(recorded.trace).data,
    }),
  ];
}

function received(state: UpcastState, data: Data, context: Context): Facts | undefined {
  const turnId = str(data.turnId);
  if (turnId === undefined) return undefined;
  const facts = isIntroduced(state, "turn", turnId)
    ? []
    : [...(startTurn(state, turnId, context) ?? [])];
  const starting = state.startingDelivery;
  const deliveryId =
    starting !== undefined && state.view.deliveries[starting]?.status === "admitted"
      ? starting
      : unadmitted(state, context);
  state.startingDelivery = undefined;
  if (
    !facts.some(
      (entry) => entry.type === "delivery.admitted" && entry.data.deliveryId === deliveryId,
    )
  )
    facts.push(...admit(state, deliveryId));
  const history = state.pendingHistory;
  state.pendingHistory = undefined;
  facts.push(
    fact("delivery.consumed", {
      deliveryId,
      history: history?.length ? history : undefined,
      parts: userParts(data),
      turnId,
    }),
  );
  return facts;
}

function unadmitted(state: UpcastState, context: Context): string {
  return (
    context.deliveryIds.find(
      (deliveryId) =>
        !isIntroduced(state, "delivery", deliveryId) ||
        state.view.deliveries[deliveryId]?.status === "admitted",
    ) ?? context.id
  );
}

function admit(state: UpcastState, deliveryId: string): Fact[] {
  return isIntroduced(state, "delivery", deliveryId)
    ? []
    : [fact("delivery.admitted", { deliveryId: deliveryId })];
}

function runOf(state: UpcastState, data: Data): string | undefined {
  const turnId = str(data.turnId);
  if (turnId === undefined || typeof data.stepIndex !== "number") return undefined;
  return state.runs.get(`${turnId}:${String(data.stepIndex)}`);
}

function openRun(state: UpcastState, data: Data): string | undefined {
  const runId = runOf(state, data);
  const status = runId === undefined ? undefined : state.view.runs[runId]?.status;
  return status !== undefined && status !== "settled" ? runId : undefined;
}

function stepStarted(state: UpcastState, data: Data, id: string): Fact[] | undefined {
  const turnId = str(data.turnId);
  if (turnId === undefined || typeof data.stepIndex !== "number") return undefined;
  if (state.view.turns[turnId]?.status !== "running") return undefined;
  const key = `${turnId}:${String(data.stepIndex)}`;
  if (state.runs.has(key)) return undefined;
  state.runs.set(key, id);
  return [
    fact("model.requested", { owner: { turnId }, runId: id }),
    fact("model.started", { attempt: 0, modelId: str(data.modelId) ?? "unknown", runId: id }),
  ];
}

function content(
  state: UpcastState,
  data: Data,
  kind: string,
  phase: string,
  value: JsonValue | undefined,
  id: string,
): Facts | undefined {
  if (value === undefined) return undefined;
  let runId = runOf(state, data);
  const started = runId === undefined ? (stepStarted(state, data, id) ?? []) : [];
  runId ??= runOf(state, data);
  if (runId === undefined || (started.length === 0 && openRun(state, data) === undefined))
    return undefined;
  const index = state.partCounts.get(runId) ?? 0;
  state.partCounts.set(runId, index + 1);
  const partId = `${runId}.${String(index)}`;
  if (phase === "reply") {
    if (state.reply?.runId !== runId) state.reply = { parts: [], runId };
    state.reply.parts.push(partId);
  }
  return [...started, fact("content.completed", { runId, kind, partId, phase, value })];
}

function stepSettled(
  state: UpcastState,
  data: Data,
  outcome: "completed" | "failed",
): Facts | undefined {
  const runId = openRun(state, data);
  if (runId === undefined) return undefined;
  const usage = isRecord(data.usage) ? data.usage : undefined;
  return [
    fact("model.settled", {
      runId,
      error: outcome === "failed" ? errorOf(data) : undefined,
      finishReason: str(data.finishReason),
      outcome,
    }),
    ...(usage === undefined
      ? []
      : [fact("usage.recorded", { kind: "model", owner: { runId }, usage: usageOf(usage) })]),
  ];
}

function actionsRequested(state: UpcastState, data: Data): Facts | undefined {
  const runId = runOf(state, data);
  if (runId === undefined || !Array.isArray(data.actions)) return undefined;
  const shown = isRecord(data.presentation) ? data.presentation : {};
  return data.actions.flatMap((action): Fact[] => {
    if (!isRecord(action)) return [];
    const callId = str(action.callId);
    if (callId === undefined || isIntroduced(state, "call", callId)) return [];
    const label = isRecord(shown[callId]) ? str(shown[callId].label) : undefined;
    return [
      fact("call.requested", {
        callId,
        capability: capabilityOf(action, label),
        input: asJson(action.input),
        owner: { runId },
      }),
    ];
  });
}

function startCall(state: UpcastState, callId: string, taskId?: string): Fact[] {
  if (state.view.calls[callId]?.status !== "requested") return [];
  return [
    fact("call.started", { callId, clearedBy: asCause(state.approvals.get(callId)), taskId }),
  ];
}

function actionResult(state: UpcastState, data: Data): Facts | undefined {
  const result = isRecord(data.result) ? data.result : {};
  const callId = str(result.callId);
  const row = callId === undefined ? undefined : state.view.calls[callId];
  if (callId === undefined || row === undefined || row.status === "settled") return undefined;
  if (state.taskCalls.has(callId)) return undefined;
  const error = isRecord(data.error) ? errorOf(data.error) : undefined;
  const output = asJson(result.output);
  if (data.status === "rejected") {
    return [
      fact("call.settled", {
        callId,
        cause: asCause(state.approvals.get(callId)),
        error,
        outcome: "rejected",
        output,
      }),
    ];
  }
  const outcome: CallOutcome = data.status === "failed" ? "failed" : "completed";
  return [
    ...startCall(state, callId),
    fact("call.settled", {
      callId,
      error: outcome === "failed" ? error : undefined,
      outcome,
      output,
    }),
  ];
}

function taskStarted(state: UpcastState, data: Data): Facts | undefined {
  const taskId = str(data.taskId);
  const callId = str(data.callId);
  const call = callId === undefined ? undefined : state.view.calls[callId];
  if (taskId === undefined || callId === undefined || call === undefined) return undefined;
  state.taskCalls.add(callId);
  const started = startCall(state, callId, taskId);
  if (isIntroduced(state, "task", taskId)) return started;
  return [
    fact("task.started", {
      taskId,
      kind: str(data.kind) ?? "tool",
      name: str(data.name) ?? call.capability.name,
      startedBy: { callId },
    }),
    ...started,
  ];
}

function taskSettled(state: UpcastState, data: Data): Facts | undefined {
  const callId = str(data.callId);
  const row = callId === undefined ? undefined : state.view.calls[callId];
  if (callId === undefined || row === undefined || row.status === "settled") return undefined;
  const status = data.status;
  const cancel = isRecord(data.cancel) ? str(data.cancel.reason) : undefined;
  return [
    ...startCall(state, callId, str(data.taskId)),
    fact("call.settled", {
      callId,
      error:
        isRecord(data.error) && typeof data.error.message === "string"
          ? { code: "task_failed", message: data.error.message }
          : undefined,
      outcome:
        status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted",
      output: asJson(data.output),
      reason: cancel?.replaceAll("_", "-"),
    }),
  ];
}

function agentStarted(state: UpcastState, data: Data): Facts | undefined {
  const started = childStarted(data);
  const call = started === undefined ? undefined : state.view.calls[started.callId];
  if (started === undefined || call === undefined) return undefined;
  state.children.set(`call:${started.callId}`, started.sessionId);
  const taskId = str(data.taskId);
  if (taskId !== undefined) state.children.set(`task:${taskId}`, started.sessionId);
  if (isIntroduced(state, "child", started.sessionId)) return undefined;
  return fact("child.opened", {
    sessionId: started.sessionId,
    name: started.name ?? call.capability.name,
    owner: { callId: started.callId },
    stream: started.stream,
  });
}

function subjectOf(
  state: UpcastState,
  callId: string | undefined,
  taskId: string | undefined,
  turnId: string | undefined,
): DataOf<"interaction.opened">["subject"] | undefined {
  if (callId !== undefined && state.view.calls[callId] !== undefined) return { callId };
  if (taskId !== undefined && state.view.tasks[taskId] !== undefined) return { taskId };
  return turnId === undefined ? undefined : { turnId };
}

function inputRequested(state: UpcastState, data: Data): Facts | undefined {
  if (!Array.isArray(data.requests)) return undefined;
  const relayedBy = str(data.callId);
  const taskId = str(data.taskId);
  const turnId = str(data.turnId);
  return data.requests.flatMap((request): Fact[] => {
    if (!isRecord(request)) return [];
    const interactionId = str(request.requestId);
    if (interactionId === undefined || isIntroduced(state, "interaction", interactionId)) return [];
    const action = isRecord(request.action) ? request.action : {};
    const callId = relayedBy ?? str(action.callId);
    const subject = subjectOf(state, callId, taskId, turnId);
    if (subject === undefined) return [];
    const origin = originOf(state, interactionId, action, relayedBy, taskId);
    if (callId !== undefined && request.kind === "tool-approval" && origin === undefined)
      state.interactionCalls.set(interactionId, callId);
    return [
      fact("interaction.opened", {
        interactionId,
        origin,
        request: v26InteractionRequest(request),
        subject,
      }),
    ];
  });
}

function originOf(
  state: UpcastState,
  interactionId: string,
  action: Data,
  relayedBy: string | undefined,
  taskId: string | undefined,
): InteractionOrigin | undefined {
  const asked = str(action.callId);
  const serving =
    relayedBy ?? (taskId === undefined ? undefined : state.view.tasks[taskId]?.startedBy.callId);
  if (asked === undefined || serving === undefined || asked === serving) return undefined;
  const servedTask = taskId ?? state.view.calls[serving]?.taskId;
  const sessionId =
    state.children.get(`call:${serving}`) ??
    (servedTask === undefined ? undefined : state.children.get(`task:${servedTask}`));
  if (sessionId === undefined) return undefined;
  return {
    call: {
      callId: asked,
      input: asJson(action.input),
      name: str(action.toolName) ?? str(action.name) ?? "tool",
    },
    interactionId,
    sessionId,
  };
}

function turnWaiting(state: UpcastState, data: Data): Facts | undefined {
  const turnId = str(data.turnId);
  if (data.on !== "input" || turnId === undefined) return undefined;
  const awaiting = Object.values(state.view.interactions)
    .filter((row) => row.status === "open")
    .map((row) => ({ interactionId: row.interactionId }));
  if (awaiting.length === 0 || state.view.turns[turnId]?.status !== "running") return undefined;
  const settled = Object.values(state.view.deliveries)
    .filter((row) => row.status === "consumed" && row.turnId === turnId)
    .map((row) =>
      fact("delivery.settled", { deliveryId: row.deliveryId, outcome: "awaiting-input", turnId }),
    );
  return [fact("turn.paused", { awaiting, turnId }), ...settled];
}

function inputResolved(state: UpcastState, data: Data, context: Context): Facts | undefined {
  if (!Array.isArray(data.resolutions)) return undefined;
  const turnId = str(data.turnId) ?? state.turnId;
  const deliveryId = unadmitted(state, context);
  const answered = data.resolutions.flatMap((resolution, index): Fact[] => {
    if (!isRecord(resolution)) return [];
    const interactionId = str(resolution.requestId);
    if (interactionId === undefined || state.view.interactions[interactionId]?.status !== "open")
      return [];
    const value = answerValue(resolution.response);
    const responseId = `response_${deliveryId}_${String(index)}`;
    const callId = state.interactionCalls.get(interactionId);
    if (callId !== undefined) state.approvals.set(callId, interactionId);
    return [
      fact("response.submitted", { deliveryId, interactionId, responseId, value }),
      fact("response.admitted", { responseId }),
      fact("response.settled", { outcome: "applied", responseId }),
      fact("interaction.settled", {
        interactionId,
        cause: { responseId },
        outcome: v26InteractionOutcome(resolution.outcome),
        response: Object.keys(value).length === 0 ? undefined : value,
      }),
    ];
  });
  if (answered.length === 0) return undefined;
  const consumed =
    turnId !== undefined && state.view.turns[turnId]?.status === "running"
      ? [fact("delivery.consumed", { deliveryId, parts: [], turnId })]
      : [];
  return [...admit(state, deliveryId), ...answered, ...consumed];
}

function authorizationRequired(state: UpcastState, data: Data, id: string): Facts | undefined {
  const interactionId = str(data.attemptId) ?? id;
  if (isIntroduced(state, "interaction", interactionId)) return undefined;
  const subject = subjectOf(state, undefined, str(data.taskId), str(data.turnId));
  if (subject === undefined) return undefined;
  const principalId = str(data.principalId);
  return fact("interaction.opened", {
    interactionId,
    audience: principalId === undefined ? undefined : { principalIds: [principalId] },
    request: v26SignInRequest(data),
    subject,
  });
}

function authorizationCompleted(state: UpcastState, data: Data): Facts | undefined {
  const interactionId = str(data.attemptId);
  if (interactionId === undefined || state.view.interactions[interactionId]?.status !== "open")
    return undefined;
  return fact("interaction.settled", {
    interactionId,
    outcome: v26SignInOutcome(data.outcome),
    reason: str(data.reason),
  });
}

function endTurn(
  state: UpcastState,
  turnId: string | undefined,
  end: { readonly outcome: "completed" | "cancelled" | "failed"; readonly error?: ErrorInfo },
): Facts | undefined {
  if (turnId === undefined || state.view.turns[turnId]?.status !== "running") return undefined;
  const reply = end.outcome === "completed" ? state.reply?.parts : undefined;
  state.turnId = undefined;
  state.reply = undefined;
  return fact("turn.settled", {
    turnId,
    error: end.error,
    outcome: end.outcome,
    reply: reply?.length ? reply : undefined,
  });
}

function compactionRequested(state: UpcastState, data: Data, id: string): Facts | undefined {
  if (state.compaction !== undefined) return undefined;
  state.compaction = id;
  const turnId = str(data.turnId);
  const inputTokens = typeof data.usageInputTokens === "number" ? data.usageInputTokens : undefined;
  return fact("context.started", {
    changeId: id,
    kind: "compaction",
    trigger: inputTokens === undefined ? undefined : { inputTokens },
    turnId:
      turnId !== undefined && state.view.turns[turnId]?.status === "running" ? turnId : undefined,
  });
}

function compactionSettled(state: UpcastState, outcome: "completed" | "failed"): Facts | undefined {
  const changeId = state.compaction;
  state.compaction = undefined;
  if (changeId === undefined || state.view.changes[changeId]?.status !== "running")
    return undefined;
  return fact("context.settled", {
    changeId,
    error:
      outcome === "failed"
        ? { code: "COMPACTION_FAILED", message: "The compaction did not complete." }
        : undefined,
    kind: "compaction",
    outcome,
  });
}

export interface V26ChildStarted {
  readonly sessionId: string;
  readonly callId: string;
  readonly name?: string;
  readonly stream: string;
}

export function v26ChildStarted(record: unknown): V26ChildStarted | undefined {
  if (!isV26Line(record)) return undefined;
  const event = record as { readonly type: string; readonly data?: unknown };
  if (event.type !== "agent.started" || !isRecord(event.data)) return undefined;
  return childStarted(event.data);
}

function childStarted(data: Data): V26ChildStarted | undefined {
  const sessionId = str(data.sessionId);
  const callId = str(data.callId);
  if (sessionId === undefined || callId === undefined) return undefined;
  return {
    callId,
    name: str(data.name),
    sessionId,
    stream: str(data.streamPath) ?? `/eve/v1/session/${sessionId}/stream`,
  };
}

function importedHistory(data: Data): PendingMessage[] | undefined {
  if (!Array.isArray(data.messages)) return undefined;
  return data.messages.flatMap((message): PendingMessage[] =>
    isRecord(message) &&
    (message.role === "user" || message.role === "assistant") &&
    typeof message.text === "string"
      ? [{ id: str(message.id), role: message.role, text: message.text }]
      : [],
  );
}

function sessionStarted(data: Data) {
  const invocation = isRecord(data.invocation) ? data.invocation : {};
  const parentSessionId = str(invocation.parentSessionId);
  const parentCallId = str(invocation.parentCallId);
  const predecessor = isRecord(data.predecessor) ? str(data.predecessor.sessionId) : undefined;
  return {
    parent:
      parentSessionId !== undefined && parentCallId !== undefined
        ? { callId: parentCallId, sessionId: parentSessionId }
        : undefined,
    predecessor: predecessor === undefined ? undefined : { sessionId: predecessor },
    runtime:
      isRecord(data.runtime) && typeof data.runtime.agentId === "string"
        ? (data.runtime as never)
        : undefined,
    trace: traceContext.safeParse(data.trace).data,
  };
}

function sessionFailed(data: Data, id: string): Facts | undefined {
  const error = errorOf(data);
  const details = isRecord(data.details) ? data.details : {};
  if (error.code !== "session_stranded" || typeof details.trigger !== "string")
    return fact("session.ended", { error, outcome: "failed" });
  if (details.trigger === "reset") {
    return [
      fact("delivery.admitted", { deliveryId: id, source: { control: "reset" } }),
      fact("session.ended", { cause: { deliveryId: id }, error, outcome: "failed" }),
    ];
  }
  return fact("session.ended", {
    cause: { policy: `stranded-${details.trigger}` },
    error,
    outcome: "failed",
  });
}

function capabilityOf(action: Data, label: string | undefined): Capability {
  const named = (fallback: string) => {
    const capability: { label?: string; name: string } = { name: str(action.name) ?? fallback };
    if (label !== undefined) capability.label = label;
    return capability;
  };
  switch (action.kind) {
    case "subagent-call":
      return { kind: "agent", ...named(str(action.subagentName) ?? "agent") };
    case "remote-agent-call":
      return { kind: "agent", remote: true, ...named(str(action.remoteAgentName) ?? "agent") };
    case "load-skill":
      return { kind: "skill", ...named("skill") };
    default: {
      const name = str(action.toolName) ?? str(action.name) ?? "tool";
      return { kind: name.startsWith("eve__task_") ? "control" : "tool", ...named(name) };
    }
  }
}

function userParts(data: Data): UserPart[] {
  if (!Array.isArray(data.parts)) {
    return typeof data.message === "string" ? [{ kind: "text", text: data.message }] : [];
  }
  return data.parts.flatMap((part): UserPart[] => {
    if (!isRecord(part)) return [];
    if (part.type === "text" && typeof part.text === "string")
      return [{ kind: "text", text: part.text }];
    if (part.type !== "file" || typeof part.mediaType !== "string") return [];
    const url = str(part.url);
    return [
      {
        filename: str(part.filename),
        kind: "file",
        mediaType: part.mediaType,
        size: typeof part.size === "number" ? part.size : undefined,
        unavailable: url === undefined ? true : undefined,
        url,
      },
    ];
  });
}

function answerValue(response: unknown): { optionId?: string; text?: string } {
  const answer = isRecord(response) ? response : {};
  const value: { optionId?: string; text?: string } = {};
  if (typeof answer.optionId === "string") value.optionId = answer.optionId;
  if (typeof answer.text === "string") value.text = answer.text;
  return value;
}

function usageOf(usage: Data): DataOf<"usage.recorded">["usage"] {
  return {
    cacheReadTokens: num(usage.cacheReadTokens),
    cacheWriteTokens: num(usage.cacheWriteTokens),
    costUsd: typeof usage.costUsd === "number" ? usage.costUsd : undefined,
    inputTokens: num(usage.inputTokens),
    outputTokens: num(usage.outputTokens),
  };
}

function asCause(interactionId: string | undefined): { interactionId: string } | undefined {
  return interactionId === undefined ? undefined : { interactionId };
}

function errorOf(data: Data): ErrorInfo {
  return {
    code: str(data.code) ?? "unknown",
    message: str(data.message) ?? "Unknown error.",
    name: str(data.name),
  };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asJson(value: unknown): JsonValue | undefined {
  return value === undefined ? undefined : (value as JsonValue);
}

function isRecord(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
