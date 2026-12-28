import type { ModelMessage } from "ai";

import { getAdapterKind } from "#channel/deserialize-adapter.js";
import { buildCallbackContext, sandboxOf } from "#context/build-callback-context.js";
import {
  hasNativeAsyncContext,
  type AlsContext,
  type ContextContainer,
} from "#context/container.js";
import type { ContextKey, ContextReader } from "#context/key.js";
import * as K from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { sessionHarness } from "#definitions/agent.js";
import type { Continuation } from "#definitions/continuation.js";
import { sessionFrameOf } from "#definitions/frame.js";
import {
  chooseModel,
  DefinitionFailedError,
  deleteLiveSessionKeys,
  effectiveModelId,
  forgetHarnessLive,
  harnessStepDraft,
  invalidateHarnessCaches,
  liveSessionKeyOf,
  touchLiveSession,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
  type ModelChoice,
  type Section,
  type StepWhere,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { canonicalJson, digestOf, MEMOS_CAP, memoBytes } from "#definitions/memo-version.js";
import { openMemos } from "#definitions/memos.js";
import {
  activeDefinitionsBatch,
  DefinitionsStateKey as DefinitionsStateBaseKey,
  isOwned,
  mutateDefinitionsState,
  readDefinitionsStateBase,
  withDefinitionsStateBatch,
  writeDefinitionsStateBase,
  type DefinitionsStateBase,
  type DynamicRecord,
  type PendingIntent,
} from "#definitions/harness/state-store.js";
import {
  bindOpeningCancel,
  isCompiledHookLayer,
  runHookLayer,
  settleHookCommands,
} from "#compiler/stack/hooks.js";
import { staticUserInstructions } from "#execution/instructions/layer.js";
import type { DynamicContext } from "#dynamic/definition.js";
import type { SessionFrame } from "#dynamic/session-frame.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import { announcementDigest, type Announcement } from "#harness/announcements.js";
import { withUsageInEffect } from "#harness/usage-sink.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { ChannelKey } from "#execution/session/channel-key.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { toErrorMessage } from "#shared/errors.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isNonEmptyString } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { sha256Base64Url } from "#shared/sha256.js";

export type DefinitionsState = DefinitionsStateBase<Continuation>;
export const DefinitionsStateKey = DefinitionsStateBaseKey as ContextKey<DefinitionsState>;
export const readDefinitionsState = (ctx: Reader): DefinitionsState =>
  readDefinitionsStateBase(ctx) as DefinitionsState;
export const writeDefinitionsState = (ctx: AlsContext, state: DefinitionsState): void =>
  writeDefinitionsStateBase(ctx, state);

export {
  digestOf,
  MEMOS_CAP,
  memoBytes,
  withDefinitionsStateBatch,
  type DynamicRecord,
  type PendingIntent,
};

const log = /*#__PURE__*/ createLogger("definitions");
const neverAborted = new AbortController().signal;
const EMPTY_OBJECT_DIGEST = /*#__PURE__*/ digestOf({});

export type Kept = { readonly digest?: string; readonly live?: unknown; readonly value: JsonValue };
export interface InternalContext extends DynamicContext {
  readonly abortSignal: AbortSignal;
  readonly ctx: ContextContainer;
  readonly history: readonly ModelMessage[] | undefined;
}
export type RunEffectsInput = {
  readonly abortSignal?: AbortSignal;
  readonly cancelBeforeTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
  readonly cancelTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
  readonly conversation?: readonly ModelMessage[];
  readonly written: readonly WrittenEvent[];
};
export interface DynamicLayerSpec {
  readonly id: string;
  readonly install?: (ctx: ContextContainer) => Promise<void> | void;
  readonly label: string;
}

type Reader = Pick<ContextReader, "get">;
export const readDynamicMemos = (ctx: Reader, scope: string) =>
  readDefinitionsState(ctx).memos?.[scope];

const liveSessions = /*#__PURE__*/ eveGlobal(
  "eve.cached-slot.live-sessions",
  () => new Map<string, Map<string, { readonly digest: string; readonly live: unknown }>>(),
);
const stepPrepareCache = /*#__PURE__*/ eveGlobal(
  "eve.cached-slot.step-prepare-memo",
  () => new WeakMap<StepWhere, Map<string, Promise<PreparedDynamic<unknown>>>>(),
);
const stepEvalCache = /*#__PURE__*/ eveGlobal(
  "eve.cached-slot.step-slot-memo",
  () => new WeakMap<StepWhere, Map<string, Promise<Kept | undefined>>>(),
);
const stepFrameMemo = /*#__PURE__*/ eveGlobal(
  "eve.cached-slot.step-frame-memo",
  () => new WeakMap<StepWhere, SessionFrame>(),
);
const memoDigestCache = new WeakMap<object, string>();
const entryVersionCache = new WeakMap<
  object,
  { readonly canonical: string; readonly memos: string; readonly version: string }
>();
const slotConnectionNamesCache = new WeakMap<
  Readonly<Record<string, DynamicRecord>>,
  readonly string[]
>();

const liveOf = (ctx: Reader, id: string, rec: DynamicRecord) => {
  const sid = ctx.get(K.SessionIdKey);
  if (!isNonEmptyString(sid)) return undefined;
  const key = liveSessionKeyOf(ctx, sid);
  const entries = liveSessions.get(key);
  const e = entries?.get(id);
  if (entries === undefined || e === undefined || e.digest !== rec.digest) return undefined;
  touchLiveSession(liveSessions, key, entries);
  return e.live;
};
export function forgetSessionLive(sessionId: string): void {
  deleteLiveSessionKeys(liveSessions, sessionId);
  forgetHarnessLive(sessionId);
}
export const sessionIdOf = (ctx: Reader): string => {
  const sid = ctx.get(K.SessionIdKey);
  if (!isNonEmptyString(sid)) throw new Error("Session ID is unavailable in context.");
  return sid;
};
export const dynamicEntriesOf = (ctx: Reader, kind: string) => {
  const slots = readDefinitionsState(ctx).slots;
  if (slots === undefined) return [];
  const prefix = `${kind}:`;
  const out: { readonly id: string; readonly live: unknown; readonly slot: DynamicRecord }[] = [];
  for (const id in slots) {
    if (!id.startsWith(prefix)) continue;
    const slot = slots[id]!;
    out.push({ id, live: liveOf(ctx, id, slot), slot });
  }
  return out;
};
export const slotsOf = dynamicEntriesOf;

export const entryVersions = (ctx: Reader, id: string) => {
  const memosObj = readDefinitionsState(ctx).memos?.[id];
  let memos = EMPTY_OBJECT_DIGEST;
  if (memosObj !== undefined) {
    const cached = memoDigestCache.get(memosObj);
    if (cached !== undefined) {
      memos = cached;
    } else {
      memos = digestOf(memosObj);
      memoDigestCache.set(memosObj, memos);
    }
  }
  return (offered: JsonValue): string => {
    if (offered === null || typeof offered !== "object") {
      return digestOf({ memos, offered });
    }
    const cached = entryVersionCache.get(offered);
    if (cached !== undefined && cached.memos === memos) return cached.version;
    const canonical = cached !== undefined ? cached.canonical : canonicalJson(offered);
    const version = sha256Base64Url(
      `{"memos":${JSON.stringify(memos)},"offered":${canonical}}`,
    ).slice(0, 22);
    entryVersionCache.set(offered, { canonical, memos, version });
    return version;
  };
};

const connectionEntries = (slot: DynamicRecord) =>
  (Array.isArray(slot.value) ? slot.value : []) as readonly (JsonValue & {
    readonly name?: unknown;
  })[];

function collectConnectionNames(
  slots: Readonly<Record<string, DynamicRecord>> | undefined,
): readonly string[] {
  if (slots === undefined) return [];
  const names: string[] = [];
  for (const id in slots) {
    if (!id.startsWith("connection:")) continue;
    for (const target of connectionEntries(slots[id]!)) {
      if (typeof target?.name === "string") names.push(target.name);
    }
  }
  return names;
}

function dynamicConnectionNames(ctx: Reader): readonly string[] {
  const batch = activeDefinitionsBatch(ctx);
  if (batch !== undefined) {
    return collectConnectionNames(batch.slots ?? batch.base.slots);
  }
  const slots = readDefinitionsState(ctx).slots;
  if (slots === undefined) return [];
  const cached = slotConnectionNamesCache.get(slots);
  if (cached !== undefined) return cached;
  const names = collectConnectionNames(slots);
  slotConnectionNamesCache.set(slots, names);
  return names;
}

export function dynamicConnectionVersions(ctx: Reader): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { id, slot } of dynamicEntriesOf(ctx, "connection")) {
    const versionOf = entryVersions(ctx, id);
    for (const target of connectionEntries(slot)) {
      if (typeof target?.name === "string" && !out.has(target.name))
        out.set(target.name, versionOf(target));
    }
  }
  return out;
}

