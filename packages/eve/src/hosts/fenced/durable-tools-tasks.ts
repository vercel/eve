import type { AlsContext } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SessionKey, SteeredByKey } from "#context/keys.js";
import { runWithDetachedAuthSnapshot } from "#context/turn-authority.js";
import * as cd from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DurableJournalLimitError,
  type DetachedTaskCancelResult,
  type DetachedTasksPort,
  type DetachedTasksSnapshot,
  type ResumableContinuationRecord,
  type SettledTaskWaitEntry,
  type ToolDetach,
  type ToolWait,
} from "#execution/core/tool-registration.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { anchorToTurn, createFrameworkUserMessage } from "#harness/messages.js";
import { startCall } from "#harness/session-machine/calls.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  acceptAnswers,
  askInteractions,
  refuseAnswers,
  saveContinuations,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import { detachedOwnerOfCall } from "#harness/session-machine/view.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { decideApproval } from "#harness/tools.js";
import {
  earliestWakeAt,
  type ContinuationSteerPolicy,
  type ContinuationSummary,
  type ContinuationWait,
  type DetachedTaskAuthSnapshot,
  type DetachedTaskMeta,
  type DetachedTaskWaitingOn,
  type ToolContinuation,
} from "#kernel/continuation.js";
import { taintSteeredBy } from "#kernel/principal.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { InteractionRow, ResponseRow } from "#protocol/session-projection/tables.js";
import { taskRequestKindsFor } from "#protocol/session-projection/task-requests.js";
import type { AwaitingTask } from "#protocol/task-calls.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const KIND = BUILTIN_DURABLE_CONTINUATION_KIND;
const textEncoder = new TextEncoder();

export function assertJournalLimit(state: JsonObject, maxBytes: number): void {
  const serialized = JSON.stringify(state);
  if (serialized.length * 3 <= maxBytes) return;
  const bytes = textEncoder.encode(serialized).byteLength;
  if (bytes > maxBytes) throw new DurableJournalLimitError(bytes, maxBytes);
}

export const tablesOf = (store: SessionStore) => store.view().projection.view;

export function standingAnswer(
  store: SessionStore,
  interactionId: string,
): ResponseRow | undefined {
  return Object.values(tablesOf(store).responses)
    .filter((row) => row.interactionId === interactionId && row.status === "admitted")
    .sort((a, b) => a.introducedAt - b.introducedAt)
    .at(-1);
}

export const answerOf = (row: ResponseRow) => ({
  ...(row.value?.optionId !== undefined && { optionId: row.value.optionId }),
  ...(row.value?.text !== undefined && { text: row.value.text }),
});

export function inspectHooked(store: SessionStore, kind: string): ContinuationSummary[] {
  const tables = tablesOf(store);
  return cd.continuationsOfKind(store, kind).map((summary) => {
    const legacyAskIds = summary.waiting?.hookTokens?.filter(
      (id) => tables.interactions[id] !== undefined,
    );
    const askIds = [...(summary.waiting?.askIds ?? []), ...(legacyAskIds ?? [])];
    const ready = askIds.some(
      (id) => tables.interactions[id]?.status !== "open" || standingAnswer(store, id) !== undefined,
    );
    if (ready !== true) return summary;
    const { waiting: _waiting, ...runnable } = summary;
    return runnable;
  });
}

export const openAsks = (store: SessionStore, asks: readonly InteractionOpenedData[]) =>
  store.apply(askInteractions(store.view(), asks));

export const settleAsks = (
  store: SessionStore,
  answers: readonly ResponseRow[],
  outcomeOf?: (answer: ResponseRow) => "accepted" | "declined",
) => store.apply(acceptAnswers(store.view(), answers, outcomeOf));

export const refuseAsks = (store: SessionStore, answers: readonly ResponseRow[], reason: string) =>
  store.apply(refuseAnswers(store.view(), answers, reason));

export const asksAbout = (store: SessionStore, callId: string): InteractionRow[] =>
  Object.values(tablesOf(store).interactions).filter(
    (row) => row.status === "open" && "callId" in row.subject && row.subject.callId === callId,
  );

export const withdrawAsks = (
  store: SessionStore,
  rows: readonly InteractionRow[],
  reason: string,
) =>
  store.apply(
    withdrawInteractions(
      store.view(),
      rows.map((row) => row.interactionId),
      reason,
    ),
  );

