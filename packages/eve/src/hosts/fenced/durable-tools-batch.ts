import type { AlsContext } from "#context/container.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import { durableBatchHooks } from "#execution/code-mode/batch.js";
import * as cd from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  DURABLE_CALL_CANCELLED,
  readResumableContinuationState,
  registrationOf,
  registrations,
  settleResumableStart,
  withRegistration,
  type DurableBatchCallRecord,
  type DurableCancelProjection,
  type DurableRegistration,
  type ResumableContinuationRecord,
  type ResumableStepEnv,
  type ResumableToolConfig,
  type ResumableToolContext,
  type ResumableToolSpec,
  type ResumableWaitResult,
  type ToolWait,
} from "#execution/core/tool-registration.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { detachContinuation, endContinuation } from "#harness/session-machine/transitions.js";
import { detachedOwnerOfCall } from "#harness/session-machine/view.js";
import {
  asksAbout,
  authSnapshotOf,
  boundTasksOf,
  checkpointStart,
  flushAfterSettle,
  packAuthSnapshot,
  packResumableContinuation,
  readSettledTaskEntries,
  withDetachedAuthSnapshot,
  withdrawAsks,
} from "#hosts/fenced/durable-tools-tasks.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { JsonValue } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { ToolDefinition } from "#tools/definition.js";

const KIND = BUILTIN_DURABLE_CONTINUATION_KIND;
const AUTHORED_TOOL_KIND: unique symbol = /*#__PURE__*/ Symbol.for("eve.authored-source-kind");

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

export interface ResumableCallMeta {
  readonly messages?: readonly HistoryMessage[];
  readonly onProgress?: (partial: unknown) => Promise<void> | void;
  readonly responder?: SessionAuthContext;
  readonly toolName?: string;
}

export interface ResumableDriverHelperContext {
  readonly ctxOf: (
    callId: string,
    als?: AlsContext,
    sig?: AbortSignal,
    toolDirectory?: ToolDirectory,
    extra?: Partial<ResumableToolContext>,
    env?: { readonly runtime: StepRuntime; readonly store: SessionStore },
    meta?: ResumableCallMeta,
  ) => ResumableToolContext;
  readonly loadDef: (
    rt: StepRuntime,
    store: SessionStore,
    name?: string,
    input?: unknown,
    rec?: ResumableContinuationRecord,
  ) => Promise<{
    readonly catalog: StepCatalog | undefined;
    readonly def: HarnessToolDefinition | undefined;
  }>;
  readonly maxBytes: number;
  readonly now: () => number;
  readonly pendingCancelCalls?: (
    store: SessionStore,
    state: ResumableContinuationRecord,
  ) => readonly DurableBatchCallRecord[];
  readonly specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>>;
}

export function brandResumableTool<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
  extra?: Pick<DurableRegistration, "batch" | "tasks">,
): ToolDefinition<TInput, TOutput> {
  const {
    admission,
    builtinId,
    canBackground,
    delegation,
    detaches,
    execute,
    onCancel,
    onDetach,
    onDiscardPending,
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
          ...(onDiscardPending && { onDiscardPending }),
          resume,
          start,
        }
      : undefined;
  const reg: DurableRegistration = {
    ...(admission && { admission }),
    ...(extra?.batch && { batch: true }),
    ...(builtinId !== undefined && { builtinId }),
    ...(canBackground !== undefined && { canBackground }),
    ...(delegation && { delegation }),
    ...(detaches && { detaches }),
    ...(execute !== undefined && { execute }),
    kind: "durable",
    onSteer: onSteer ?? "cancel",
    ...(program && { program }),
    ...(spec && { spec }),
    ...(extra?.tasks && { tasks: true }),
  };
  const body = {
    ...(fields as Partial<ToolDefinition<TInput, TOutput>>),
    execute:
      execute ??
      (() => {
        throw new Error("Resumable tools require the eve runtime.");
      }),
    ...(visibility === "deferred" && { deferred: true }),
    [TOOL_BRAND]: true as const,
  };
  Object.defineProperty(body, AUTHORED_TOOL_KIND, { enumerable: false, value: "defineTool" });
  if (typeof fields.description === "string") {
    Object.defineProperty(body, Symbol.for("eve.definition-source-key"), {
      configurable: true,
      value: `tool:${fields.description}`,
    });
  }
  return Object.assign(body, withRegistration(reg)) as ToolDefinition<TInput, TOutput>;
}