export function sessionConnectionNames(ctx: Reader): readonly string[] {
  const batch = activeDefinitionsBatch(ctx);
  if (batch?.connectionNames !== undefined) return batch.connectionNames;
  const reg = ctx.get(K.ConnectionRegistryKey) as
    | {
        readonly getConnectionNames: () => readonly string[];
        readonly getStaticConnectionNames?: () => readonly string[];
      }
    | undefined;
  const names = [
    ...new Set([
      ...(reg?.getStaticConnectionNames?.() ?? reg?.getConnectionNames() ?? []),
      ...dynamicConnectionNames(ctx),
    ]),
  ];
  if (batch !== undefined) batch.connectionNames = names;
  return names;
}

export const authoredEvaluate = (evaluate: unknown) => (ctx: InternalContext) => {
  if (typeof evaluate !== "function") throw new Error("Expected a dynamic evaluator function.");
  const publicCtx: Omit<DynamicContext, "model"> = {
    channel: ctx.channel,
    ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
    getSandbox: ctx.getSandbox,
    memo: ctx.memo,
    messages: ctx.messages,
    now: ctx.now,
    ...(ctx.parentSessionId !== undefined && { parentSessionId: ctx.parentSessionId }),
    session: ctx.session,
    turn: ctx.turn,
    view: ctx.view,
  };
  const modelDesc = Object.getOwnPropertyDescriptor(ctx, "model");
  if (modelDesc !== undefined) Object.defineProperty(publicCtx, "model", modelDesc);
  return (evaluate as (c: DynamicContext) => unknown)(publicCtx as DynamicContext);
};

