import { boundSandboxOf, boundSessionsOf } from "#context/build-callback-context.js";
import type { AlsContext } from "#context/container.js";
import {
  AuthKey,
  CapabilitiesKey,
  InitiatorAuthKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import {
  isUnattendedTurn,
  readSessionSchedule,
  turnCapabilities,
} from "#context/session-schedule.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { hasSteerWorkStage, stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import { durableBatchHooks } from "#execution/code-mode/batch.js";
import * as cd from "#execution/core/continuation-driver.js";
import { enforceDurableContinuationStepLimit } from "#execution/core/max-steps-harness.js";
import {
  parkSession,
  stepSourceOf,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableJournalLimitError,
  readResumableContinuationState,
  registrationOf,
  registrations,
  withRegistration,
  type DetachedTaskCancelResult,
  type DetachedTasksPort,
  type DetachedTasksSnapshot,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableRegistration,
  type DurableToolAdmission,
  type DurableToolAskOutcome,
  type DurableToolCallBatchOptions,
  type DurableToolOutcome,
  type DurableToolPolicy,
  type DurableToolQuestion,
  type DurableToolRequest,
  type ResumableContinuationRecord,
  type ResumableStepEnv,
  type ResumableToolConfig,
  type ResumableToolContext,
  type ResumableToolSpec,
  type ResumableWaitResult,
  type SettledTaskWaitEntry,
  type ToolDetach,
  type ToolQuestion,
  type ToolTransition,
  type ToolWait,
  type ToolWakeEvent,
} from "#execution/core/tool-registration.js";
import { raceAbort } from "#execution/tool-port/call-executor.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { anchorToTurn, createFrameworkUserMessage } from "#harness/messages.js";
import { startCall } from "#harness/session-machine/calls.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { decideApproval } from "#harness/tools.js";
import {
  acceptAnswers,
  askInteractions,
  endContinuation,
  refuseAnswers,
  saveContinuations,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import {
  SessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import { SessionLimitDeclinedError } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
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
import { nextTaskHold } from "#kernel/session-state.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { taskRequestKindsFor } from "#protocol/session-projection/task-requests.js";
import type { InteractionRow, ResponseRow } from "#protocol/session-projection/tables.js";
import type { AwaitingTask } from "#protocol/task-calls.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { EMPTY_TOOL_DIRECTORY, type ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { ToolDefinition } from "#tools/definition.js";

export {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableJournalLimitError,
  readResumableContinuationState,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableToolAdmission,
  type DurableToolAskOutcome,
  type DurableToolCallBatchOptions,
  type DurableToolOutcome,
  type DurableToolPolicy,
  type DurableToolQuestion,
  type DurableToolRequest,
  type ResumableContinuationRecord,
  type ResumableStepEnv,
  type ResumableToolConfig,
  type ResumableToolContext,
  type ResumableToolSpec,
  type ResumableWaitResult,
  type ToolDetach,
  type ToolQuestion,
  type ToolTransition,
  type ToolWait,
  type ToolWakeEvent,
};

const KIND = BUILTIN_DURABLE_CONTINUATION_KIND;
const AUTHORED_TOOL_KIND: unique symbol = /*#__PURE__*/ Symbol.for("eve.authored-source-kind");
const textEncoder = new TextEncoder();
const neverAborted = new AbortController().signal;

function assertJournalLimit(state: JsonObject, maxBytes: number): void {
  const serialized = JSON.stringify(state);
  if (serialized.length * 3 <= maxBytes) return;
  const bytes = textEncoder.encode(serialized).byteLength;
  if (bytes > maxBytes) throw new DurableJournalLimitError(bytes, maxBytes);
}

function canRequestInput(rt: StepRuntime): boolean {
  const schedule = readSessionSchedule(rt.ctx);
  if (isUnattendedTurn(schedule)) return false;
  const capabilities = rt.config.capabilities ?? rt.ctx.get(CapabilitiesKey);
  if (capabilities === undefined) return true;
  return turnCapabilities(capabilities, schedule).requestInput === true;
}

const tablesOf = (store: SessionStore) => store.view().projection.view;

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

export interface ResumableDriverOptions {
  readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
  readonly extendContext?: (env: ResumableStepEnv) => Partial<ResumableToolContext>;
  readonly maxJournalBytes?: number;
  readonly now?: () => number;
  readonly onWait?: (env: ResumableStepEnv, wait: ToolWait) => Promise<ResumableWaitResult>;
  readonly pendingCancelCalls?: (
    store: SessionStore,
    state: ResumableContinuationRecord,
  ) => readonly DurableBatchCallRecord[];
}

const isSimpleWakeWait = (wait: ToolWait): wait is { readonly wakeAt: number } =>
  "wakeAt" in wait && !("child" in wait) && !("tasks" in wait);

function continuationWaitOf(wait: ToolWait | undefined): ContinuationWait | undefined {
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

function readSettledTaskEntries(raw: unknown): readonly SettledTaskWaitEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is SettledTaskWaitEntry =>
      isObject(entry) &&
      typeof entry.id === "string" &&
      typeof entry.block === "string" &&
      (entry.status === "completed" || entry.status === "failed"),
  );
}

function boundTasksOf(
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

function flushAfterSettle(store: SessionStore, blocks: readonly string[]): void {
  if (blocks.length === 0) return;
  const turnId = activeTurnIdOf(store.view().projection);
  const message = createFrameworkUserMessage("task.result", blocks.join("\n"));
  store.setSession(
    changeHistory(store.session(), {
      append: [turnId === undefined ? message : anchorToTurn(message, turnId)],
    }),
  );
}

async function checkpointSession(rt: StepRuntime, store: SessionStore): Promise<void> {
  try {
    await rt.config.checkpoint?.(store.session());
  } catch (error) {
    throw new SessionStreamWriteError(error);
  }
}

async function checkpointStart(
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

function authSnapshotOf(als: AlsContext | undefined): DetachedTaskAuthSnapshot | undefined {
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

function packAuthSnapshot(snapshot: DetachedTaskAuthSnapshot | undefined): JsonObject | undefined {
  if (snapshot === undefined) return undefined;
  return {
    current: snapshot.current,
    initiator: snapshot.initiator,
    ...(snapshot.steeredBy !== undefined && { steeredBy: [...snapshot.steeredBy] }),
  };
}

function readAuthSnapshot(value: JsonObject | undefined): DetachedTaskAuthSnapshot | undefined {
  if (!isObject(value) || !("current" in value) || !("initiator" in value)) return undefined;
  return {
    current: value.current ?? null,
    initiator: value.initiator ?? null,
    ...(Array.isArray(value.steeredBy) && { steeredBy: value.steeredBy }),
  };
}

async function withDetachedAuthSnapshot<T>(
  als: AlsContext | undefined,
  detached: boolean,
  snapshot: DetachedTaskAuthSnapshot | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!detached || als === undefined) return await fn();
  const prevAuth = als.get(AuthKey);
  const hadAuth = als.has(AuthKey);
  const prevInitiator = als.get(InitiatorAuthKey);
  const hadInitiator = als.has(InitiatorAuthKey);
  const prevSteeredBy = als.get(SteeredByKey);
  const hadSteeredBy = als.has(SteeredByKey);
  const prevSession = als.get(SessionKey);
  const nextCurrent = (snapshot?.current ?? null) as SessionAuthContext | null;
  const nextInitiator = (snapshot?.initiator ?? nextCurrent) as SessionAuthContext | null;
  const nextSteeredBy = snapshot?.steeredBy as readonly SessionAuthContext[] | undefined;
  als.set(AuthKey, nextCurrent);
  als.set(InitiatorAuthKey, nextInitiator);
  if (nextSteeredBy?.length) als.set(SteeredByKey, [...nextSteeredBy]);
  else als.delete(SteeredByKey);
  if (prevSession !== undefined) {
    als.setVirtualContext(SessionKey, {
      ...prevSession,
      auth: {
        current: nextCurrent,
        initiator: nextInitiator,
        ...(nextSteeredBy?.length && { steeredBy: [...nextSteeredBy] }),
      },
    });
  }
  try {
    return await fn();
  } finally {
    if (hadAuth) als.set(AuthKey, prevAuth as SessionAuthContext | null);
    else als.delete(AuthKey);
    if (hadInitiator) als.set(InitiatorAuthKey, prevInitiator as SessionAuthContext | null);
    else als.delete(InitiatorAuthKey);
    if (hadSteeredBy) als.set(SteeredByKey, prevSteeredBy!);
    else als.delete(SteeredByKey);
    if (prevSession !== undefined) als.setVirtualContext(SessionKey, prevSession);
  }
}

function waitingOnOfWait(wait: ToolWait | undefined): DetachedTaskWaitingOn | undefined {
  if (!wait) return undefined;
  if ("ask" in wait) return "person";
  if ("child" in wait) return "child";
  if ("hook" in wait) return "hook";
  if ("wakeAt" in wait) return "timer";
  return undefined;
}

function waitingOnOfContinuationWait(
  waiting: ContinuationWait | undefined,
): DetachedTaskWaitingOn | undefined {
  if (!waiting) return undefined;
  if (waiting.askIds?.length) return "person";
  if (waiting.hookTokens?.length) return "hook";
  if (waiting.wakeAt !== undefined) return "timer";
  return undefined;
}

function packResumableContinuation(
  callId: string,
  onSteer: ContinuationSteerPolicy,
  base: ResumableContinuationRecord,
  tr:
    | { readonly state: JsonValue; readonly wait: ToolWait }
    | { readonly detach: ToolDetach<JsonValue> },
  maxBytes: number,
  als?: AlsContext,
  meta?: { readonly canBackground?: boolean; readonly startedAtMs?: number },
): ToolContinuation {
  const detached = "detach" in tr ? (true as const) : undefined;
  const wait = "detach" in tr ? tr.detach.wait : tr.wait;
  const state = "detach" in tr ? tr.detach.state : tr.state;
  const { authSnapshot: storedAuth, pending: _pending, ...clean } = base;
  const waiting = continuationWaitOf(wait);
  const record: ResumableContinuationRecord = {
    ...clean,
    ...(!detached && storedAuth !== undefined && { authSnapshot: storedAuth }),
    ...(wait && !isSimpleWakeWait(wait) && { pending: wait as JsonObject }),
    started: true,
    state,
  };
  assertJournalLimit(record, maxBytes);
  let task: DetachedTaskMeta | undefined;
  if ("detach" in tr) {
    const authSnapshot =
      (isObject(storedAuth) ? readAuthSnapshot(storedAuth) : undefined) ?? authSnapshotOf(als);
    const waitingOn = tr.detach.waitingOn ?? waitingOnOfWait(wait);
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

function brandResumableTool<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
  extra?: Pick<DurableRegistration, "batch" | "tasks">,
): ToolDefinition<TInput, TOutput> {
  const {
    admission,
    canBackground,
    delegation,
    detaches,
    onCancel,
    onDetach,
    onSteer,
    program,
    resume,
    start,
    visibility,
    ...fields
  } = config;
  const spec =
    start !== undefined && resume !== undefined
      ? {
          ...(canBackground !== undefined && { canBackground }),
          ...(detaches && { detaches }),
          ...(onCancel && { onCancel }),
          ...(onDetach && { onDetach }),
          resume,
          start,
        }
      : undefined;
  const reg: DurableRegistration = {
    ...(admission && { admission }),
    ...(extra?.batch && { batch: true }),
    ...(canBackground !== undefined && { canBackground }),
    ...(delegation && { delegation }),
    ...(detaches && { detaches }),
    kind: "durable",
    onSteer: onSteer ?? "cancel",
    ...(program && { program }),
    ...(spec && { spec }),
    ...(extra?.tasks && { tasks: true }),
  };
  const body = {
    ...(fields as Partial<ToolDefinition<TInput, TOutput>>),
    execute: () => {
      throw new Error("Resumable tools require the eve runtime.");
    },
    ...(visibility === "deferred" && { deferred: true }),
    [TOOL_BRAND]: true as const,
  };
  Object.defineProperty(body, AUTHORED_TOOL_KIND, { enumerable: false, value: "defineTool" });
  return Object.assign(body, withRegistration(reg)) as ToolDefinition<TInput, TOutput>;
}

const resumableSpecOf = (
  specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>>,
  name: string,
  def?: HarnessToolDefinition,
): ResumableToolSpec<any, any, any> | undefined => {
  const reg = def && registrationOf(def);
  if (def && (reg?.kind !== "durable" || reg.external)) return undefined;
  if (reg?.kind === "durable" && reg.spec) return reg.spec;
  return Object.hasOwn(specs, name) ? specs[name] : undefined;
};

const isCancelProjection = (v: unknown): v is DurableCancelProjection =>
  isObject(v) && "output" in v && (v.isError === undefined || typeof v.isError === "boolean");

const dropPending = ({ pending: _p, ...rest }: ResumableContinuationRecord) =>
  rest as ResumableContinuationRecord;

const DRIVER_OPTION_KEYS = new Set([
  "definitions",
  "extendContext",
  "maxJournalBytes",
  "now",
  "onWait",
  "pendingCancelCalls",
]);

function isSpecMap(
  value: Readonly<Record<string, ResumableToolSpec<any, any, any>>> | ResumableDriverOptions,
): value is Readonly<Record<string, ResumableToolSpec<any, any, any>>> {
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  if (entries.some(([key]) => !DRIVER_OPTION_KEYS.has(key))) return true;
  return entries.some(
    ([, item]) =>
      isObject(item) && typeof item.start === "function" && typeof item.resume === "function",
  );
}

function staticDurableDefinition(
  stack: HarnessStack | undefined,
  name: string,
): HarnessToolDefinition | undefined {
  if (stack === undefined) return undefined;
  for (const entry of registrations(stack)) {
    if (
      entry.name === name &&
      entry.registration.kind === "durable" &&
      !entry.registration.external
    ) {
      return entry.definition;
    }
  }
  return undefined;
}

export function createResumableToolDriver(options?: ResumableDriverOptions): cd.ContinuationDriver;
export function createResumableToolDriver(
  specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>>,
  options?: ResumableDriverOptions,
): cd.ContinuationDriver;
export function createResumableToolDriver(
  specsOrOptions:
    | Readonly<Record<string, ResumableToolSpec<any, any, any>>>
    | ResumableDriverOptions = {},
  maybeOptions?: ResumableDriverOptions,
): cd.ContinuationDriver {
  const specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>> =
    maybeOptions !== undefined || isSpecMap(specsOrOptions)
      ? (specsOrOptions as Readonly<Record<string, ResumableToolSpec<any, any, any>>>)
      : {};
  const options: ResumableDriverOptions =
    maybeOptions !== undefined
      ? maybeOptions
      : isSpecMap(specsOrOptions)
        ? {}
        : (specsOrOptions as ResumableDriverOptions);
  const {
    definitions: regDefs,
    extendContext = durableBatchHooks.contextHelpers,
    maxJournalBytes: maxBytes = DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
    now = () => Date.now(),
    onWait = async (env, wait) => {
      if (!("callTools" in wait)) {
        throw new Error(`Unsupported wait kind for "${env.state.toolName}".`);
      }
      return await durableBatchHooks.runCallToolsBatch(env, wait);
    },
    pendingCancelCalls = durableBatchHooks.collectPendingCalls,
  } = options;

  const ctxOf = (
    callId: string,
    als?: AlsContext,
    sig: AbortSignal = neverAborted,
    toolDirectory: ToolDirectory = EMPTY_TOOL_DIRECTORY,
    extra?: Partial<ResumableToolContext>,
    env?: { readonly runtime: StepRuntime; readonly store: SessionStore },
  ): ResumableToolContext => ({
    callId,
    getSandbox: boundSandboxOf(als, sig),
    now,
    sessions: boundSessionsOf(als, callId, env),
    signal: sig,
    toolDirectory,
    ...extra,
  });

  const loadDef = async (rt: StepRuntime, store: SessionStore, name?: string, input?: unknown) => {
    const catalog =
      rt.ctx && typeof store.session === "function"
        ? await stepCatalog(stepSourceOf(rt, store))
        : undefined;
    const catalogDef = !name ? undefined : catalog?.resolve({ input, toolName: name })?.definition;
    const registeredDef = !name
      ? undefined
      : regDefs && Object.hasOwn(regDefs, name)
        ? regDefs[name]
        : staticDurableDefinition(rt.config?.harness, name);
    const def =
      catalogDef && registrationOf(catalogDef)?.kind === "durable"
        ? catalogDef
        : (registeredDef ?? catalogDef);
    return { catalog, def };
  };

  const driver: cd.ContinuationDriver = {
    async cancel(rt, store, callId) {
      await cd.cancelOwnedBatchDescendants(rt, store, callId, DURABLE_CALL_CANCELLED);
      const cur = cd.findContinuation(store, callId, KIND);
      const rec = cur && readResumableContinuationState(cur);
      const work = store.view().turn.batches.find((b) => callId in b.work)?.work[callId];
      const name = rec?.toolName ?? work?.call.toolName;
      const { def } = await loadDef(rt, store, name, rec?.input ?? work?.call.input ?? null);
      if (cur && !cur.detached && rec) {
        await durableBatchHooks.startParent(rt, store, callId, def, rec.input);
      }
      const reg = def && registrationOf(def);
      const spec = name ? resumableSpecOf(specs, name, def) : undefined;
      const steer =
        cur?.onSteer === "cancel" || (reg?.kind === "durable" && reg.onSteer === "cancel");
      await withdrawAsks(
        store,
        asksAbout(store, callId),
        steer ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
      );
      const afterSettle: string[] = [];
      const pendingSettled =
        rec?.pending?.tasks === true ? readSettledTaskEntries(rec.pending.settled) : undefined;
      const extra = {
        pendingBatchCalls: rec && pendingCancelCalls?.(store, rec),
        steeringSignal: rt.config.steeringSignal,
        tasks: boundTasksOf(rt, store, afterSettle, pendingSettled),
      };
      const out =
        spec?.onCancel && rec
          ? await withDetachedAuthSnapshot(
              rt.ctx,
              cur?.detached === true,
              cur?.task?.authSnapshot,
              () =>
                Promise.resolve(
                  spec.onCancel!(
                    rec.state,
                    ctxOf(callId, rt.ctx, AbortSignal.timeout(5_000), undefined, extra, {
                      runtime: rt,
                      store,
                    }),
                  ),
                ),
            )
          : undefined;
      if (cur?.detached)
        return void (await store.apply(endContinuation(store.view(), callId, "cancelled")));
      const settle = async (v: JsonValue, err: boolean, u?: TokenUsage) => {
        await cd.settleProjectedContinuationCall(rt, store, callId, name, def, v, err, u);
        flushAfterSettle(store, afterSettle);
      };
      if (out !== undefined) {
        return isCancelProjection(out)
          ? await settle(out.output, out.isError === true, out.usage)
          : await settle(out, false);
      }
      if (steer) return await settle({ interrupted: true }, false);
      await cd.settleContinuationCall(rt, store, callId, name, {
        type: "error-text",
        value: DURABLE_CALL_CANCELLED,
      });
    },
    async detach(rt, store, callId) {
      const cur = cd.findContinuation(store, callId, KIND);
      const rec = cur && readResumableContinuationState(cur);
      if (!cur || cur.detached || !rec) return;
      const { catalog, def } = await loadDef(rt, store, rec.toolName, rec.input);
      const spec = resumableSpecOf(specs, rec.toolName, def);
      if (!spec?.onDetach) {
        await driver.cancel(rt, store, callId);
        return;
      }
      await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
      const tCtx = ctxOf(callId, rt.ctx, rt.config.abortSignal, catalog?.directory, undefined, {
        runtime: rt,
        store,
      });
      const detached = await Promise.resolve(spec.onDetach(rec.state, tCtx));
      const packed = packResumableContinuation(
        callId,
        "keep",
        rec,
        { detach: detached },
        maxBytes,
        rt.ctx,
      );
      await cd.settleProjectedContinuationCall(
        rt,
        store,
        callId,
        rec.toolName,
        def,
        detached.receipt,
        false,
      );
      await store.apply(saveContinuations(store.view(), [packed]));
    },
    inspect: (rt, store) => {
      const owned = new Set(store.view().turn.batches.flatMap((b) => (b.owner ? [b.owner] : [])));
      const base = inspectHooked(store, KIND);
      const withChildren =
        rt.hostPorts?.host?.sessions?.inspectChildWaits?.(rt, store, base) ?? base;
      return withChildren.map((s) =>
        owned.has(s.callId) ? { ...s, waiting: { hookTokens: [`batch:${s.callId}`] as const } } : s,
      );
    },
    kind: KIND,
    recoverInterrupted: durableBatchHooks.recoverInterrupted,
    resumeBatch: durableBatchHooks.resumeBatch,
    async resume(rt, store, callId) {
      const cur = cd.findContinuation(store, callId, KIND);
      const init = cur && readResumableContinuationState(cur);
      const cont = (): StepResult => ({ outcome: { kind: "continue" }, session: store.session() });
      if (!cur || !init) return cont();
      let rec = init;
      const detached = cur.detached === true;
      return await withDetachedAuthSnapshot(rt.ctx, detached, cur.task?.authSnapshot, async () => {
        const { catalog: baseCat, def } = await loadDef(rt, store, rec.toolName, rec.input);
        const afterSettle: string[] = [];
        const settle = (v: JsonValue, err: boolean, u?: TokenUsage) =>
          cd.settleProjectedContinuationCall(rt, store, callId, rec.toolName, def, v, err, u);
        const finish = async (
          v: JsonValue,
          err: boolean,
          raw?: boolean,
          u?: TokenUsage,
        ): Promise<StepResult> => {
          await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
          if (detached)
            await cd.completeDetachedContinuation(rt, store, callId, rec.toolName, def, v, err);
          else if (raw)
            await cd.settleContinuationCall(
              rt,
              store,
              callId,
              rec.toolName,
              { type: "error-text", value: String(v) },
              u,
            );
          else await settle(v, err, u);
          flushAfterSettle(store, afterSettle);
          return cont();
        };
        const spec = resumableSpecOf(specs, rec.toolName, def);
        if (!spec) return await finish(`Unknown durable tool "${rec.toolName}".`, true, true);
        const catalog = rec.excludedTools?.length
          ? baseCat?.narrow(new Set(rec.excludedTools))
          : baseCat;
        const { waiting: _w, ...unparked } = cur;
        const persist = async (
          waiting?: ContinuationWait,
          patch?: Record<string, JsonValue | undefined>,
        ) => {
          if (patch) {
            const next: Record<string, JsonValue> = { ...rec };
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined) delete next[k];
              else next[k] = v;
            }
            rec = next as ResumableContinuationRecord;
          }
          assertJournalLimit(rec, maxBytes);
          const nextTask =
            unparked.task !== undefined
              ? {
                  ...unparked.task,
                  ...(waitingOnOfContinuationWait(waiting) !== undefined && {
                    waitingOn: waitingOnOfContinuationWait(waiting),
                  }),
                }
              : undefined;
          await store.apply(
            saveContinuations(store.view(), [
              {
                ...unparked,
                ...(nextTask !== undefined && { task: nextTask }),
                state: rec,
                ...(waiting && { waiting }),
              },
            ]),
          );
          if (waiting === undefined) await checkpointSession(rt, store);
        };
        const env: ResumableStepEnv = {
          callId,
          catalog,
          definition: def,
          onSteer: cur.onSteer ?? "cancel",
          persist,
          runtime: rt,
          get state() {
            return rec;
          },
          store,
        };
        const tCtx = ctxOf(
          callId,
          rt.ctx,
          rt.config.abortSignal,
          catalog?.directory,
          {
            ...extendContext?.(env),
            ...(!detached &&
              cur.onSteer !== "keep" &&
              rt.config.steeringSignal && { steeringSignal: rt.config.steeringSignal }),
            ...(!detached &&
              spec.onDetach !== undefined &&
              (cur.canBackground === true || spec.canBackground === true) &&
              hasSteerWorkStage(rt.config.harness) &&
              rt.config.steeringSignal && { yieldSignal: rt.config.steeringSignal }),
            tasks: boundTasksOf(rt, store, afterSettle),
          },
          { runtime: rt, store },
        );
        const park = (wakeAt?: number): StepResult => {
          if (detached && !store.view().turn.batches.length) {
            const held = workingTaskIdsOf(rt, store);
            if (held.length > 0 && nextTaskHold.read(store.session().state) !== undefined) {
              return {
                outcome: {
                  kind: "waiting",
                  hold: { kind: "tasks", taskIds: held },
                  ...(wakeAt !== undefined && { wakeAt }),
                },
                session: store.session(),
              };
            }
            return {
              outcome: {
                kind: activeTurnIdOf(store.view().projection) !== undefined ? "continue" : "idle",
              },
              session: store.session(),
            };
          }
          return parkSession(rt, store, wakeAt);
        };
        const abortSig = rt.config.abortSignal;
        const runTr = (
          p: Promise<ToolTransition<JsonValue, JsonValue>> | ToolTransition<JsonValue, JsonValue>,
        ) => raceAbort(Promise.resolve(p), abortSig);
        const runAsk = async (
          askId: string,
          askCount?: number,
        ): Promise<ToolTransition<JsonValue, JsonValue> | StepResult> => {
          const ans = standingAnswer(store, askId);
          if (!ans) {
            const row = tablesOf(store).interactions[askId];
            if (row && row.status !== "open")
              throw new Error("The question was withdrawn before it was answered.");
            if (askCount !== undefined) rec = { ...rec, askCount, pending: { askId } };
            return (await persist({ askIds: [askId] }), park());
          }
          await settleAsks(store, [ans]);
          rec = { ...dropPending(rec), ...(askCount !== undefined && { askCount }) };
          return await runTr(
            spec.resume(rec.state, { answer: answerOf(ans), kind: "answer" }, tCtx),
          );
        };
        let doneResult:
          | {
              readonly err: boolean;
              readonly raw?: boolean;
              readonly u?: TokenUsage;
              readonly v: JsonValue;
            }
          | undefined;
        try {
          const defReg = def && registrationOf(def);
          const isDetachingTimerPoll =
            (spec.detaches === true || (defReg?.kind === "durable" && defReg.detaches === true)) &&
            rec.started === true &&
            rec.pending === undefined &&
            rec.pendingBatch === undefined &&
            rec.pendingBatchOutcomes === undefined &&
            cur.waiting?.wakeAt !== undefined;
          if (!detached && !isDetachingTimerPoll) {
            const reentries = (rec.reentries ?? 0) + 1;
            const limitError = enforceDurableContinuationStepLimit(rt.ctx, reentries);
            if (limitError !== undefined) {
              if (rec.started === true && spec.onCancel !== undefined) {
                try {
                  await spec.onCancel(rec.state, tCtx);
                } catch {}
              }
              return await finish(limitError, true, true);
            }
            rec = { ...rec, reentries };
          }
          const p = rec.pending;
          let tr: ToolTransition<JsonValue, JsonValue>;
          if (p && ("ask" in p || "callTools" in p || "child" in p))
            tr = { state: rec.state, wait: p as ToolWait };
          else if (rec.pendingBatch || rec.pendingBatchOutcomes)
            tr = { state: rec.state, wait: { callTools: [] } };
          else if (p && typeof p.askId === "string") {
            const r = await runAsk(p.askId);
            if ("outcome" in r) return r;
            tr = r;
          } else if (p && "hook" in p) {
            rec = dropPending(rec);
            tr = await runTr(spec.resume(rec.state, { kind: "hook" }, tCtx));
          } else if (p && p.tasks === true) {
            const settled = readSettledTaskEntries(p.settled);
            const wakeAt = cur.waiting?.wakeAt;
            rec = dropPending(rec);
            const ev: ToolWakeEvent =
              settled.length === 0 && wakeAt !== undefined && wakeAt <= now()
                ? { kind: "wake", now: now() }
                : { kind: "tasks", settled };
            tr = await runTr(spec.resume(rec.state, ev, tCtx));
          } else {
            const ev: ToolWakeEvent =
              cur.waiting?.wakeAt !== undefined ? { kind: "wake", now: now() } : { kind: "resume" };
            if (!rec.started) await checkpointStart(rt, store, callId, def, rec.input, abortSig);
            tr = rec.started
              ? await runTr(spec.resume(rec.state, ev, tCtx))
              : await runTr(spec.start(rec.input, tCtx));
          }
          while (true) {
            if ("done" in tr) {
              doneResult = { err: tr.isError === true, u: tr.usage, v: tr.done };
              break;
            }
            if ("detach" in tr) {
              await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
              if (!detached) await settle(tr.detach.receipt, false);
              await store.apply(
                saveContinuations(store.view(), [
                  packResumableContinuation(callId, "keep", rec, tr, maxBytes, rt.ctx),
                ]),
              );
              return cont();
            }
            const { state: nextState, wait } = tr;
            rec = { ...dropPending(rec), started: true, state: nextState };
            if (isSimpleWakeWait(wait)) {
              const wake = continuationWaitOf(wait)!;
              if (wake.wakeAt! > now()) return (await persist(wake), park(wake.wakeAt));
              return (await persist(wake), cont());
            } else if ("tasks" in wait) {
              const wake = continuationWaitOf(wait)!;
              rec = { ...rec, pending: { settled: [], tasks: true } };
              return (await persist(wake), cont());
            } else if ("hook" in wait) {
              rec = { ...rec, pending: { hook: wait.hook } };
              return (await persist({ hookTokens: [wait.hook] }), park());
            } else if ("ask" in wait) {
              if (!canRequestInput(rt)) {
                tr = await runTr(
                  spec.resume(rec.state, { answer: { unavailable: true }, kind: "answer" }, tCtx),
                );
                continue;
              }
              const idx = rec.askCount ?? 0;
              const askId = `${rec.turnId ?? "turn"}:${callId}:ask:${idx}`;
              if (!tablesOf(store).interactions[askId]) {
                const q = wait.ask;
                await openAsks(store, [
                  {
                    interactionId: askId,
                    request: {
                      allowFreeform: q.allowFreeform ?? !q.options,
                      kind: "question",
                      prompt: q.prompt,
                      ...(q.options && { display: "select", options: q.options }),
                    },
                    subject: { callId },
                  },
                ]);
              }
              const r = await runAsk(askId, idx + 1);
              if ("outcome" in r) return r;
              tr = r;
            } else {
              const sessions = rt.hostPorts?.host?.sessions;
              const isChild = "child" in wait && sessions !== undefined;
              if (!isChild && !onWait)
                throw new Error(`Tool "${rec.toolName}" requires a host wait handler.`);
              rec = { ...rec, pending: wait as JsonObject };
              if (isChild && !init.started) return (await persist(), cont());
              const res = isChild ? await sessions.waitChild(env, wait) : await onWait!(env, wait);
              if (res.kind === "parked") return res.stepResult;
              rec = {
                ...dropPending(rec),
                ...("callTools" in wait && { round: (rec.round ?? 0) + 1 }),
              };
              tr = await runTr(spec.resume(rec.state, res.event, tCtx));
            }
          }
        } catch (error) {
          throwIfSessionStreamDead(error);
          if (rt.config.abortSignal?.aborted || error instanceof SessionLimitDeclinedError)
            throw error;
          doneResult = { err: true, raw: true, v: toErrorMessage(error) };
        }
        return await finish(doneResult.v, doneResult.err, doneResult.raw, doneResult.u);
      });
    },
    start(input) {
      const { callId, ctx, definition, event, excludedTools, input: rawInput, toolName } = input;
      const reg = definition && registrationOf(definition);
      if (reg?.kind !== "durable" || reg.external) return undefined;
      const spec = reg.spec;
      if (Object.hasOwn(specs, toolName) ? spec && spec.start !== specs[toolName]!.start : !spec)
        return undefined;
      const effectiveSpec = Object.hasOwn(specs, toolName) ? specs[toolName] : spec;
      const canBackground =
        effectiveSpec?.onDetach !== undefined &&
        (effectiveSpec.canBackground === true ||
          (reg?.kind === "durable" && reg.canBackground === true));
      const authSnapshot = packAuthSnapshot(authSnapshotOf(ctx));
      const state = {
        ...(authSnapshot !== undefined && { authSnapshot }),
        ...(event && { event }),
        ...(excludedTools?.length && { excludedTools }),
        input: (rawInput ?? null) as JsonValue,
        state: null,
        toolName,
        ...(event?.turnId && { turnId: event.turnId }),
      } as ResumableContinuationRecord;
      return {
        callId,
        ...(canBackground && { canBackground: true }),
        kind: KIND,
        onSteer: reg.onSteer ?? "cancel",
        startedAtMs: now(),
        state,
        version: 1,
      };
    },
    async startInline(c, def, opts) {
      const base = readResumableContinuationState(c);
      const reg = def && registrationOf(def);
      const spec =
        base && !(reg?.kind === "durable" && (reg.batch || reg.delegation || reg.tasks))
          ? resumableSpecOf(specs, base.toolName, def)
          : undefined;
      if (!base || !spec) return { continuation: c, kind: "continuation" };
      const canBackground =
        !c.detached &&
        spec.onDetach !== undefined &&
        (c.canBackground === true ||
          spec.canBackground === true ||
          (reg?.kind === "durable" && reg.canBackground === true));
      const baseWithAuth: ResumableContinuationRecord =
        base.authSnapshot !== undefined
          ? base
          : (() => {
              const snap = packAuthSnapshot(authSnapshotOf(opts.ctx));
              return snap === undefined ? base : { ...base, authSnapshot: snap };
            })();
      const tr = await spec.start(
        baseWithAuth.input,
        ctxOf(
          c.callId,
          opts.ctx,
          opts.abortSignal,
          opts.toolDirectory,
          canBackground && opts.yieldSignal !== undefined
            ? { yieldSignal: opts.yieldSignal }
            : undefined,
        ),
      );
      if ("done" in tr)
        return { ...(tr.isError && { isError: true }), kind: "done", output: tr.done };
      if (opts.abortSignal?.aborted) {
        if (spec.onCancel) {
          const state = "detach" in tr ? tr.detach.state : tr.state;
          await Promise.resolve(
            spec.onCancel(
              state,
              ctxOf(c.callId, opts.ctx, AbortSignal.timeout(5_000), opts.toolDirectory),
            ),
          ).catch(() => {});
        }
        return { isError: true, kind: "done", output: DURABLE_CALL_CANCELLED };
      }
      const continuation = packResumableContinuation(
        c.callId,
        c.onSteer ?? "cancel",
        baseWithAuth,
        tr,
        maxBytes,
        opts.ctx,
        {
          ...(canBackground && { canBackground: true }),
          startedAtMs: c.startedAtMs ?? now(),
        },
      );
      return "detach" in tr
        ? { continuation, kind: "detach", receipt: tr.detach.receipt }
        : { continuation, kind: "continuation" };
    },
    async cancelInline(c, def, opts) {
      const rec = readResumableContinuationState(c);
      const spec = rec ? resumableSpecOf(specs, rec.toolName, def) : undefined;
      if (!rec || !spec?.onCancel) return;
      await Promise.resolve(
        spec.onCancel(
          rec.state,
          ctxOf(c.callId, opts.ctx, AbortSignal.timeout(5_000), opts.toolDirectory),
        ),
      ).catch(() => {});
    },
  };
  return driver;
}

export const defineResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
  extra?: Pick<DurableRegistration, "batch" | "tasks">,
): ToolDefinition<TInput, TOutput> => brandResumableTool(config, extra);

export const defineBatchResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
): ToolDefinition<TInput, TOutput> => defineResumableTool(config, { batch: true });
