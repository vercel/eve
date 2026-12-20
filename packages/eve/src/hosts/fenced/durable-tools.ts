import { boundSandboxOf, boundSessionsOf } from "#context/build-callback-context.js";
import type { AlsContext } from "#context/container.js";
import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import * as cd from "#execution/core/continuation-driver.js";
import { enforceDurableContinuationStepLimit } from "#execution/core/max-steps-harness.js";
import { callProgress } from "#harness/call-facts.js";
import {
  LiveStepScopeKey,
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  registrationOf,
  registrations,
  withRegistration,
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
  type ResumableToolConfig,
  type ResumableToolContext,
  type ResumableToolSpec,
  type ToolQuestion,
  type ToolTransition,
  type ToolWait,
  type ToolWakeEvent,
} from "#execution/core/tool-registration.js";
import { raceAbort } from "#execution/tool-port/call-executor.js";
import { approvedClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { startCall } from "#harness/session-machine/calls.js";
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
import type { StepCoordinates, StepResult } from "#harness/types.js";
import type {
  ContinuationSteerPolicy,
  ContinuationSummary,
  ContinuationWait,
  ToolContinuation,
} from "#kernel/continuation.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { InteractionRow, ResponseRow } from "#protocol/session-projection/tables.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { EMPTY_TOOL_DIRECTORY, type ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { ToolDefinition } from "#tools/definition.js";

export type {
  DurableBatchCallRecord,
  DurableCancelProjection,
  DurableToolAdmission,
  DurableToolAskOutcome,
  DurableToolCallBatchOptions,
  DurableToolOutcome,
  DurableToolPolicy,
  DurableToolQuestion,
  DurableToolRequest,
  ResumableToolConfig,
  ResumableToolContext,
  ResumableToolSpec,
  ToolQuestion,
  ToolTransition,
  ToolWait,
  ToolWakeEvent,
};

export const BUILTIN_DURABLE_CONTINUATION_KIND = "builtin-durable";
export const DEFAULT_DURABLE_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;
export const DURABLE_CALL_CANCELLED = "The durable tool call was cancelled before it completed.";

const KIND = BUILTIN_DURABLE_CONTINUATION_KIND;
const AUTHORED_TOOL_KIND: unique symbol = /*#__PURE__*/ Symbol.for("eve.authored-source-kind");
const textEncoder = new TextEncoder();
const neverAborted = new AbortController().signal;

export class DurableJournalLimitError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit: number) {
    super(`Durable tool journal exceeded ${String(limit)} bytes (${String(bytes)} bytes).`);
    this.name = "DurableJournalLimitError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

function assertJournalLimit(state: JsonObject, maxBytes: number): void {
  const serialized = JSON.stringify(state);
  if (serialized.length * 3 <= maxBytes) return;
  const bytes = textEncoder.encode(serialized).byteLength;
  if (bytes > maxBytes) throw new DurableJournalLimitError(bytes, maxBytes);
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

const readyExternalHooks = new Set<string>();
const sessionWakers = new Map<string, () => void>();

export function registerSessionWaker(sessionId: string, wake: () => void): () => void {
  sessionWakers.set(sessionId, wake);
  return () => {
    if (sessionWakers.get(sessionId) === wake) sessionWakers.delete(sessionId);
  };
}

export function signalExternalHook(token: string, sessionId?: string): void {
  readyExternalHooks.add(token);
  if (sessionId !== undefined) sessionWakers.get(sessionId)?.();
}

export function consumeExternalHook(token: string): boolean {
  return readyExternalHooks.delete(token);
}

export function inspectHooked(store: SessionStore, kind: string): ContinuationSummary[] {
  const tables = tablesOf(store);
  return cd.continuationsOfKind(store, kind).map((summary) => {
    const ready = summary.waiting?.hookTokens?.some((id) =>
      id in tables.interactions
        ? tables.interactions[id]!.status !== "open" || standingAnswer(store, id) !== undefined
        : readyExternalHooks.has(id),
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

export type ResumableContinuationRecord = JsonObject & {
  readonly askCount?: number;
  readonly event?: { readonly [K in keyof StepCoordinates]: StepCoordinates[K] };
  readonly excludedTools?: readonly string[];
  readonly input: JsonValue;
  readonly pending?: JsonObject;
  readonly reentries?: number;
  readonly round?: number;
  readonly started?: boolean;
  readonly state: JsonValue;
  readonly toolName: string;
  readonly turnId?: string;
};

export interface ResumableStepEnv {
  readonly callId: string;
  readonly catalog: StepCatalog | undefined;
  readonly definition: HarnessToolDefinition | undefined;
  readonly onSteer: ContinuationSteerPolicy;
  readonly persist: (
    w?: ContinuationWait,
    patch?: Record<string, JsonValue | undefined>,
  ) => Promise<void>;
  readonly runtime: StepRuntime;
  readonly state: ResumableContinuationRecord;
  readonly store: SessionStore;
}

export type ResumableWaitResult =
  | { readonly event: ToolWakeEvent; readonly kind: "event" }
  | { readonly kind: "parked"; readonly stepResult: StepResult };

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

export const readResumableContinuationState = (
  entry: ToolContinuation,
): ResumableContinuationRecord | undefined => {
  const s = entry.state;
  return isObject(s) &&
    typeof s.toolName === "string" &&
    (s.turnId === undefined || typeof s.turnId === "string")
    ? (s as ResumableContinuationRecord)
    : undefined;
};

const isSimpleWakeWait = (wait: ToolWait): wait is { readonly wakeAt: number } =>
  "wakeAt" in wait && !("child" in wait);

function continuationWaitOf(wait: ToolWait | undefined): ContinuationWait | undefined {
  if (!wait) return undefined;
  if (isSimpleWakeWait(wait)) {
    if (!Number.isFinite(wait.wakeAt)) throw new TypeError(`wakeAt must be finite: ${wait.wakeAt}`);
    return { wakeAt: wait.wakeAt };
  }
  if ("hook" in wait) {
    return {
      hookTokens: [wait.hook, ...(wait.hooks ?? []), ...(wait.interactionIds ?? [])],
    };
  }
  return undefined;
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

function packResumableContinuation(
  callId: string,
  onSteer: ContinuationSteerPolicy,
  base: ResumableContinuationRecord,
  tr:
    | { readonly state: JsonValue; readonly wait: ToolWait }
    | {
        readonly detach: {
          readonly receipt: string;
          readonly state: JsonValue;
          readonly wait?: ToolWait;
        };
      },
  maxBytes: number,
): ToolContinuation {
  const detached = "detach" in tr ? (true as const) : undefined;
  const wait = "detach" in tr ? tr.detach.wait : tr.wait;
  const state = "detach" in tr ? tr.detach.state : tr.state;
  const { pending: _pending, ...clean } = base;
  const waiting =
    continuationWaitOf(wait) ??
    (detached && wait !== undefined && "child" in wait
      ? { hookTokens: ["detached-child-wait"] as const }
      : undefined);
  const record: ResumableContinuationRecord = {
    ...clean,
    ...(wait && !isSimpleWakeWait(wait) && { pending: wait as JsonObject }),
    started: true,
    state,
  };
  assertJournalLimit(record, maxBytes);
  return {
    callId,
    ...(detached && { detached }),
    kind: KIND,
    onSteer: detached ? "keep" : onSteer,
    state: record,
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
  build: NonNullable<DurableRegistration["build"]>,
  extra?: Pick<DurableRegistration, "batch">,
): ToolDefinition<TInput, TOutput> {
  const {
    admission,
    delegation,
    detaches,
    onCancel,
    onSteer,
    program,
    resume,
    start,
    visibility,
    ...fields
  } = config;
  const spec =
    start !== undefined && resume !== undefined
      ? { ...(onCancel && { onCancel }), resume, start }
      : undefined;
  const reg: DurableRegistration = {
    ...(admission && { admission }),
    ...(extra?.batch && { batch: true }),
    build,
    ...(delegation && { delegation }),
    ...(detaches && { detaches }),
    kind: "durable",
    onSteer: onSteer ?? "cancel",
    ...(program && { program }),
    ...(spec && { spec }),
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
  if (Object.hasOwn(specs, name)) return specs[name];
  const reg = def && registrationOf(def);
  return reg?.kind === "durable" && !reg.external ? reg.spec : undefined;
};

const isCancelProjection = (v: unknown): v is DurableCancelProjection =>
  isObject(v) && "output" in v && (v.isError === undefined || typeof v.isError === "boolean");

const dropPending = ({ pending: _p, ...rest }: ResumableContinuationRecord) =>
  rest as ResumableContinuationRecord;

export function createResumableToolDriver(
  specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>> = {},
  options: ResumableDriverOptions = {},
): cd.ContinuationDriver {
  const {
    definitions: regDefs,
    extendContext,
    maxJournalBytes: maxBytes = DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
    now = () => Date.now(),
    onWait,
    pendingCancelCalls,
  } = options;

  const ctxOf = (
    callId: string,
    als?: AlsContext,
    sig: AbortSignal = neverAborted,
    toolDirectory: ToolDirectory = EMPTY_TOOL_DIRECTORY,
    extra?: Partial<ResumableToolContext>,
    env?: { readonly runtime: StepRuntime; readonly store: SessionStore },
  ): ResumableToolContext => {
    const liveEnv = env ?? als?.get(LiveStepScopeKey);
    return {
      callId,
      getSandbox: boundSandboxOf(als, sig),
      now,
      ...(liveEnv && {
        progress: async (update: JsonValue) => {
          await liveEnv.store.publish(callProgress(callId, update));
        },
        sessionId: liveEnv.store.session().sessionId,
      }),
      sessions: boundSessionsOf(als, callId, liveEnv),
      signal: sig,
      toolDirectory,
      ...extra,
    };
  };

  const loadDef = async (rt: StepRuntime, store: SessionStore, name?: string, input?: unknown) => {
    const catalog =
      rt.ctx && typeof store.session === "function"
        ? await stepCatalog(stepSourceOf(rt, store))
        : undefined;
    const def = !name
      ? undefined
      : regDefs && Object.hasOwn(regDefs, name)
        ? regDefs[name]
        : catalog?.resolve({ input, toolName: name })?.definition;
    return { catalog, def };
  };

  return {
    async cancel(rt, store, callId) {
      const cur = cd.findContinuation(store, callId, KIND);
      const rec = cur && readResumableContinuationState(cur);
      const work = store.view().turn.batches.find((b) => callId in b.work)?.work[callId];
      const name = rec?.toolName ?? work?.call.toolName;
      const { def } = await loadDef(rt, store, name, rec?.input ?? work?.call.input ?? null);
      const reg = def && registrationOf(def);
      const spec = name ? resumableSpecOf(specs, name, def) : undefined;
      const steer =
        cur?.onSteer === "cancel" || (reg?.kind === "durable" && reg.onSteer === "cancel");
      await withdrawAsks(
        store,
        asksAbout(store, callId),
        steer ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
      );
      const extra = {
        pendingBatchCalls: rec && pendingCancelCalls?.(store, rec),
        steeringSignal: rt.config.steeringSignal,
      };
      const out =
        spec?.onCancel && rec
          ? await spec.onCancel(
              rec.state,
              ctxOf(callId, rt.ctx, rt.config.abortSignal, undefined, extra, {
                runtime: rt,
                store,
              }),
            )
          : undefined;
      if (cur?.detached)
        return void (await store.apply(
          endContinuation(store.view(), callId, "cancelled", {
            keepTaskOpen: false,
            settleCall: { outcome: "cancelled" },
          }),
        ));
      const settle = (v: JsonValue, err: boolean, u?: TokenUsage) =>
        cd.settleProjectedContinuationCall(rt, store, callId, name, def, v, err, u);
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
    inspect: (rt, store) => {
      const base = inspectHooked(store, KIND);
      return rt.hostPorts?.host?.sessions?.inspectChildWaits?.(rt, store, base) ?? base;
    },
    kind: KIND,
    async resume(rt, store, callId) {
      const cur = cd.findContinuation(store, callId, KIND);
      const init = cur && readResumableContinuationState(cur);
      const cont = (): StepResult => ({ outcome: { kind: "continue" }, session: store.session() });
      if (!cur || !init) return cont();
      let rec = init;
      const detached = cur.detached === true;
      const { catalog: baseCat, def } = await loadDef(rt, store, rec.toolName, rec.input);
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
          await cd.completeDetachedContinuation(rt, store, callId, rec.toolName, def, v, err, u);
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
        await store.apply(
          saveContinuations(store.view(), [
            { ...unparked, state: rec, ...(waiting && { waiting }) },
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
          ...(rt.config.steeringSignal && { steeringSignal: rt.config.steeringSignal }),
        },
        { runtime: rt, store },
      );
      const park = (wakeAt?: number): StepResult =>
        detached && !store.view().turn.batches.length
          ? {
              outcome: {
                kind: activeTurnIdOf(store.view().projection) !== undefined ? "continue" : "idle",
              },
              session: store.session(),
            }
          : parkSession(rt, store, wakeAt);
      const abortSig = rt.config.abortSignal;
      const runTr = (
        p: Promise<ToolTransition<JsonValue, JsonValue>> | ToolTransition<JsonValue, JsonValue>,
      ) => raceAbort(Promise.resolve(p), abortSig);
      const runAsks = async (
        askIds: readonly string[],
        saved: Readonly<Record<string, DurableToolAskOutcome>>,
        askCount?: number,
        wakeHook?: string,
      ): Promise<ToolTransition<JsonValue, JsonValue> | StepResult> => {
        if (wakeHook !== undefined && consumeExternalHook(wakeHook)) {
          await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
          rec = { ...dropPending(rec), ...(askCount !== undefined && { askCount }) };
          return await runTr(spec.resume(rec.state, { kind: "hook" }, tCtx));
        }
        const nextAnswers: Record<string, DurableToolAskOutcome> = { ...saved };
        const newlyAnswered = [];
        const pendingIds: string[] = [];
        for (const askId of askIds) {
          if (nextAnswers[askId] !== undefined) continue;
          const ans = standingAnswer(store, askId);
          if (ans) {
            newlyAnswered.push(ans);
            nextAnswers[askId] = answerOf(ans);
          } else {
            const row = tablesOf(store).interactions[askId];
            if (row && row.status !== "open")
              throw new Error("The question was withdrawn before it was answered.");
            pendingIds.push(askId);
          }
        }
        if (newlyAnswered.length > 0) await settleAsks(store, newlyAnswered);
        const [firstPending, ...restPending] = pendingIds;
        if (firstPending !== undefined) {
          const serializedAnswers: Record<string, JsonValue> = {};
          for (const [k, v] of Object.entries(nextAnswers)) {
            serializedAnswers[k] = {
              ...(v.optionId !== undefined && { optionId: v.optionId }),
              ...(v.text !== undefined && { text: v.text }),
              ...(v.unavailable !== undefined && { unavailable: v.unavailable }),
            };
          }
          rec = {
            ...rec,
            ...(askCount !== undefined && { askCount }),
            pending: {
              askIds: [...askIds],
              answers: serializedAnswers,
              ...(wakeHook !== undefined && { wakeHook }),
            },
          };
          const tokens: [string, ...string[]] = [
            firstPending,
            ...restPending,
            ...(wakeHook !== undefined ? [wakeHook] : []),
          ];
          return (await persist({ hookTokens: tokens }), park());
        }
        const answers = askIds.map((id) => nextAnswers[id]!);
        rec = { ...dropPending(rec), ...(askCount !== undefined && { askCount }) };
        return await runTr(
          spec.resume(rec.state, { answer: answers[0]!, answers, kind: "answer" }, tCtx),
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
        if (!detached) {
          const reentries = (rec.reentries ?? 0) + 1;
          const limitError = enforceDurableContinuationStepLimit(rt.ctx, reentries);
          if (limitError !== undefined) return await finish(limitError, true, true);
          rec = { ...rec, reentries };
        }
        const p = rec.pending;
        let tr: ToolTransition<JsonValue, JsonValue>;
        if (p && ("ask" in p || "asks" in p || "callTools" in p || "child" in p))
          tr = { state: rec.state, wait: p as ToolWait };
        else if (rec.pendingBatch || rec.pendingBatchOutcomes)
          tr = { state: rec.state, wait: { callTools: [] } };
        else if (p && typeof p.askId === "string") {
          const r = await runAsks([p.askId], {});
          if ("outcome" in r) return r;
          tr = r;
        } else if (p && Array.isArray(p.askIds)) {
          const r = await runAsks(
            p.askIds as readonly string[],
            (p.answers as Readonly<Record<string, DurableToolAskOutcome>> | undefined) ?? {},
            undefined,
            typeof p.wakeHook === "string" ? p.wakeHook : undefined,
          );
          if ("outcome" in r) return r;
          tr = r;
        } else if (p && "hook" in p) {
          if (typeof p.hook === "string") consumeExternalHook(p.hook);
          rec = dropPending(rec);
          tr = await runTr(spec.resume(rec.state, { kind: "hook" }, tCtx));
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
                packResumableContinuation(callId, "keep", rec, tr, maxBytes),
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
          } else if ("hook" in wait) {
            const tokens: [string, ...string[]] = [
              wait.hook,
              ...(wait.hooks ?? []),
              ...(wait.interactionIds ?? []),
            ];
            rec = {
              ...rec,
              pending: {
                hook: wait.hook,
                ...(wait.hooks?.length && { hooks: [...wait.hooks] }),
                ...(wait.interactionIds?.length && { interactionIds: [...wait.interactionIds] }),
              },
            };
            return (await persist({ hookTokens: tokens }), park());
          } else if ("ask" in wait || "asks" in wait) {
            const questions = "asks" in wait ? wait.asks : [wait.ask];
            const idx = rec.askCount ?? 0;
            const askIds = questions.map(
              (_, i) => `${rec.turnId ?? "turn"}:${callId}:ask:${idx + i}`,
            );
            const toOpen = questions.flatMap((q, i) => {
              const askId = askIds[i]!;
              return tablesOf(store).interactions[askId]
                ? []
                : [
                    {
                      interactionId: askId,
                      request: {
                        allowFreeform: q.allowFreeform ?? !q.options,
                        kind: "question" as const,
                        prompt: q.prompt,
                        ...(q.options && { display: "select" as const, options: q.options }),
                      },
                      subject: { callId },
                    },
                  ];
            });
            for (const item of toOpen) await openAsks(store, [item]);
            const r = await runAsks(askIds, {}, idx + questions.length, wait.wakeHook);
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
    },
    start(input) {
      const { callId, definition, event, excludedTools, input: rawInput, toolName } = input;
      const reg = definition && registrationOf(definition);
      const spec = reg?.kind === "durable" && !reg.external ? reg.spec : undefined;
      if (Object.hasOwn(specs, toolName) ? spec && spec.start !== specs[toolName]!.start : !spec)
        return undefined;
      const state = {
        ...(event && { event }),
        ...(excludedTools?.length && { excludedTools }),
        input: (rawInput ?? null) as JsonValue,
        state: null,
        toolName,
        ...(event?.turnId && { turnId: event.turnId }),
      } as ResumableContinuationRecord;
      return {
        callId,
        kind: KIND,
        onSteer: (reg?.kind === "durable" ? reg.onSteer : undefined) ?? "cancel",
        state,
        version: 1,
      };
    },
    async startInline(c, def, opts) {
      const base = readResumableContinuationState(c);
      const reg = def && registrationOf(def);
      const spec =
        base && !(reg?.kind === "durable" && (reg.batch || (reg.delegation && !reg.detaches)))
          ? resumableSpecOf(specs, base.toolName, def)
          : undefined;
      if (!base || !spec) return { continuation: c, kind: "continuation" };
      const tr = await spec.start(
        base.input,
        ctxOf(c.callId, opts.ctx, opts.abortSignal, opts.toolDirectory),
      );
      if ("done" in tr)
        return { ...(tr.isError && { isError: true }), kind: "done", output: tr.done };
      const continuation = packResumableContinuation(
        c.callId,
        c.onSteer ?? "cancel",
        base,
        tr,
        maxBytes,
      );
      return "detach" in tr
        ? { continuation, kind: "detach", receipt: tr.detach.receipt }
        : { continuation, kind: "continuation" };
    },
  };
}

export const defineResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
  extra?: Pick<DurableRegistration, "batch" | "build">,
): ToolDefinition<TInput, TOutput> =>
  brandResumableTool(config, extra?.build ?? withStackResumableContinuation, extra);

export function withStackResumableContinuation(
  continuations: readonly cd.ContinuationDriver[] | undefined,
  stack: HarnessStack,
  now?: () => number,
  options?: Omit<ResumableDriverOptions, "now">,
): readonly cd.ContinuationDriver[] {
  const existing = continuations ?? [];
  if (existing.some((d) => d.kind === KIND && (!options?.onWait || d.resumeBatch))) return existing;
  const specs: Record<string, ResumableToolSpec> = {};
  const definitions: Record<string, HarnessToolDefinition> = { ...options?.definitions };
  for (const { definition, name, registration: reg } of registrations(stack)) {
    if (reg.kind !== "durable" || reg.external || (reg.batch && !options?.onWait)) continue;
    if (reg.spec && !Object.hasOwn(specs, name)) specs[name] = reg.spec;
    if (!Object.hasOwn(definitions, name)) definitions[name] = definition;
  }
  if (!options?.onWait && !Object.keys(specs).length) return existing;
  const driver = createResumableToolDriver(specs, { ...options, definitions, ...(now && { now }) });
  return [...existing.filter((d) => d.kind !== KIND), driver];
}