export const requireHistory = (history: readonly ModelMessage[] | undefined, label: string) => {
  if (history === undefined)
    throw new Error(`Dynamic definition "${label}" requires conversation history.`);
  return history;
};

export const committed = <T extends WrittenEvent["event"]["type"]>(
  written: readonly WrittenEvent[],
  type: T,
) =>
  written.filter(
    (
      e,
    ): e is WrittenEvent & {
      readonly event: Extract<WrittenEvent["event"], { readonly type: T }>;
    } => e.event.type === type,
  );

type PreparedDynamic<TRaw> =
  | { readonly kind: "skip" }
  | { readonly kept: Kept; readonly kind: "reuse" }
  | {
      readonly ephemeral?: true;
      readonly kind: "evaluated";
      readonly memos: Readonly<Record<string, JsonValue>>;
      readonly mode: "evaluate" | "read";
      readonly modelId?: string;
      readonly prev?: DynamicRecord;
      readonly prevLive?: unknown;
      readonly raw: TRaw;
    }
  | {
      readonly error: unknown;
      readonly kind: "failed";
      readonly memos: Readonly<Record<string, JsonValue>>;
      readonly mode: "evaluate" | "read";
      readonly prev?: DynamicRecord;
    };

function sameMemoRecord(
  previous: Readonly<Record<string, JsonValue>> | undefined,
  next: Readonly<Record<string, JsonValue>>,
): boolean {
  if (previous === undefined) return false;
  const prevKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    if (!Object.hasOwn(previous, key)) return false;
    if (previous[key] !== next[key] && digestOf(previous[key]!) !== digestOf(next[key]!)) {
      return false;
    }
  }
  return true;
}

