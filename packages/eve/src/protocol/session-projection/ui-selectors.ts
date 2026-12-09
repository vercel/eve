import type { ErrorInfo, Principal } from "#protocol/session-events/envelope.js";
import type { Capability } from "#protocol/session-events/families/call.js";
import type {
  InteractionOutcome,
  InteractionRequest,
  SignInChallenge,
} from "#protocol/session-events/families/interaction.js";
import type { Answer } from "#protocol/session-events/families/response.js";
import { displayTitle } from "#protocol/session-projection/display-name.js";
import { askedCall, type AskedCall } from "#protocol/session-projection/reader.js";
import {
  activeTurn,
  answeredInteractionIds,
  callRun,
  callTurn,
  interactionOwner,
  openInteractions,
  openWork,
  runTurn,
  subjectTurn,
} from "#protocol/session-projection/selectors.js";
import type {
  CallRow,
  DeliveryRow,
  InteractionRow,
  PartRow,
  ResponseRow,
  SessionView,
  TaskRow,
  TurnRow,
} from "#protocol/session-projection/tables.js";
import { ownerOf } from "#protocol/session-projection/tree.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export function conversation(view: SessionView): readonly TurnRow[] {
  const selection = view.selection;
  const start = selection === undefined ? view.session.latestTurnId : selection?.turnId;
  const turns: TurnRow[] = [];
  const seen = new Set<string>();
  let id: string | null | undefined = start;
  while (id !== undefined && id !== null && !seen.has(id)) {
    seen.add(id);
    const row: TurnRow | undefined = view.turns[id];
    if (row === undefined) break;
    turns.push(row);
    id = row.follows;
  }
  return turns.reverse();
}

export function reply(view: SessionView, turnId: string): readonly PartRow[] {
  const ids = view.turns[turnId]?.reply ?? [];
  return ids.flatMap((partId) => {
    const part = view.parts[partId];
    return part === undefined ||
      (part.runId !== undefined && view.runs[part.runId]?.outcome === "abandoned")
      ? []
      : [part];
  });
}

export function replyText(view: SessionView, turnId: string): string | undefined {
  const text = reply(view, turnId).flatMap((part) =>
    part.kind === "text" && typeof part.value === "string" ? [part.value] : [],
  );
  return text.length === 0 ? undefined : text.join("\n");
}

export function interactionBatches(
  view: SessionView,
  options: { readonly signIns?: boolean } = {},
): readonly (readonly InteractionRow[])[] {
  const batches = new Map<number, InteractionRow[]>();
  const rows = Object.values(view.interactions).sort((a, b) => a.introducedAt - b.introducedAt);
  for (const row of rows) {
    if (row.request.kind === "sign-in" && options.signIns !== true) continue;
    const batch = batches.get(row.introducedAt);
    if (batch === undefined) batches.set(row.introducedAt, [row]);
    else batch.push(row);
  }
  return [...batches.values()];
}

export function failure(view: SessionView, turnId?: string): ErrorInfo | undefined {
  const row = turnId === undefined ? undefined : view.turns[turnId];
  if (row?.outcome === "failed")
    return row.error ?? { code: "TURN_FAILED", message: "The turn failed." };
  if (view.session.outcome === "failed") {
    return view.session.error ?? { code: "SESSION_FAILED", message: "The session failed." };
  }
  return undefined;
}

export function callOutputSource(view: SessionView, callId: string): CallRow | undefined {
  const seen = new Set<string>();
  let row = view.calls[callId];
  while (row !== undefined && !seen.has(row.callId)) {
    seen.add(row.callId);
    if (row.outcome !== "completed" || row.outputOf === undefined) return row;
    row = view.calls[row.outputOf.callId];
  }
  return undefined;
}

export function isWorking(view: SessionView, taskId: string): boolean {
  if (view.session.status === "ended" || view.tasks[taskId]?.status !== "running") return false;
  return Object.values(view.calls).some(
    (row) => row.status !== "settled" && callTask(view, row) === taskId,
  );
}

