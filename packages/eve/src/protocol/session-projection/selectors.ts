import type { CallOwner } from "#protocol/session-events/families/call-types.js";
import type { InteractionSubject } from "#protocol/session-events/families/interaction.js";
import {
  type Family,
  isOpen,
  openUnder,
  ownerOf,
  type Ref,
  refOf,
  rowOf,
} from "#protocol/session-projection/tree.js";
import type {
  CallRow,
  ChangeRow,
  DeliveryRow,
  InteractionRow,
  ResponseRow,
  RunRow,
  SessionView,
  TaskRow,
  TurnRow,
} from "./tables.js";

export function activeTurn(view: SessionView): TurnRow | undefined {
  if (view.session.status === "ended") return undefined;
  const latest = view.session.latestTurnId;
  const row = latest === undefined ? undefined : view.turns[latest];
  return row !== undefined && row.status !== "settled" ? row : undefined;
}

export function openInteractions(
  view: SessionView,
  filter: { readonly kind?: string; readonly about?: InteractionSubject } = {},
): readonly InteractionRow[] {
  if (view.session.status === "ended") return [];
  return Object.values(view.interactions)
    .filter((row) => {
      if (row.status !== "open" || (filter.kind !== undefined && row.request.kind !== filter.kind))
        return false;
      const about = filter.about;
      if (about === undefined) return true;
      if ("callId" in about) {
        const call = view.calls[about.callId];
        return (
          ("callId" in row.subject && row.subject.callId === about.callId) ||
          row.origin?.call?.callId === about.callId ||
          (call?.taskId !== undefined && interactionOwner(view, row).taskId === call.taskId)
        );
      }
      if ("taskId" in about) return interactionOwner(view, row).taskId === about.taskId;
      if ("turnId" in about) return interactionOwner(view, row).turnId === about.turnId;
      return sameSubject(row.subject, about);
    })
    .sort((a, b) => a.introducedAt - b.introducedAt);
}

export function answeredInteractionIds(view: SessionView): ReadonlySet<string> {
  return new Set(
    Object.values(view.responses)
      .filter((row) => row.status === "admitted")
      .map((row) => row.interactionId),
  );
}

export function callRun(view: SessionView, entry: CallRow): string | undefined {
  const owner = callOwnerRoot(view, entry);
  return owner !== undefined && "runId" in owner ? owner.runId : undefined;
}

function callOwnerRoot(view: SessionView, entry: CallRow): CallOwner | undefined {
  const seen = new Set<string>();
  let current: CallRow | undefined = entry;
  while (current !== undefined && !seen.has(current.callId)) {
    seen.add(current.callId);
    if (!("callId" in current.owner)) return current.owner;
    current = view.calls[current.owner.callId];
  }
  return undefined;
}

export function callTurn(view: SessionView, entry: CallRow): string | undefined {
  const owner = callOwnerRoot(view, entry);
  if (owner === undefined) return undefined;
  if ("turnId" in owner) return owner.turnId;
  if (!("runId" in owner)) return undefined;
  return view.runs[owner.runId] === undefined ? undefined : runTurn(view, owner.runId);
}

export function runTurn(view: SessionView, runId: string): string | undefined {
  return ownerOf(view, { family: "run", id: runId }, "turn");
}

export interface OpenWork {
  readonly calls: readonly CallRow[];
  readonly runs: readonly RunRow[];
  readonly changes: readonly ChangeRow[];
  readonly deliveries: readonly DeliveryRow[];
  readonly tasks: readonly TaskRow[];
  readonly interactions: readonly InteractionRow[];
  readonly responses: readonly ResponseRow[];
}

export interface InteractionOwner {
  readonly turnId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly changeId?: string;
}

export function interactionOwner(view: SessionView, entry: InteractionRow): InteractionOwner {
  const ref: Ref = { family: "interaction", id: entry.interactionId };
  const owner: { -readonly [K in keyof InteractionOwner]: InteractionOwner[K] } = {};
  for (const family of ["turn", "task", "run", "change"] as const) {
    const id = ownerOf(view, ref, family);
    if (id !== undefined) owner[`${family}Id`] = id;
  }
  return owner;
}