function stepFrameOf(run: InternalLayerRun, ctx: ContextContainer): SessionFrame {
  let frame = stepFrameMemo.get(run.where);
  if (frame === undefined) {
    frame = sessionFrameOf(ctx);
    stepFrameMemo.set(run.where, frame);
  }
  return { ...frame, now: new Date(frame.now.getTime()) };
}

function mergeMemos(
  ctx: ContextContainer,
  scope: string,
  used: Readonly<Record<string, JsonValue>>,
): void {
  if (Object.keys(used).length === 0) return;
  const cur = readDefinitionsState(ctx);
  const merged: Record<string, JsonValue> = { ...cur.memos?.[scope], ...used };
  if (memoBytes(merged) <= MEMOS_CAP)
    mutateDefinitionsState(ctx, { memos: { id: scope, value: merged } });
}

function failDynamic(
  spec: DynamicLayerSpec,
  mode: "evaluate" | "read",
  prev: DynamicRecord | undefined,
  error: unknown,
): Kept | undefined {
  if (mode === "evaluate") {
    log.error(`Dynamic definition "${spec.label}" failed; the turn fails.`, {
      error: toErrorMessage(error),
    });
    throw new DefinitionFailedError(spec.label, error);
  }
  log.warn(`Dynamic definition "${spec.label}" didn't evaluate for this step.`, {
    error: toErrorMessage(error),
  });
  return prev ? { digest: prev.digest, value: prev.value } : undefined;
}

const evalCacheKey = (run: InternalLayerRun, id: string) =>
  `${run.mode}:${run.model?.id ?? ""}:${id}`;

function prepareDynamic<TRaw>(
  run: InternalLayerRun,
  spec: DynamicLayerSpec,
  evaluate: (ctx: InternalContext) => TRaw | Promise<TRaw>,
  options?: { readonly choosesModel?: boolean },
): Promise<PreparedDynamic<TRaw>> {
  const cache =
    stepPrepareCache.get(run.where) ??
    (stepPrepareCache.set(run.where, new Map()), stepPrepareCache.get(run.where)!);
  const key = evalCacheKey(run, spec.id);
  const existing = cache.get(key);
  if (existing) return existing as Promise<PreparedDynamic<TRaw>>;
  const promise = (async (): Promise<PreparedDynamic<TRaw>> => {
    if (run.container.get(K.SessionIdKey) === undefined) return { kind: "skip" };
    const ctx = run.container as ContextContainer;
    const prev = readDefinitionsState(ctx).slots?.[spec.id];
    const prevLive = prev ? liveOf(ctx, spec.id, prev) : undefined;
    const modelMismatch =
      run.mode === "read" &&
      run.model !== undefined &&
      run.model.id !== effectiveModelId(ctx) &&
      prev?.modelId !== undefined &&
      prev.modelId !== run.model.id;
    const needsLive =
      prev?.live === true && prevLive === undefined && run.where.metadataOnly !== true;
    if (
      run.mode === "read" &&
      prev !== undefined &&
      (!needsLive || run.where.metadataOnly) &&
      !modelMismatch
    ) {
      return {
        kept:
          prevLive !== undefined
            ? { digest: prev.digest, live: prevLive, value: prev.value }
            : { digest: prev.digest, value: prev.value },
        kind: "reuse",
      };
    }
    if (run.mode === "read" && prev === undefined && !modelMismatch) return { kind: "skip" };
    const effectiveMode = modelMismatch ? "evaluate" : run.mode;
    const abortSignal = run.where.signal ?? neverAborted;
    const choosesModel = options?.choosesModel === true;
    const resolvedModel = choosesModel ? undefined : (run.model ?? (await run.getModel()));
    const activeModelId = resolvedModel?.id ?? effectiveModelId(ctx);
    const discarded = readDefinitionsState(ctx).discarded ?? [];
    const memos = openMemos({
      abortSignal,
      afterDeployment: discarded.includes(spec.id),
      kept: readDynamicMemos(ctx, spec.id),
      label: spec.label,
      scope: spec.id,
      sessionId: ctx.get(K.SessionIdKey) ?? "",
    });
    let readModelId: string | undefined;
    const evalCtx = Object.defineProperties(
      {
        ...stepFrameOf(run, ctx),
        abortSignal,
        ctx,
        getSandbox: choosesModel
          ? () => {
              throw new Error(
                `"${spec.label}" called ctx.getSandbox() while choosing the model. Choose the model from the session, and read the sandbox in the definitions that use it.`,
              );
            }
          : run.mode === "read" && !modelMismatch
            ? () => {
                throw new Error(
                  `"${spec.label}" called ctx.getSandbox() while eve rebuilt it in a fresh process, before the step opened its sandbox. eve evaluates it again, with the sandbox, before the next model call.`,
                );
              }
            : sandboxOf(ctx),
        history: run.where.history,
        memo: memos.memo,
        messages: async () => requireHistory(run.where.history, spec.label),
      },
      {
        model: {
          enumerable: true,
          get() {
            if (choosesModel)
              throw new Error(
                `"${spec.label}" read ctx.model while choosing the model. The model field's function runs before the model is chosen.`,
              );
            if (activeModelId === undefined)
              throw new Error(`"${spec.label}" read ctx.model before the session chose one.`);
            return { id: (readModelId = activeModelId) };
          },
        },
      },
    ) as InternalContext;
    try {
      const raw = await evaluate(evalCtx);
      return {
        ...(modelMismatch && { ephemeral: true as const }),
        kind: "evaluated",
        memos: memos.used(),
        mode: effectiveMode,
        ...(readModelId !== undefined && { modelId: readModelId }),
        prev,
        prevLive,
        raw,
      };
    } catch (error) {
      return { error, kind: "failed", memos: memos.used(), mode: run.mode, prev };
    } finally {
      memos.close();
    }
  })();
  cache.set(key, promise);
  return promise;
}