export const isSimpleWakeWait = (wait: ToolWait): wait is { readonly wakeAt: number } =>
  "wakeAt" in wait && !("child" in wait) && !("tasks" in wait);

export function continuationWaitOf(wait: ToolWait | undefined): ContinuationWait | undefined {
  if (!wait) return undefined;
  if (isSimpleWakeWait(wait)) {
    if (!Number.isFinite(wait.wakeAt)) throw new TypeError(`wakeAt must be finite: ${wait.wakeAt}`);
    return { wakeAt: wait.wakeAt };
  }
  if ("tasks" in wait) {
    if (wait.wakeAt !== undefined) {
      if (!Number.isFinite(wait.wakeAt)) {
        throw new TypeError(`wakeAt must be finite: ${wait.wakeAt}`);
      }
      return { wakeAt: wait.wakeAt };
    }
    return { hookTokens: ["detached-task-done"] };
  }
  return "hook" in wait ? { hookTokens: [wait.hook] } : undefined;
}

export function readSettledTaskEntries(raw: unknown): readonly SettledTaskWaitEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is SettledTaskWaitEntry =>
      isObject(entry) &&
      typeof entry.id === "string" &&
      typeof entry.block === "string" &&
      (entry.status === "completed" || entry.status === "failed"),
  );
}

export function boundTasksOf(
  rt: StepRuntime,
  store: SessionStore,
  afterSettle: string[],
  settled?: readonly SettledTaskWaitEntry[],
): DetachedTasksPort {
  const snapshot = (): DetachedTasksSnapshot => {
    const active = (store.view().turn.detached ?? []).filter(
      (entry) => entry.task?.status !== "idle" && entry.task?.status !== "cancelled",
    );
    const ids = active.map((entry) => entry.task?.taskId ?? entry.callId);
    const kinds = taskRequestKindsFor(store.view().projection.view, ids);
    const awaiting: AwaitingTask[] = [];
    const working: string[] = [];
    for (const id of ids) {
      const waitingOn = kinds.get(id);
      if (waitingOn !== undefined && waitingOn.length > 0) awaiting.push({ id, waitingOn });
      else working.push(id);
    }
    const nextWake = earliestWakeAt(active);
    return {
      awaiting,
      ...(nextWake !== undefined && { earliestWakeAt: nextWake }),
      working,
    };
  };
  return {
    async cancel(taskId): Promise<DetachedTaskCancelResult | undefined> {
      const detached = (store.view().turn.detached ?? []).filter(
        (c) => c.task?.status !== "cancelled",
      );
      const target = detached.find((c) => (c.task?.taskId ?? c.callId) === taskId);
      if (target !== undefined) {
        const resumable = target.task?.resumable === true && target.task.taskKind !== "agent";
        const tool = target.task?.toolName ?? target.kind;
        if (target.task?.status === "idle") {
          return { resumable, status: "already_finished", tool };
        }
        const owner = rt.config.continuations?.find((d) => d.kind === target.kind);
        if (owner) await owner.cancel(rt, store, target.callId);
        const remaining = snapshot();
        if (remaining.working.length === 0 && remaining.awaiting.length === 0) {
          await cd.wakeTaskWaiterOrDeliverResult(store);
        }
        return { resumable, status: "cancelled", tool };
      }
      const recorded = store.view().projection.view.tasks[taskId];
      if (recorded !== undefined) {
        return { resumable: false, status: "already_finished", tool: recorded.name };
      }
      return undefined;
    },
    deliverResultsAfterSettle(blocks) {
      for (const block of blocks) afterSettle.push(block);
    },
    ...(settled !== undefined && { settled }),
    snapshot,
  };
}

export function flushAfterSettle(store: SessionStore, blocks: readonly string[]): void {
  if (blocks.length === 0) return;
  const turnId = activeTurnIdOf(store.view().projection);
  const message = createFrameworkUserMessage("task.result", blocks.join("\n"));
  store.setSession(
    changeHistory(store.session(), {
      append: [turnId === undefined ? message : anchorToTurn(message, turnId)],
    }),
  );
}

export async function checkpointSession(rt: StepRuntime, store: SessionStore): Promise<void> {
  try {
    await rt.config.checkpoint?.(store.session());
  } catch (error) {
    throw new SessionStreamWriteError(error);
  }
}