export function tasks(
  view: SessionView,
  filter: { readonly status?: "working" | "idle" | "ended" } = {},
): readonly TaskRow[] {
  return Object.values(view.tasks).filter((row) => {
    switch (filter.status) {
      case undefined:
        return true;
      case "ended":
        return row.status === "ended";
      case "working":
        return isWorking(view, row.taskId);
      case "idle":
        return row.status === "running" && !isWorking(view, row.taskId);
    }
  });
}

export function queue(view: SessionView): readonly DeliveryRow[] {
  if (view.session.status === "ended") return [];
  return Object.values(view.deliveries)
    .filter((row) => row.status === "admitted")
    .sort((a, b) => a.introducedAt - b.introducedAt);
}

export function idle(view: SessionView): boolean {
  if (view.session.status === "ended") return true;
  const active = activeTurn(view);
  if (active !== undefined && waiting(view, active.turnId)?.on !== "interaction") return false;
  if (Object.values(view.changes).some((row) => row.status === "running")) return false;
  if (queue(view).length > 0) return false;
  return !Object.keys(view.tasks).some((taskId) => isWorking(view, taskId));
}

export type Waiting =
  | { readonly on: "session" }
  | { readonly on: "interaction"; readonly interactions: readonly InteractionRow[] }
  | { readonly on: "work"; readonly calls: readonly CallRow[]; readonly tasks: readonly TaskRow[] };

export function waiting(view: SessionView, turnId: string): Waiting | undefined {
  if (view.session.status === "ended") return undefined;
  const row = view.turns[turnId];
  if (row === undefined || row.status === "settled") return undefined;
  const open = openWork(view, { turnId });
  if (open.runs.length > 0 || open.changes.length > 0) return { on: "session" };
  const signingIn = new Set(
    openInteractions(view).flatMap((row) =>
      "responseId" in row.subject ? [row.subject.responseId] : [],
    ),
  );
  const responseTurn = (response: ResponseRow): string | undefined => {
    const owned = ownerOf(view, { family: "response", id: response.responseId }, "turn");
    if (owned !== undefined) return owned;
    const deliveryTurn = view.deliveries[response.deliveryId]?.turnId;
    if (deliveryTurn !== undefined) return deliveryTurn;
    const asked = view.interactions[response.interactionId];
    return asked === undefined ? undefined : subjectTurn(view, asked);
  };
  if (
    Object.values(view.responses).some(
      (response) =>
        response.status === "submitted" &&
        view.interactions[response.interactionId]?.status === "open" &&
        !signingIn.has(response.responseId) &&
        responseTurn(response) === turnId,
    )
  )
    return { on: "session" };
  const decided = Math.max(
    -1,
    ...Object.values(view.runs)
      .filter((run) => runTurn(view, run.runId) === turnId)
      .map((run) => run.introducedAt),
    ...Object.values(view.interactions)
      .filter(
        (row) => interactionOwner(view, row).turnId === turnId || subjectTurn(view, row) === turnId,
      )
      .map((row) => row.introducedAt),
    ...Object.values(view.responses)
      .filter(
        (response) =>
          response.status !== "submitted" &&
          view.deliveries[response.deliveryId]?.turnId === turnId,
      )
      .map((response) => response.introducedAt),
  );
  const unread = Object.values(view.deliveries).some(
    (delivery) =>
      delivery.status === "consumed" &&
      delivery.turnId === turnId &&
      (delivery.consumedAt ?? -1) > decided,
  );
  if (unread) return { on: "session" };
  const interactions = Object.values(view.interactions);
  const about = (outcome: (row: InteractionRow) => boolean) =>
    new Set(
      interactions.flatMap((row) =>
        !outcome(row)
          ? []
          : [
              ...("callId" in row.subject ? [row.subject.callId] : []),
              ...(row.origin?.call === undefined ? [] : [row.origin.call.callId]),
            ],
      ),
    );
  const asked = about((row) => row.status === "open");
  for (const callId of asked) {
    let owner = view.calls[callId]?.owner;
    while (owner !== undefined && "callId" in owner && !asked.has(owner.callId)) {
      asked.add(owner.callId);
      owner = view.calls[owner.callId]?.owner;
    }
  }
  const approved = about((row) => row.status === "settled" && row.outcome === "accepted");
  const turnCalls = Object.values(view.calls).filter(
    (entry) => entry.status !== "settled" && callTurn(view, entry) === turnId,
  );
  const calls = turnCalls.filter((entry) => entry.status === "running");
  const answered = answeredInteractionIds(view);
  const signInHolds = interactions.some(
    (row) =>
      row.status === "open" &&
      row.request.kind === "sign-in" &&
      "turnId" in row.subject &&
      row.subject.turnId === turnId &&
      !answered.has(row.interactionId),
  );
  if (
    !signInHolds &&
    calls.some(
      (entry) =>
        entry.taskId === undefined &&
        entry.capability.name !== "eve__task_wait" &&
        !asked.has(entry.callId),
    )
  )
    return { on: "session" };
  const pending = turnCalls.filter(
    (entry) => entry.status === "requested" && !asked.has(entry.callId),
  );
  if (pending.some((entry) => approved.has(entry.callId))) return { on: "session" };
  if (
    pending.some(
      (entry) =>
        entry.capability.kind === "control" && entry.capability.name === "eve__task_cancel",
    )
  )
    return { on: "session" };
  if (pending.length > 0 && calls.length === 0) return { on: "session" };
  const interactionsWaiting = openInteractions(view).filter(
    (entry) =>
      !answered.has(entry.interactionId) &&
      !heardBack(view, entry) &&
      !("callId" in entry.subject && view.calls[entry.subject.callId]?.status === "settled") &&
      (interactionOwner(view, entry).turnId === turnId || subjectTurn(view, entry) === turnId),
  );
  if (interactionsWaiting.length > 0)
    return { interactions: interactionsWaiting, on: "interaction" };
  if (calls.length > 0) {
    const taskIds = new Set(calls.flatMap((call) => call.taskId ?? []));
    if (calls.some((call) => call.capability.name === "eve__task_wait"))
      for (const task of tasks(view, { status: "working" })) taskIds.add(task.taskId);
    return {
      on: "work",
      calls,
      tasks: [...taskIds].flatMap((id) => view.tasks[id] ?? []),
    };
  }
  return { on: "session" };
}