export function evaluateDynamic<TRaw>(
  run: InternalLayerRun,
  spec: DynamicLayerSpec,
  evaluate: (ctx: InternalContext) => TRaw | Promise<TRaw>,
  options?: {
    readonly choosesModel?: boolean;
    readonly finalize?: (raw: TRaw, ctx: ContextContainer) => Kept | null | Promise<Kept | null>;
  },
): Promise<Kept | undefined> {
  const cache =
    stepEvalCache.get(run.where) ??
    (stepEvalCache.set(run.where, new Map()), stepEvalCache.get(run.where)!);
  const key = evalCacheKey(run, spec.id);
  const existing = cache.get(key);
  if (existing) return existing;
  const promise = (async (): Promise<Kept | undefined> => {
    const prepared = await prepareDynamic(run, spec, evaluate, options);
    if (prepared.kind === "skip") return undefined;
    if (prepared.kind === "reuse") return prepared.kept;
    if (run.where.signal?.aborted) {
      throw run.where.signal.reason ?? new Error("Step aborted.");
    }
    const ctx = run.container as ContextContainer;
    if (prepared.kind === "failed") {
      mergeMemos(ctx, spec.id, prepared.memos);
      return failDynamic(spec, prepared.mode, prepared.prev, prepared.error);
    }
    let kept: Kept | null | undefined;
    try {
      kept = options?.finalize
        ? await options.finalize(prepared.raw, ctx)
        : (prepared.raw as Kept | null | undefined);
    } catch (error) {
      if (run.where.signal?.aborted) {
        throw run.where.signal.reason ?? error;
      }
      mergeMemos(ctx, spec.id, prepared.memos);
      return failDynamic(spec, prepared.mode, prepared.prev, error);
    }
    if (run.where.signal?.aborted) {
      throw run.where.signal.reason ?? new Error("Step aborted.");
    }
    const value =
      kept?.digest !== undefined ? (kept.value ?? null) : parseJsonValue(kept?.value ?? null);
    const digest = kept?.digest ?? digestOf(value);
    const hasLive = kept?.live !== undefined;
    if (prepared.ephemeral === true) {
      mergeMemos(ctx, spec.id, prepared.memos);
      return hasLive ? { digest, live: kept!.live, value } : { digest, value };
    }
    const prev = prepared.prev;
    const unchanged = prev?.digest === digest;
    const hadLive = hasLive && prev !== undefined && prepared.prevLive !== undefined;
    const cur = readDefinitionsState(ctx);
    const discarded = cur.discarded ?? [];
    const since = unchanged ? prev!.since : (cur.latest["*"] ?? (prev?.since ?? 0) + 1);
    const rec: DynamicRecord = {
      digest,
      ...(hasLive && { live: true as const }),
      ...(prepared.modelId !== undefined && { modelId: prepared.modelId }),
      since,
      value,
    };
    const usedMemos = prepared.memos;
    const hadDiscarded = discarded.includes(spec.id);
    const hasMemos = Object.keys(usedMemos).length > 0;
    const prevMemos = cur.memos?.[spec.id];
    const slotChanged = !unchanged || prev?.live !== rec.live || prev?.modelId !== rec.modelId;
    const memosChanged = hasMemos ? !sameMemoRecord(prevMemos, usedMemos) : prevMemos !== undefined;
    if (slotChanged || memosChanged || hadDiscarded) {
      mutateDefinitionsState(ctx, {
        ...(hadDiscarded && { clearDiscardedId: spec.id }),
        ...(memosChanged && { memos: { id: spec.id, value: hasMemos ? usedMemos : undefined } }),
        ...(slotChanged && { slot: { id: spec.id, record: rec } }),
      });
    }
    const sid = ctx.get(K.SessionIdKey);
    if (isNonEmptyString(sid)) {
      const liveKey = liveSessionKeyOf(ctx, sid);
      if (hasLive) {
        const map = liveSessions.get(liveKey) ?? new Map();
        touchLiveSession(liveSessions, liveKey, map);
        map.set(spec.id, { digest, live: kept!.live });
      } else {
        const map = liveSessions.get(liveKey);
        map?.delete(spec.id);
        if (map?.size === 0) liveSessions.delete(liveKey);
      }
    }
    if (spec.install && (!unchanged || (hasLive && !hadLive))) await spec.install(ctx);
    return hasLive ? { digest, live: kept!.live, value } : { digest, value };
  })();
  cache.set(key, promise);
  return promise;
}