export async function checkpointStart(
  rt: StepRuntime,
  store: SessionStore,
  callId: string,
  def: HarnessToolDefinition | undefined,
  input: JsonValue,
  abortSig: AbortSignal | undefined,
): Promise<void> {
  if (!def || tablesOf(store).calls[callId]?.status !== "requested") return;
  const c =
    approvedClearance(tablesOf(store), callId) ??
    (await decideApproval(def, { abortSignal: abortSig, callId, input })).clearance;
  if (c === undefined) return;
  await store.apply(startCall(c));
  await checkpointSession(rt, store);
}

export function authSnapshotOf(als: AlsContext | undefined): DetachedTaskAuthSnapshot | undefined {
  if (als === undefined) return undefined;
  const current = (als.get(AuthKey) ?? null) as JsonValue;
  const initiator = (als.get(InitiatorAuthKey) ?? current) as JsonValue;
  const steeredBy = als.get(SteeredByKey) as readonly JsonValue[] | undefined;
  return {
    current,
    initiator,
    ...(steeredBy?.length && { steeredBy: [...steeredBy] }),
  };
}

export function packAuthSnapshot(
  snapshot: DetachedTaskAuthSnapshot | undefined,
): JsonObject | undefined {
  if (snapshot === undefined) return undefined;
  return {
    current: snapshot.current,
    initiator: snapshot.initiator,
    ...(snapshot.steeredBy !== undefined && { steeredBy: [...snapshot.steeredBy] }),
  };
}

export function readAuthSnapshot(
  value: JsonObject | undefined,
): DetachedTaskAuthSnapshot | undefined {
  if (!isObject(value) || !("current" in value) || !("initiator" in value)) return undefined;
  return {
    current: value.current ?? null,
    initiator: value.initiator ?? null,
    ...(Array.isArray(value.steeredBy) && { steeredBy: value.steeredBy }),
  };
}

export async function withDetachedAuthSnapshot<T>(
  als: AlsContext | undefined,
  detached: boolean,
  snapshot: DetachedTaskAuthSnapshot | undefined,
  fn: (scopedCtx: AlsContext | undefined) => Promise<T>,
): Promise<T> {
  if (!detached || als === undefined) return await fn(als);
  return await runWithDetachedAuthSnapshot(als, snapshot, fn);
}

function isAuthContext(value: unknown): value is SessionAuthContext {
  return (
    isObject(value) &&
    isObject(value.attributes) &&
    typeof value.authenticator === "string" &&
    typeof value.principalId === "string" &&
    typeof value.principalType === "string"
  );
}

function readAuthContexts(values: readonly JsonValue[] | undefined): readonly SessionAuthContext[] {
  const out: SessionAuthContext[] = [];
  for (const item of values ?? []) {
    if (isAuthContext(item)) out.push(item);
  }
  return out;
}

function authContextToJson(auth: SessionAuthContext): JsonObject {
  const attributes: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(auth.attributes)) {
    attributes[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    attributes,
    authenticator: auth.authenticator,
    ...(auth.issuer !== undefined && { issuer: auth.issuer }),
    principalId: auth.principalId,
    principalType: auth.principalType,
    ...(auth.subject !== undefined && { subject: auth.subject }),
  };
}

export async function taintDetachedOwnerForQuestionResponder(input: {
  readonly callId: string;
  readonly responder: SessionAuthContext | null | undefined;
  readonly runtime: StepRuntime;
  readonly store: SessionStore;
}): Promise<ToolContinuation | undefined> {
  const { callId, responder, runtime, store } = input;
  if (responder === undefined || responder === null) return undefined;
  const view = store.view();
  const self = (view.turn.detached ?? []).find((entry) => entry.callId === callId);
  const owner = self ?? detachedOwnerOfCall(view.turn).get(callId);
  if (owner?.task?.authSnapshot === undefined) return undefined;
  const prevSnapshot = owner.task.authSnapshot;
  const prevSteered = readAuthContexts(prevSnapshot.steeredBy);
  const caller = isAuthContext(prevSnapshot.current) ? prevSnapshot.current : null;
  const nextSteered = taintSteeredBy(prevSteered, caller, responder);
  if (nextSteered === prevSteered) return undefined;
  const nextSnapshot = {
    ...prevSnapshot,
    steeredBy: nextSteered.map(authContextToJson),
  };
  const liveOwner = cd.findContinuation(store, owner.callId, owner.kind) ?? owner;
  const nextOwner: ToolContinuation = {
    ...liveOwner,
    task: {
      ...(liveOwner.task ?? owner.task),
      authSnapshot: nextSnapshot,
    },
  };
  await store.apply(saveContinuations(store.view(), [nextOwner]));
  if (runtime.ctx !== undefined) {
    runtime.ctx.set(SteeredByKey, [...nextSteered]);
    const prevSession = runtime.ctx.get(SessionKey);
    if (prevSession !== undefined) {
      runtime.ctx.setVirtualContext(SessionKey, {
        ...prevSession,
        auth: {
          ...prevSession.auth,
          steeredBy: [...nextSteered],
        },
      });
    }
  }
  return nextOwner;
}