function heardBack(view: SessionView, row: InteractionRow): boolean {
  const shown = row.request.signIn?.waitsOn;
  return shown !== undefined && view.interactions[shown]?.status === "settled";
}

export function ownApproval(view: SessionView, callId: string): InteractionRow | undefined {
  let found: InteractionRow | undefined;
  for (const row of Object.values(view.interactions)) {
    if (
      row.request.kind === "approval" &&
      row.origin === undefined &&
      "callId" in row.subject &&
      row.subject.callId === callId
    )
      found = row;
  }
  return found;
}

/**
 * Where a call stands, for a display: `requested` until the session starts it, `approval` while
 * its own approval is open, `running`, `blocked` while its work waits on an interaction, then how it
 * ended. A call interrupted or abandoned reads as `cancelled`; an outcome a newer writer adds
 * reads as `failed`.
 */
export type CallState =
  | "requested"
  | "approval"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

export function callState(view: SessionView, callId: string): CallState | undefined {
  const row = view.calls[callId];
  if (row === undefined) return undefined;
  if (row.status === "settled") {
    switch (row.outcome) {
      case "completed":
      case "failed":
      case "rejected":
        return row.outcome;
      case "interrupted":
      case "abandoned":
        return "cancelled";
      default:
        return "failed";
    }
  }
  const answered = answeredInteractionIds(view);
  const waits = openInteractions(view, { about: { callId } }).filter(
    (entry) => !answered.has(entry.interactionId),
  );
  if (waits.length > 0) {
    const own = ownApproval(view, callId);
    return waits.some((entry) => entry === own) ? "approval" : "blocked";
  }
  return row.status === "requested" ? "requested" : "running";
}