export function dynamicLayer<TRaw = Kept | null>(
  spec: DynamicLayerSpec,
  evaluate: (ctx: InternalContext) => TRaw | Promise<TRaw>,
  contribute: {
    readonly announcements?: (
      l: Readonly<Record<string, Announcement>>,
      k: Kept | undefined,
      r: InternalLayerRun,
    ) => Readonly<Record<string, Announcement>>;
    readonly choosesModel?: boolean;
    readonly finalize?: (raw: TRaw, ctx: ContextContainer) => Kept | null | Promise<Kept | null>;
    readonly model?: (
      l: () => Promise<ModelChoice | undefined>,
      k: Kept | undefined,
      r: InternalLayerRun,
    ) => Promise<ModelChoice | undefined> | ModelChoice | undefined;
    readonly system?: (
      l: readonly Section[],
      k: Kept | undefined,
      r: InternalLayerRun,
    ) => readonly Section[];
    readonly tools?: (l: ToolTable, k: Kept | undefined, r: InternalLayerRun) => ToolTable;
  },
): HarnessLayer {
  const prepare = (run: InternalLayerRun) => prepareDynamic(run, spec, evaluate, contribute);
  const load = (run: InternalLayerRun) => evaluateDynamic(run, spec, evaluate, contribute);
  const resolveWith =
    <T>(apply: (lower: T, kept: Kept | undefined, run: InternalLayerRun) => T) =>
    async (run: InternalLayerRun, below: () => Promise<T>): Promise<T> => {
      if (!hasNativeAsyncContext) return apply(await below(), await load(run), run);
      const lowerPromise = below();
      const prepared = prepare(run);
      void prepared.catch(() => {});
      const lower = await lowerPromise;
      return apply(lower, await load(run), run);
    };
  return {
    id: spec.id,
    ...(spec.install && { install: spec.install }),
    label: spec.label,
    ...(contribute.announcements && {
      resolveAnnouncements: resolveWith(contribute.announcements),
    }),
    ...(contribute.model && {
      resolveModel: async (r, b) =>
        r.where.model?.purpose === "compaction" ? b() : contribute.model!(b, await load(r), r),
    }),
    ...(contribute.system && {
      resolveSystem: resolveWith(contribute.system),
    }),
    ...(contribute.tools && {
      resolveTools: resolveWith(contribute.tools),
    }),
  };
}

