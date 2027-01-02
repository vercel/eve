import {
  boundSandboxOf,
  boundSessionsOf,
  buildCallbackContext,
} from "#context/build-callback-context.js";
import type { AlsContext } from "#context/container.js";
import { hostOf } from "#context/core-host.js";
import {
  AnswerRespondersKey,
  CapabilitiesKey,
  PendingDataPublicationsKey,
  SessionKey,
  ToolChannelKey,
} from "#context/keys.js";
import {
  isUnattendedTurn,
  readSessionSchedule,
  turnCapabilities,
} from "#context/session-schedule.js";
import { hasSteerWorkStage, stepCatalog } from "#definitions/harness/stack.js";
import { durableBatchHooks } from "#execution/code-mode/batch.js";
import * as cd from "#execution/core/continuation-driver.js";
import { enforceDurableContinuationStepLimit } from "#execution/core/max-steps-harness.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  attachResumableStartHooks,
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableJournalLimitError,
  liveRegistrationFields,
  readResumableContinuationState,
  registrationOf,
  resolveBuiltinResumableFallback,
  settleResumableStart,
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
} from "#execution/core/tool-registration.js";
import { raceAbort } from "#execution/tool-port/call-executor.js";
import { settleCall } from "#harness/session-machine/calls.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import { detachedOwnerOfCall } from "#harness/session-machine/view.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { SessionLimitDeclinedError } from "#harness/turn-cancellation.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepResult } from "#harness/types.js";
import {
  cancelInlineResumableContinuation,
  cancelResumableContinuation,
  defineBatchResumableTool,
  defineResumableTool,
  detachResumableContinuation,
  isSpecMap,
  resumableSpecOf,
  startInlineResumableContinuation,
  startResumableContinuation,
  staticDurableDefinition,
  type ResumableCallMeta,
  type ResumableDriverHelperContext,
  type ResumableDriverOptions,
} from "#hosts/fenced/durable-tools-batch.js";
import {
  answerOf,
  asksAbout,
  assertJournalLimit,
  boundTasksOf,
  checkpointSession,
  checkpointStart,
  continuationWaitOf,
  dropPending,
  flushAfterSettle,
  inspectHooked,
  isSimpleWakeWait,
  openAsks,
  packResumableContinuation,
  readSettledTaskEntries,
  refuseAsks,
  settleAsks,
  standingAnswer,
  tablesOf,
  taintDetachedOwnerForQuestionResponder,
  waitingOnOfContinuationWait,
  withDetachedAuthSnapshot,
  withdrawAsks,
} from "#hosts/fenced/durable-tools-tasks.js";
import type { ContinuationWait } from "#kernel/continuation.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { ResponseRow } from "#protocol/session-projection/tables.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { EMPTY_TOOL_DIRECTORY, type ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DEFAULT_DURABLE_JOURNAL_MAX_BYTES,
  DURABLE_CALL_CANCELLED,
  DurableJournalLimitError,
  answerOf,
  asksAbout,
  defineBatchResumableTool,
  defineResumableTool,
  inspectHooked,
  openAsks,
  readResumableContinuationState,
  refuseAsks,
  settleAsks,
  standingAnswer,
  taintDetachedOwnerForQuestionResponder,
  withdrawAsks,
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
  type ResumableDriverOptions,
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

export const parkDetachedStep = cd.parkDetachedStep;

const KIND = BUILTIN_DURABLE_CONTINUATION_KIND;
const neverAborted = new AbortController().signal;