export function callLabel(
  row: Pick<CallRow, "capability"> & Partial<Pick<CallRow, "status" | "label">>,
  preview?: { readonly label?: string },
): string {
  return (
    row.label ??
    (row.status === "settled" ? undefined : preview?.label) ??
    row.capability.label ??
    displayTitle(row.capability.name)
  );
}

/**
 * Whether readers showing activity show a call, from its capability or observation: not eve's task
 * controls, and not a call whose tool set `label: false`.
 */
export function showsActivity(call: Pick<Capability, "kind" | "hidden">): boolean {
  return call.kind !== "control" && call.hidden !== true;
}

export type Activity =
  | { readonly kind: "idle" }
  | { readonly kind: "thinking" }
  | { readonly kind: "calling"; readonly names: readonly string[] }
  | { readonly kind: "waiting-on-interaction"; readonly interactions: readonly InteractionRow[] }
  | { readonly kind: "waiting-on-tasks"; readonly tasks: readonly TaskRow[] }
  | { readonly kind: "compacting" };

export function activity(view: SessionView, filter: { readonly turnId?: string } = {}): Activity {
  const row = filter.turnId === undefined ? activeTurn(view) : view.turns[filter.turnId];
  const compacting = Object.values(view.changes).some(
    (change) =>
      change.status === "running" &&
      change.kind === "compaction" &&
      (row === undefined || change.turnId === undefined || change.turnId === row.turnId),
  );
  if (compacting) return { kind: "compacting" };
  if (row === undefined || row.status === "settled") return { kind: "idle" };

  const waits = waiting(view, row.turnId);
  if (waits?.on === "interaction")
    return { interactions: waits.interactions, kind: "waiting-on-interaction" };
  if (waits?.on === "work") {
    const working = waits.tasks.filter((task) => {
      const starter = view.calls[task.startedBy.callId];
      return starter === undefined || showsActivity(starter.capability);
    });
    if (working.length > 0) return { kind: "waiting-on-tasks", tasks: working };
    const shown = waits.calls.filter((entry) => showsActivity(entry.capability));
    if (shown.length === 0 && waits.calls.length > 0) return { kind: "thinking" };
    return { kind: "calling", names: shown.map((entry) => callLabel(entry)) };
  }
  const running = Object.values(view.calls).filter(
    (entry) =>
      entry.status === "running" &&
      showsActivity(entry.capability) &&
      callTask(view, entry) === undefined &&
      callTurn(view, entry) === row.turnId,
  );
  if (running.length > 0)
    return { kind: "calling", names: running.map((entry) => callLabel(entry)) };
  return { kind: "thinking" };
}

export function callTask(view: SessionView, entry: CallRow): string | undefined {
  return ownerOf(view, { family: "call", id: entry.callId }, "task");
}

export function partTurn(view: SessionView, row: PartRow): string | undefined {
  return row.runId === undefined ? row.turnId : runTurn(view, row.runId);
}

export interface RunPlace {
  readonly turnId: string;
  readonly stepIndex: number;
}

export function runPlace(view: SessionView, runId: string | undefined): RunPlace | undefined {
  const row = runId === undefined ? undefined : view.runs[runId];
  if (row === undefined || row.step === undefined || !("turnId" in row.owner)) return undefined;
  return { stepIndex: row.step, turnId: row.owner.turnId };
}

export function partPlace(
  view: SessionView,
  row: { readonly runId?: string; readonly turnId?: string; readonly introducedAt?: number },
): RunPlace | undefined {
  if (row.runId !== undefined) return runPlace(view, row.runId);
  return row.turnId === undefined
    ? undefined
    : { stepIndex: turnStepAt(view, row.turnId, row.introducedAt), turnId: row.turnId };
}

export function turnStepAt(view: SessionView, turnId: string, position = Infinity): number {
  let step = 0;
  for (const row of Object.values(view.runs)) {
    if (row.step === undefined || row.introducedAt > position) continue;
    if ("turnId" in row.owner && row.owner.turnId === turnId) step = Math.max(step, row.step);
  }
  return step;
}