export function waitingOnOfWait(wait: ToolWait | undefined): DetachedTaskWaitingOn | undefined {
  if (!wait) return undefined;
  if ("ask" in wait) return "person";
  if ("child" in wait) return "child";
  if ("hook" in wait) return "hook";
  if ("wakeAt" in wait) return "timer";
  return undefined;
}

export function waitingOnOfContinuationWait(
  waiting: ContinuationWait | undefined,
): DetachedTaskWaitingOn | undefined {
  if (!waiting) return undefined;
  if (waiting.askIds?.length) return "person";
  if (waiting.hookTokens?.length) return "hook";
  if (waiting.wakeAt !== undefined) return "timer";
  return undefined;
}

export function packResumableContinuation(
  callId: string,
  onSteer: ContinuationSteerPolicy,
  base: ResumableContinuationRecord,
  tr:
    | { readonly state: JsonValue; readonly wait: ToolWait }
    | { readonly detach: ToolDetach<JsonValue> },
  maxBytes: number,
  als?: AlsContext,
  meta?: {
    readonly canBackground?: boolean;
    readonly preservedPending?: JsonObject;
    readonly preservedWaiting?: ContinuationWait;
    readonly started?: boolean;
    readonly startedAtMs?: number;
  },
): ToolContinuation {
  const detached = "detach" in tr ? (true as const) : undefined;
  const wait = "detach" in tr ? tr.detach.wait : tr.wait;
  const state = "detach" in tr ? tr.detach.state : tr.state;
  const { authSnapshot: storedAuth, pending: _pending, started: _started, ...clean } = base;
  const waiting = continuationWaitOf(wait) ?? meta?.preservedWaiting;
  const pending = wait && !isSimpleWakeWait(wait) ? (wait as JsonObject) : meta?.preservedPending;
  const started = meta?.started ?? true;
  const record: ResumableContinuationRecord = {
    ...clean,
    ...(!detached && storedAuth !== undefined && { authSnapshot: storedAuth }),
    ...(pending !== undefined && { pending }),
    ...(started && { started: true }),
    state,
  };
  assertJournalLimit(record, maxBytes);
  let task: DetachedTaskMeta | undefined;
  if ("detach" in tr) {
    const authSnapshot =
      (isObject(storedAuth) ? readAuthSnapshot(storedAuth) : undefined) ?? authSnapshotOf(als);
    const waitingOn =
      tr.detach.waitingOn ?? waitingOnOfWait(wait) ?? waitingOnOfContinuationWait(waiting);
    task = {
      ...(authSnapshot !== undefined && { authSnapshot }),
      holdsTurn: tr.detach.holdsTurn ?? true,
      ...(tr.detach.keepTaskOpen === true && { keepTaskOpen: true }),
      status: "working",
      taskId: tr.detach.taskId ?? callId,
      taskKind: tr.detach.taskKind ?? "tool",
      toolName: base.toolName,
      ...(waitingOn !== undefined && { waitingOn }),
    };
  }
  return {
    callId,
    ...(!detached && meta?.canBackground && { canBackground: true }),
    ...(detached && { detached }),
    kind: KIND,
    onSteer: detached ? "keep" : onSteer,
    ...(!detached && meta?.startedAtMs !== undefined && { startedAtMs: meta.startedAtMs }),
    state: record,
    ...(task !== undefined && { task }),
    version: 1,
    ...(waiting && { waiting }),
  };
}

export const dropPending = ({ pending: _p, ...rest }: ResumableContinuationRecord) =>
  rest as ResumableContinuationRecord;