export const resumableSpecOf = (
  specs: Readonly<Record<string, ResumableToolSpec<any, any, any>>>,
  name: string,
  def?: HarnessToolDefinition,
): ResumableToolSpec<any, any, any> | undefined => {
  const reg = def && registrationOf(def);
  if (def && (reg?.kind !== "durable" || reg.external)) return undefined;
  if (reg?.kind === "durable" && reg.spec) return reg.spec;
  return Object.hasOwn(specs, name) ? specs[name] : undefined;
};

export const isCancelProjection = (v: unknown): v is DurableCancelProjection =>
  isObject(v) && "output" in v && (v.isError === undefined || typeof v.isError === "boolean");

const DRIVER_OPTION_KEYS = new Set([
  "definitions",
  "extendContext",
  "maxJournalBytes",
  "now",
  "onWait",
  "pendingCancelCalls",
]);

export function isSpecMap(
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

export function staticDurableDefinition(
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

export async function cancelResumableContinuation(
  helper: ResumableDriverHelperContext,
  rt: StepRuntime,
  store: SessionStore,
  callId: string,
): Promise<void> {
  await cd.cancelOwnedBatchDescendants(rt, store, callId, DURABLE_CALL_CANCELLED);
  const cur = cd.findContinuation(store, callId, KIND);
  const rec = cur && readResumableContinuationState(cur);
  const work = store.view().turn.batches.find((b) => callId in b.work)?.work[callId];
  const name = rec?.toolName ?? work?.call.toolName;
  const { def } = await helper.loadDef(
    rt,
    store,
    name,
    rec?.input ?? work?.call.input ?? null,
    rec,
  );
  if (cur && !cur.detached && rec) {
    await durableBatchHooks.startParent(rt, store, callId, def, rec.input);
  }
  const reg = def && registrationOf(def);
  const spec = name ? resumableSpecOf(helper.specs, name, def) : undefined;
  const steer = cur?.onSteer === "cancel" || (reg?.kind === "durable" && reg.onSteer === "cancel");
  await withdrawAsks(
    store,
    asksAbout(store, callId),
    steer ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
  );
  const afterSettle: string[] = [];
  const pendingSettled =
    rec?.pending?.tasks === true ? readSettledTaskEntries(rec.pending.settled) : undefined;
  const extra = {
    pendingBatchCalls: rec && helper.pendingCancelCalls?.(store, rec),
    steeringSignal: rt.config.steeringSignal,
    tasks: boundTasksOf(rt, store, afterSettle, pendingSettled),
  };
  const detachedOwner = cur?.detached ? cur : detachedOwnerOfCall(store.view().turn).get(callId);
  const out =
    spec?.onCancel && rec
      ? await withDetachedAuthSnapshot(
          rt.ctx,
          detachedOwner !== undefined,
          detachedOwner?.task?.authSnapshot,
          (scopedCtx) =>
            Promise.resolve(
              spec.onCancel!(
                rec.state,
                helper.ctxOf(callId, scopedCtx, AbortSignal.timeout(5_000), undefined, extra, {
                  runtime: scopedCtx ? { ...rt, ctx: scopedCtx } : rt,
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
}

export async function detachResumableContinuation(
  helper: ResumableDriverHelperContext,
  rt: StepRuntime,
  store: SessionStore,
  callId: string,
): Promise<void> {
  const cur = cd.findContinuation(store, callId, KIND);
  const rec = cur && readResumableContinuationState(cur);
  if (!cur || cur.detached || !rec) return;
  const { catalog, def } = await helper.loadDef(rt, store, rec.toolName, rec.input, rec);
  const spec = resumableSpecOf(helper.specs, rec.toolName, def);
  if (!spec?.onDetach) {
    await cancelResumableContinuation(helper, rt, store, callId);
    return;
  }
  await checkpointStart(rt, store, callId, def, rec.input, rt.config.abortSignal);
  const openAsks = asksAbout(store, callId);
  if (openAsks.length > 0) await withdrawAsks(store, openAsks, "asker-ended");
  const tCtx = helper.ctxOf(callId, rt.ctx, rt.config.abortSignal, catalog?.directory, undefined, {
    runtime: rt,
    store,
  });
  const detached = await Promise.resolve(spec.onDetach(rec.state, tCtx));
  const hasOwnedBatch = store.view().turn.batches.some((b) => b.owner === callId);
  const preservedWaiting =
    detached.wait === undefined && hasOwnedBatch
      ? (cur.waiting ?? { hookTokens: [`batch:${callId}`] as const })
      : undefined;
  const preservedPending =
    detached.wait === undefined &&
    !hasOwnedBatch &&
    rec.pending !== undefined &&
    "callTools" in rec.pending
      ? rec.pending
      : undefined;
  const packed = packResumableContinuation(
    callId,
    "keep",
    rec,
    { detach: detached },
    helper.maxBytes,
    rt.ctx,
    {
      ...(preservedPending !== undefined && { preservedPending }),
      ...(preservedWaiting !== undefined && { preservedWaiting }),
      started: rec.started === true,
    },
  );
  const projectedReceipt = await cd.projectContinuationOutput(
    rt,
    store,
    callId,
    rec.toolName,
    def === undefined ? undefined : { ...def, toModelOutput: undefined },
    detached.receipt,
    false,
  );
  await store.apply(
    detachContinuation(
      store.view(),
      {
        continuation: packed,
        receipt: {
          part: {
            output: projectedReceipt,
            toolCallId: callId,
            toolName: rec.toolName,
            type: "tool-result",
          },
          result: {
            callId,
            kind: "tool-result",
            output: detached.receipt,
            toolName: rec.toolName,
          },
        },
      },
      rt.config.continuations,
    ),
  );
}

export function startResumableContinuation(
  helper: ResumableDriverHelperContext,
  input: Parameters<NonNullable<cd.ContinuationDriver["start"]>>[0],
): ToolContinuation | undefined {
  const { callId, ctx, definition, event, excludedTools, input: rawInput, toolName } = input;
  const reg = definition && registrationOf(definition);
  if (reg?.kind !== "durable" || reg.external) return undefined;
  const spec = reg.spec;
  if (
    Object.hasOwn(helper.specs, toolName)
      ? spec && spec.start !== helper.specs[toolName]!.start
      : !spec
  )
    return undefined;
  const effectiveSpec = Object.hasOwn(helper.specs, toolName) ? helper.specs[toolName] : spec;
  const canBackground =
    effectiveSpec?.onDetach !== undefined &&
    (effectiveSpec.canBackground === true ||
      (reg?.kind === "durable" && reg.canBackground === true));
  const authSnapshot = packAuthSnapshot(authSnapshotOf(ctx));
  const state = {
    ...(authSnapshot !== undefined && { authSnapshot }),
    ...(reg.builtinId !== undefined && { builtinId: reg.builtinId }),
    ...(reg.program !== undefined && {
      builtinMeta: {
        ...(reg.program.exclude !== undefined && { exclude: [...reg.program.exclude] }),
        maxSubagents: reg.program.maxSubagents,
      },
    }),
    ...(event && { event }),
    ...(excludedTools?.length && { excludedTools }),
    input: (rawInput ?? null) as JsonValue,
    ...(input.programCall === true && { programCall: true }),
    state: null,
    toolName,
    ...(event?.turnId && { turnId: event.turnId }),
  } as ResumableContinuationRecord;
  return {
    callId,
    ...(canBackground && { canBackground: true }),
    kind: KIND,
    onSteer: reg.onSteer ?? "cancel",
    startedAtMs: helper.now(),
    state,
    version: 1,
  };
}

export async function startInlineResumableContinuation(
  helper: ResumableDriverHelperContext,
  c: ToolContinuation,
  def: HarnessToolDefinition | undefined,
  opts: Parameters<NonNullable<cd.ContinuationDriver["startInline"]>>[2],
): Promise<Awaited<ReturnType<NonNullable<cd.ContinuationDriver["startInline"]>>>> {
  const base = readResumableContinuationState(c);
  const reg = def && registrationOf(def);
  const spec =
    base && !(reg?.kind === "durable" && (reg.batch || reg.delegation || reg.tasks))
      ? resumableSpecOf(helper.specs, base.toolName, def)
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
  const startCtx = helper.ctxOf(
    c.callId,
    opts.ctx,
    opts.abortSignal,
    opts.toolDirectory,
    canBackground && opts.yieldSignal !== undefined
      ? {
          ...(base.programCall === true && { programCall: true }),
          yieldSignal: opts.yieldSignal,
        }
      : base.programCall === true
        ? { programCall: true }
        : undefined,
    undefined,
    {
      ...(opts.messages !== undefined && { messages: opts.messages }),
      ...(opts.onProgress !== undefined && { onProgress: opts.onProgress }),
      ...(opts.responder !== undefined && { responder: opts.responder }),
      toolName: base.toolName,
    },
  );
  let tr: Awaited<ReturnType<typeof spec.start>>;
  try {
    tr = await spec.start(baseWithAuth.input, startCtx);
  } finally {
    settleResumableStart(startCtx);
  }
  if ("done" in tr) return { ...(tr.isError && { isError: true }), kind: "done", output: tr.done };
  if (opts.abortSignal?.aborted) {
    if (spec.onCancel) {
      const state = "detach" in tr ? tr.detach.state : tr.state;
      await Promise.resolve(
        spec.onCancel(
          state,
          helper.ctxOf(c.callId, opts.ctx, AbortSignal.timeout(5_000), opts.toolDirectory),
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
    helper.maxBytes,
    opts.ctx,
    {
      ...(canBackground && { canBackground: true }),
      startedAtMs: c.startedAtMs ?? helper.now(),
    },
  );
  return "detach" in tr
    ? { continuation, kind: "detach", receipt: tr.detach.receipt }
    : { continuation, kind: "continuation" };
}

export async function cancelInlineResumableContinuation(
  helper: ResumableDriverHelperContext,
  c: ToolContinuation,
  def: HarnessToolDefinition,
  opts: Parameters<NonNullable<cd.ContinuationDriver["cancelInline"]>>[2],
): Promise<void> {
  const rec = readResumableContinuationState(c);
  const spec = rec ? resumableSpecOf(helper.specs, rec.toolName, def) : undefined;
  if (!rec || !spec?.onCancel) return;
  await Promise.resolve(
    spec.onCancel(
      rec.state,
      helper.ctxOf(c.callId, opts.ctx, AbortSignal.timeout(5_000), opts.toolDirectory),
    ),
  ).catch(() => {});
}

/** Defines a durable resumable tool that can park across wakes, human questions, child sessions, or background tasks. */
export const defineResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
  extra?: Pick<DurableRegistration, "batch" | "tasks">,
): ToolDefinition<TInput, TOutput> => brandResumableTool(config, extra);

/** Defines a durable resumable tool that dispatches child tool call batches across checkpoints. */
export const defineBatchResumableTool = <
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  config: ResumableToolConfig<TInput, TState, TOutput>,
): ToolDefinition<TInput, TOutput> => defineResumableTool(config, { batch: true });