export function callPlace(view: SessionView, callId: string): RunPlace | undefined {
  const row = view.calls[callId];
  if (row === undefined) return undefined;
  const place = runPlace(view, callRun(view, row));
  if (place !== undefined) return place;
  const turnId = callTurn(view, row) ?? view.session.latestTurnId;
  return turnId === undefined
    ? undefined
    : { stepIndex: turnStepAt(view, turnId, row.introducedAt), turnId };
}

type InteractionPlace = Pick<Interaction, "turnId" | "stepIndex" | "taskId">;

export function interactionPlace(view: SessionView, row: InteractionRow): InteractionPlace {
  const owner = interactionOwner(view, row);
  const turnId = owner.turnId ?? view.session.latestTurnId ?? "turn_0";
  const place: Mutable<InteractionPlace> = {
    stepIndex: turnStepAt(view, turnId, row.introducedAt),
    turnId,
  };
  const taskId = owner.taskId ?? ("taskId" in row.subject ? row.subject.taskId : undefined);
  if (taskId !== undefined) place.taskId = taskId;
  return place;
}

/** An interaction as a conversation reader shows it: what it asks, where, and how it stands. */
export interface Interaction {
  readonly interactionId: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly taskId?: string;
  readonly request: Omit<InteractionRequest, "signIn"> & {
    readonly signIn?: Omit<SignInChallenge, "callbackUrl">;
  };
  readonly call?: AskedCall;
  readonly status: "open" | "settled";
  readonly outcome?: InteractionOutcome;
  readonly reason?: string;
  /** The deciding answer once settled; while open, the latest unsettled submitted answer. */
  readonly answer?: Answer;
}

export function interaction(view: SessionView, interactionId: string): Interaction | undefined {
  const row = view.interactions[interactionId];
  if (row === undefined) return undefined;
  let request: Interaction["request"] = row.request;
  if (row.request.signIn !== undefined) {
    const { callbackUrl: _callbackUrl, ...signIn } = row.request.signIn;
    request = { ...row.request, signIn };
  }
  const shown: Mutable<Interaction> = {
    ...interactionPlace(view, row),
    interactionId,
    request,
    status: row.status,
  };
  const call = askedCall(view, row);
  if (call !== undefined) shown.call = call;
  if (row.outcome !== undefined) shown.outcome = row.outcome;
  if (row.reason !== undefined) shown.reason = row.reason;
  let answer = decidingAnswer(row);
  if (row.status === "open") {
    for (const response of Object.values(view.responses)) {
      if (response.interactionId !== interactionId || response.status === "settled") continue;
      if (response.value !== undefined) answer = { ...response.value, interactionId };
    }
  }
  if (answer !== undefined) shown.answer = answer;
  return shown;
}

export function decidingAnswer(row: InteractionRow): Answer | undefined {
  const value = row.response;
  if (value === undefined) return undefined;
  const answer: { interactionId: string; optionId?: string; text?: string } = {
    interactionId: row.interactionId,
  };
  if (typeof value.optionId === "string") answer.optionId = value.optionId;
  if (typeof value.text === "string") answer.text = value.text;
  return answer.optionId === undefined && answer.text === undefined ? undefined : answer;
}

export function responderOf(view: SessionView, responseId: string): Principal | undefined {
  const response = view.responses[responseId];
  return response === undefined ? undefined : view.deliveries[response.deliveryId]?.principal;
}

/** How a sign-in's end reads to a person: connected, or why it didn't. */
export function signInEnding(
  outcome: InteractionOutcome,
): "connected" | "declined" | "failed" | "timed out" | "cancelled" {
  switch (outcome) {
    case "accepted":
      return "connected";
    case "declined":
    case "invalid":
      return "declined";
    case "failed":
      return "failed";
    case "expired":
      return "timed out";
    default:
      return "cancelled";
  }
}