export function openWork(
  view: SessionView,
  owner:
    | { readonly runId: string }
    | { readonly changeId: string }
    | { readonly turnId: string }
    | { readonly taskId: string }
    | { readonly session: true },
): OpenWork {
  if (view.session.status === "ended")
    return {
      calls: [],
      changes: [],
      deliveries: [],
      interactions: [],
      responses: [],
      runs: [],
      tasks: [],
    };
  const ref = "session" in owner ? "session" : refOf(owner)!;
  const open = openUnder(view, ref);
  if (ref !== "session" && ref.family !== "turn" && isOpen(view, ref)) open.push(ref);
  const rows = <F extends Family>(family: F) =>
    open.flatMap((entry) => {
      const row = entry.family === family ? rowOf(view, family, entry.id) : undefined;
      return row === undefined ? [] : [row];
    });
  const answering = new Set(
    ref !== "session" && ref.family === "turn"
      ? Object.values(view.responses).flatMap((response) => {
          const owned = ownerOf(view, { family: "response", id: response.responseId }, "turn");
          const asked = view.interactions[response.interactionId];
          return owned === ref.id || (asked !== undefined && subjectTurn(view, asked) === ref.id)
            ? [response.deliveryId]
            : [];
        })
      : [],
  );
  const deliveries = [
    ...rows("delivery"),
    ...Object.values(view.deliveries).filter(
      (row) => row.status === "admitted" && answering.has(row.deliveryId),
    ),
  ];
  return {
    calls: rows("call"),
    changes: rows("change"),
    deliveries,
    interactions: rows("interaction"),
    responses: rows("response"),
    runs: rows("run"),
    tasks: rows("task"),
  };
}

export function subjectTurn(view: SessionView, entry: InteractionRow): string | undefined {
  const { subject } = entry;
  if ("turnId" in subject) return subject.turnId;
  if ("callId" in subject) {
    const callRow = view.calls[subject.callId];
    return callRow === undefined ? undefined : callTurn(view, callRow);
  }
  return undefined;
}

function sameSubject(a: InteractionSubject, b: InteractionSubject): boolean {
  const [aKey, aValue] = Object.entries(a)[0] ?? [];
  const [bKey, bValue] = Object.entries(b)[0] ?? [];
  return aKey === bKey && aValue === bValue;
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
    openInteractions(view).flatMap((entry) =>
      "responseId" in entry.subject ? [entry.subject.responseId] : [],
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
        (entry) =>
          interactionOwner(view, entry).turnId === turnId || subjectTurn(view, entry) === turnId,
      )
      .map((entry) => entry.introducedAt),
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
  const about = (outcome: (entry: InteractionRow) => boolean) =>
    new Set(
      interactions.flatMap((entry) =>
        !outcome(entry)
          ? []
          : [
              ...("callId" in entry.subject ? [entry.subject.callId] : []),
              ...(entry.origin?.call === undefined ? [] : [entry.origin.call.callId]),
            ],
      ),
    );
  const asked = about((entry) => entry.status === "open");
  for (const callId of asked) {
    let owner = view.calls[callId]?.owner;
    while (owner !== undefined && "callId" in owner && !asked.has(owner.callId)) {
      asked.add(owner.callId);
      owner = view.calls[owner.callId]?.owner;
    }
  }
  const approved = about((entry) => entry.status === "settled" && entry.outcome === "accepted");
  const turnCalls = Object.values(view.calls).filter(
    (entry) => entry.status !== "settled" && callTurn(view, entry) === turnId,
  );
  const calls = turnCalls.filter((entry) => entry.status === "running");
  const answered = answeredInteractionIds(view);
  const signInHolds = interactions.some(
    (entry) =>
      entry.status === "open" &&
      entry.request.kind === "sign-in" &&
      "turnId" in entry.subject &&
      entry.subject.turnId === turnId &&
      !answered.has(entry.interactionId),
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
    if (calls.some((call) => call.capability.name === "eve__task_wait")) {
      for (const task of Object.values(view.tasks)) {
        if (task.status === "running") taskIds.add(task.taskId);
      }
    }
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