export async function runEffects(
  ctx: ContextContainer,
  input: RunEffectsInput,
  resolvedStack?: HarnessStack,
): Promise<void> {
  if (!input.written.length) return;
  const stack = resolvedStack ?? (await sessionHarness(ctx));
  const cur = readDefinitionsState(ctx);
  const latest = { ...cur.latest };
  let at = cur.at;
  for (const { event, position, progress } of input.written) {
    latest[event.type] = position.line;
    if (progress) continue;
    latest["*"] = position.line;
    at = event.meta?.at ?? at;
    if (event.type === "context.started" || event.type === "context.settled") {
      const kind = (event.data as { readonly kind?: string }).kind ?? "";
      if (
        event.type === "context.started" ||
        (event.data as { readonly outcome?: string }).outcome === "completed"
      ) {
        latest[`${event.type}:${kind}`] = position.line;
      }
    }
  }
  writeDefinitionsState(
    ctx,
    bindOpeningCancel({ ...cur, ...(at !== undefined && { at }), latest }, input.written),
  );
  let cancelBeforeTurn: (() => void) | undefined;
  const ordered = [...stack.layers].reverse();
  const hookLayers = ordered.filter(isCompiledHookLayer);
  if (hookLayers.length > 0) {
    const identity = ctx.get(K.AgentIdentityKey);
    const ch = ctx.get(K.ChannelDeliveryKey);
    const resolveKind = () => {
      const adapter = ctx.get(ChannelKey);
      return (
        ctx.get(K.ChannelInstrumentationKey)?.kind ??
        ch?.channelKind ??
        (adapter ? getAdapterKind(adapter) : undefined) ??
        "api"
      );
    };
    const boundAgent = ctx.get(SessionAgentKey);
    const rtInput = {
      agent: {
        id: identity?.id ?? boundAgent?.id ?? "",
        name: identity?.name ?? boundAgent?.name ?? "",
      },
      auth: ctx.get(K.AuthKey),
      base: buildCallbackContext(),
      ...(input.cancelBeforeTurn && {
        cancelBeforeTurn: (c: { readonly hook: string; readonly reason?: string }) =>
          (cancelBeforeTurn ??= () => input.cancelBeforeTurn!(c)),
      }),
      get channelKind() {
        return resolveKind();
      },
      get channelName() {
        return ch?.channelName ?? resolveKind();
      },
      ctx,
      onEmitData: (entries: readonly { readonly data: any; readonly scope?: any }[]) => {
        const pending = ctx.get(K.PendingDataPublicationsKey) ?? [];
        pending.push(...entries);
        ctx.setVirtualContext(K.PendingDataPublicationsKey, pending);
      },
      signal: input.abortSignal,
      written: input.written,
    };
    for (const layer of hookLayers) await withUsageInEffect(() => runHookLayer(layer, rtInput));
  }
  settleHookCommands(ctx, ordered, input);
  cancelBeforeTurn?.();
}