function canRequestInput(rt: StepRuntime): boolean {
  const schedule = readSessionSchedule(rt.ctx);
  if (isUnattendedTurn(schedule)) return false;
  const capabilities = rt.config.capabilities ?? rt.ctx.get(CapabilitiesKey);
  if (capabilities === undefined) return true;
  return turnCapabilities(capabilities, schedule).requestInput === true;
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
    meta?: ResumableCallMeta,
  ): ResumableToolContext => {
    const toolName = meta?.toolName;
    const callback = als?.get(SessionKey) !== undefined ? buildCallbackContext(als) : undefined;
    const scope = toolName ?? callId;
    const deny = (what: string) => () => {
      throw new Error(`Tool "${scope}" requested ${what} without a host.`);
    };
    const toolChannel = als?.get(ToolChannelKey);
    const toolAuth =
      als !== undefined && toolName !== undefined
        ? hostOf(als).auth?.authorization?.createToolAuth?.({
            ...(meta?.responder !== undefined && { responder: meta.responder }),
            scope: toolName,
          })
        : undefined;
    let emitDataSettled = false;
    const emitData =
      als === undefined
        ? deny("custom data emission")
        : (kind: string, value: JsonValue, emitOptions?: EmitDataOptions) => {
            if (emitDataSettled) {
              throw new Error(
                `Tool "${scope}" called ctx.emitData() after its execution settled. Await the work that calls it before returning.`,
              );
            }
            const turnId =
              emitOptions?.scope === "session" ? undefined : callback?.session.turn?.id;
            if (emitOptions?.scope === "turn" && turnId === undefined) {
              throw new Error(
                `Tool "${scope}" called ctx.emitData() with { scope: "turn" } while no turn is active. Omit scope or pass { scope: "session" }.`,
              );
            }
            const data = validateCustomDataPayload(kind, value, emitOptions);
            const pending = als.get(PendingDataPublicationsKey) ?? [];
            pending.push({ data, ...(turnId !== undefined && { scope: { turnId } }) });
            als.setVirtualContext(PendingDataPublicationsKey, pending);
          };
    const ctx = {
      ...(callback !== undefined && callback),
      ...(toolAuth?.approval !== undefined && { approval: toolAuth.approval }),
      abortSignal: sig,
      callId,
      channel: toolChannel?.channel ?? { kind: "unknown", metadata: {} },
      emitData,
      getSandbox: boundSandboxOf(als, sig),
      getToken: toolAuth?.getToken ?? (async () => deny("OAuth token")()),
      messages: meta?.messages ?? [],
      now,
      requireAuth: toolAuth?.requireAuth ?? deny("OAuth authorization"),
      sessions: boundSessionsOf(als, callId, env),
      signal: sig,
      to: toolChannel?.to ?? deny("channel messaging"),
      toolDirectory,
      ...(toolName !== undefined && { toolName }),
      ...extra,
    } as ResumableToolContext;
    attachResumableStartHooks(ctx, {
      createCancelContext: () =>
        ctxOf(callId, als, AbortSignal.timeout(5_000), toolDirectory, undefined, env, {
          ...(toolName !== undefined && { toolName }),
        }),
      ...(meta?.onProgress !== undefined && { onProgress: meta.onProgress }),
      onSettled: () => {
        emitDataSettled = true;
      },
      ...(toolAuth?.run !== undefined && { runAuth: toolAuth.run }),
    });
    return ctx;
  };

  const loadDef = async (
    rt: StepRuntime,
    store: SessionStore,
    name?: string,
    input?: unknown,
    rec?: ResumableContinuationRecord,
  ) => {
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
    const matchesDurable = (candidate: HarnessToolDefinition | undefined): boolean => {
      const reg = candidate && registrationOf(candidate);
      if (reg?.kind !== "durable") return false;
      return rec?.builtinId === undefined || reg.builtinId === rec.builtinId;
    };
    const fallbackDef = (): HarnessToolDefinition | undefined => {
      if (!name || rec?.builtinId === undefined || rec.started !== true) return undefined;
      const tool = resolveBuiltinResumableFallback(rec.builtinId, rec.builtinMeta);
      const reg = tool && registrationOf(tool);
      if (reg?.kind !== "durable") return undefined;
      return {
        description: "",
        inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        name,
        ...liveRegistrationFields(reg),
        ...(tool?.toModelOutput !== undefined && {
          toModelOutput: tool.toModelOutput as HarnessToolDefinition["toModelOutput"],
        }),
      };
    };
    const def = matchesDurable(catalogDef)
      ? catalogDef
      : matchesDurable(registeredDef)
        ? registeredDef
        : (fallbackDef() ?? catalogDef ?? registeredDef);
    return { catalog, def };
  };

  const helper: ResumableDriverHelperContext = {
    ctxOf,
    loadDef,
    maxBytes,
    now,
    pendingCancelCalls,
    specs,
  };

  const driver: cd.ContinuationDriver = {
    cancel: (rt, store, callId) => cancelResumableContinuation(helper, rt, store, callId),
    detach: (rt, store, callId) => detachResumableContinuation(helper, rt, store, callId),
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
      let detachedOwner = detached ? cur : detachedOwnerOfCall(store.view().turn).get(callId);
      const inDetachedTree = detached || detachedOwner !== undefined;
      return await withDetachedAuthSnapshot(
        rt.ctx,
        inDetachedTree,
        detachedOwner?.task?.authSnapshot,
        async (scopedCtx) => {
          const stepRt =
            scopedCtx !== undefined && scopedCtx !== rt.ctx ? { ...rt, ctx: scopedCtx } : rt;
          const { catalog: baseCat, def } = await loadDef(
            stepRt,
            store,
            rec.toolName,
            rec.input,
            rec,
          );
          const afterSettle: string[] = [];
          const settle = (v: JsonValue, err: boolean, u?: TokenUsage) =>
            cd.settleProjectedContinuationCall(stepRt, store, callId, rec.toolName, def, v, err, u);
          const finish = async (
            v: JsonValue,
            err: boolean,
            raw?: boolean,
            u?: TokenUsage,
          ): Promise<StepResult> => {
            await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
            if (detached)
              await cd.completeDetachedContinuation(
                stepRt,
                store,
                callId,
                rec.toolName,
                def,
                v,
                err,
              );
            else if (
              err &&
              isObject(v) &&
              v.code === UNKNOWN_TASK_CODE &&
              typeof v.message === "string"
            ) {
              const result = {
                callId,
                isError: true as const,
                kind: "tool-result" as const,
                output: v,
                toolName: rec.toolName,
              };
              await store.apply(
                settleCall(result, {
                  cause: { policy: "task-unavailable" },
                  rejected: store.view().projection.view.calls[callId]?.status !== "running",
                }),
              );
              await cd.settleContinuationCall(
                stepRt,
                store,
                callId,
                rec.toolName,
                { type: "error-json", value: v },
                u,
                result,
              );
            } else if (raw)
              await cd.settleContinuationCall(
                stepRt,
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
          const { waiting: _w, ...initialUnparked } = cur;
          let unparked = initialUnparked;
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
            const nextWaitingOn = waitingOnOfContinuationWait(waiting);
            const nextTask =
              unparked.task !== undefined
                ? (() => {
                    const { waitingOn: _prevWaitingOn, ...restTask } = unparked.task;
                    return {
                      ...restTask,
                      ...(nextWaitingOn !== undefined && { waitingOn: nextWaitingOn }),
                    };
                  })()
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
            if (waiting === undefined) await checkpointSession(stepRt, store);
          };
          const yieldSignal =
            !inDetachedTree &&
            spec.onDetach !== undefined &&
            (cur.canBackground === true || spec.canBackground === true) &&
            hasSteerWorkStage(stepRt.config.harness) &&
            stepRt.config.steeringSignal
              ? stepRt.config.steeringSignal
              : undefined;
          const env: ResumableStepEnv = {
            callId,
            catalog,
            definition: def,
            ...(inDetachedTree && { detached: true }),
            onSteer: inDetachedTree ? "keep" : (cur.onSteer ?? "cancel"),
            persist,
            runtime: stepRt,
            get state() {
              return rec;
            },
            store,
            ...(detachedOwner !== undefined && {
              taskId: detachedOwner.task?.taskId ?? detachedOwner.callId,
            }),
            ...(yieldSignal !== undefined && { yieldSignal }),
          };
          const tCtx = ctxOf(
            callId,
            stepRt.ctx,
            stepRt.config.abortSignal,
            catalog?.directory,
            {
              ...extendContext?.(env),
              ...(!inDetachedTree &&
                cur.onSteer !== "keep" &&
                stepRt.config.steeringSignal && { steeringSignal: stepRt.config.steeringSignal }),
              ...(yieldSignal !== undefined && { yieldSignal }),
              ...(rec.programCall === true && { programCall: true }),
              tasks: boundTasksOf(stepRt, store, afterSettle),
            },
            { runtime: stepRt, store },
            { toolName: rec.toolName },
          );
          const park = (wakeAt?: number): StepResult =>
            inDetachedTree
              ? cd.parkDetachedStep(stepRt, store, wakeAt)
              : parkSession(stepRt, store, wakeAt);
          const abortSig = stepRt.config.abortSignal;
          const runTr = (
            p: Promise<ToolTransition<JsonValue, JsonValue>> | ToolTransition<JsonValue, JsonValue>,
          ) => raceAbort(Promise.resolve(p), abortSig);
          const taintDetachedOwnerForAnswer = async (
            askId: string,
            ans: ResponseRow,
          ): Promise<void> => {
            const interaction = tablesOf(store).interactions[askId];
            if (interaction?.request.kind !== "question") return;
            const responder = rt.ctx?.get(AnswerRespondersKey)?.[ans.responseId];
            const nextOwner = await taintDetachedOwnerForQuestionResponder({
              callId,
              responder,
              runtime: stepRt,
              store,
            });
            if (nextOwner !== undefined) {
              if (nextOwner.detached) {
                detachedOwner = nextOwner;
                if (nextOwner.callId === callId && nextOwner.task !== undefined) {
                  unparked = { ...unparked, task: nextOwner.task };
                }
              } else if (
                nextOwner.callId === callId &&
                isObject(nextOwner.state) &&
                isObject(nextOwner.state.authSnapshot)
              ) {
                rec = { ...rec, authSnapshot: nextOwner.state.authSnapshot as JsonObject };
              }
            }
          };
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
            await taintDetachedOwnerForAnswer(askId, ans);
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
              (spec.detaches === true ||
                (defReg?.kind === "durable" && defReg.detaches === true)) &&
              rec.started === true &&
              rec.pending === undefined &&
              rec.pendingBatch === undefined &&
              rec.pendingBatchOutcomes === undefined &&
              cur.waiting?.wakeAt !== undefined;
            if (!inDetachedTree && !isDetachingTimerPoll) {
              const reentries = (rec.reentries ?? 0) + 1;
              const limitError = enforceDurableContinuationStepLimit(stepRt.ctx, reentries);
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
                cur.waiting?.wakeAt !== undefined
                  ? { kind: "wake", now: now() }
                  : { kind: "resume" };
              if (!rec.started)
                await checkpointStart(stepRt, store, callId, def, rec.input, abortSig);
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
                const packed = packResumableContinuation(
                  callId,
                  "keep",
                  rec,
                  tr,
                  maxBytes,
                  stepRt.ctx,
                );
                await store.apply(saveContinuations(store.view(), [packed]));
                if (!detached) {
                  await cd.settleProjectedContinuationCall(
                    stepRt,
                    store,
                    callId,
                    rec.toolName,
                    def === undefined ? undefined : { ...def, toModelOutput: undefined },
                    tr.detach.receipt,
                    false,
                    undefined,
                    { keepContinuation: true },
                  );
                }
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
                if (!canRequestInput(stepRt)) {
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
                const sessions = stepRt.hostPorts?.host?.sessions;
                const isChild = "child" in wait && sessions !== undefined;
                if (!isChild && !onWait)
                  throw new Error(`Tool "${rec.toolName}" requires a host wait handler.`);
                rec = { ...rec, pending: wait as JsonObject };
                if (isChild && !init.started) return (await persist(), cont());
                const res = isChild
                  ? await sessions.waitChild(env, wait)
                  : await onWait!(env, wait);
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
            if (stepRt.config.abortSignal?.aborted || error instanceof SessionLimitDeclinedError)
              throw error;
            doneResult = { err: true, raw: true, v: toErrorMessage(error) };
          } finally {
            settleResumableStart(tCtx);
          }
          return await finish(doneResult.v, doneResult.err, doneResult.raw, doneResult.u);
        },
      );
    },
    start: (input) => startResumableContinuation(helper, input),
    startInline: (c, def, opts) => startInlineResumableContinuation(helper, c, def, opts),
    cancelInline: (c, def, opts) => cancelInlineResumableContinuation(helper, c, def, opts),
  };
  return driver;
}