export async function restoreStack(
  ctx: ContextContainer,
  input: {
    readonly abortSignal?: AbortSignal;
    readonly conversation?: readonly ModelMessage[];
    readonly harness?: HarnessStack;
    readonly restoreLive?: boolean;
    readonly revision?: string;
  } = {},
): Promise<void> {
  const stack = input.harness ?? (await sessionHarness(ctx));
  const history = ctx.get(K.HistoryStateKey) ?? {};
  const unannounced = staticUserInstructions(ctx, stack).filter(
    ({ key }) => history.announcements?.[key] === undefined,
  );
  if (unannounced.length > 0) {
    const said = new Set(
      (input.conversation ?? []).flatMap((m) =>
        m.role !== "user"
          ? []
          : typeof m.content === "string"
            ? [m.content]
            : Array.isArray(m.content)
              ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
              : [],
      ),
    );
    const announcements = { ...history.announcements };
    const messages = { ...history.messages };
    let changed = false;
    for (const { content, key } of unannounced) {
      if (said.has(content)) {
        announcements[key] = digestOf(content);
        messages[key] = announcementDigest("context.instruction", content);
        changed = true;
      }
    }
    if (changed) ctx.set(K.HistoryStateKey, { ...history, announcements, messages });
  }
  let cur = readDefinitionsState(ctx);
  const invalidated = invalidateHarnessCaches(ctx, stack, input.revision ?? cur.revision);
  const movedRevision = input.revision !== undefined && input.revision !== cur.revision;
  if (movedRevision) {
    const { memos: prevMemos, ...rest } = cur;
    const moved = cur.revision !== undefined && prevMemos && Object.keys(prevMemos).length > 0;
    if (cur.revision !== undefined)
      log.info("The session moved to another deployment; its memos run again.");
    cur = {
      ...(moved ? rest : cur),
      ...(moved && { discarded: Object.keys(prevMemos) }),
      revision: input.revision,
    };
    writeDefinitionsState(ctx, cur);
  }
  const env = (
    globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }
  ).process?.env;
  const cold = env?.NODE_ENV !== "production" && env?.EVE_DEFINITIONS_COLD === "1";
  const sessionId = ctx.get(K.SessionIdKey);
  if ((invalidated || movedRevision || cold) && isNonEmptyString(sessionId))
    forgetSessionLive(sessionId);
  const activeIds = new Set(stack.layers.flatMap((l) => (l.id ? [l.id] : [])));
  if (cur.slots) {
    const slots = Object.fromEntries(Object.entries(cur.slots).filter(([id]) => activeIds.has(id)));
    if (Object.keys(slots).length !== Object.keys(cur.slots).length)
      writeDefinitionsState(ctx, { ...cur, slots });
  }
  if (input.restoreLive === false) return;
  const failController = new AbortController();
  const restoreSignal =
    input.abortSignal !== undefined
      ? AbortSignal.any([input.abortSignal, failController.signal])
      : failController.signal;
  const where: StepWhere = { history: input.conversation, signal: restoreSignal };
  await withDefinitionsStateBatch(ctx, async () => {
    await chooseModel(stack, ctx, { container: ctx, mode: "read", where });
    const draft = harnessStepDraft(stack, { container: ctx, mode: "read", where });
    if (hasNativeAsyncContext) {
      try {
        await Promise.all([draft.tools(), draft.system(), draft.announcements()]);
      } catch (error) {
        failController.abort(error);
        throw error;
      }
    } else {
      await draft.tools();
      await draft.system();
      await draft.announcements();
    }
  });
}

export async function installStack(ctx: ContextContainer, stack?: HarnessStack): Promise<void> {
  const installs = [
    ...new Set(
      [...(stack ?? (await sessionHarness(ctx))).layers]
        .reverse()
        .flatMap((l) => (l.install !== undefined ? [l.install] : [])),
    ),
  ];
  if (hasNativeAsyncContext && installs.length > 1) {
    const settled = await Promise.allSettled(installs.map(async (install) => await install(ctx)));
    for (const outcome of settled) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    return;
  }
  for (const install of installs) await install(ctx);
}

const mergeNamed =
  <T extends { readonly source?: string }>(kind: "Tool" | "Skill", logSourceless: boolean) =>
  (lower: ReadonlyMap<string, T>, added: ReadonlyMap<string, T>): Map<string, T> => {
    const out = isOwned(lower) ? (lower as Map<string, T>) : new Map(lower);
    for (const [name, item] of added) {
      const taken = out.get(name);
      if (!taken) out.set(name, item);
      else if (logSourceless || item.source !== undefined)
        log.error(
          `${kind} "${name}" from "${item.source ?? ""}" collides with the one from "${taken.source ?? ""}"; the first keeps it.`,
        );
    }
    return out;
  };

export const mergeToolEntries = mergeNamed<ToolEntry>("Tool", true);
export const mergeSkills = mergeNamed<CatalogSkill>("Skill", false);
export const mergeAnnouncements = (
  lower: Readonly<Record<string, Announcement>>,
  added: Readonly<Record<string, Announcement>>,
) => {
  const out = { ...lower };
  for (const [k, v] of Object.entries(added)) {
    if (k in out) log.error(`Two definitions make the announcement "${k}"; the first keeps it.`);
    else out[k] = v;
  }
  return out;
};
