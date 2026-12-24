import type { ModelMessage } from "ai";

import { sandboxOf } from "#context/build-callback-context.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import * as K from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import {
  DefinitionsStateKey,
  readDefinitionsState,
  readDynamicMemos,
  writeDefinitionsState,
  type DefinitionsState,
  type DynamicRecord,
  type PendingIntent,
} from "#definitions/definitions-state.js";
import { sessionFrameOf } from "#definitions/frame.js";
import {
  DefinitionFailedError,
  deleteLiveSessionKeys,
  effectiveModelId,
  forgetHarnessLive,
  liveSessionKeyOf,
  touchLiveSession,
  type HarnessLayer,
  type InternalLayerRun,
  type ModelChoice,
  type Section,
  type StepWhere,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { digestOf, MEMOS_CAP, memoBytes } from "#definitions/memo-version.js";
import { openMemos } from "#definitions/memos.js";
import type { DynamicContext } from "#dynamic/definition.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import type { Announcement } from "#harness/announcements.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { toErrorMessage } from "#shared/errors.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isNonEmptyString } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";

export {
  DefinitionsStateKey,
  digestOf,
  MEMOS_CAP,
  memoBytes,
  readDefinitionsState,
  readDynamicMemos,
  writeDefinitionsState,
  type DefinitionsState,
  type DynamicRecord,
  type PendingIntent,
};

const log = /*#__PURE__*/ createLogger("definitions");
const neverAborted = new AbortController().signal;

export type Kept = { readonly digest?: string; readonly live?: unknown; readonly value: JsonValue };
export interface InternalContext extends DynamicContext {
  readonly abortSignal: AbortSignal;
  readonly ctx: ContextContainer;
  readonly history: readonly ModelMessage[] | undefined;
}
export interface DynamicLayerSpec {
  readonly id: string;
  readonly install?: (ctx: ContextContainer) => Promise<void> | void;
  readonly label: string;
}

type Reader = Pick<ContextReader, "get">;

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
export const dynamicEntriesOf = (ctx: Reader, kind: string) =>
  Object.entries(readDefinitionsState(ctx).slots ?? {})
    .filter(([id]) => id.startsWith(`${kind}:`))
    .map(([id, slot]) => ({ id, live: liveOf(ctx, id, slot), slot }));
export const slotsOf = dynamicEntriesOf;

export const entryVersions = (ctx: Reader, id: string) => {
  const memos = digestOf(readDefinitionsState(ctx).memos?.[id] ?? {});
  return (offered: JsonValue): string => digestOf({ memos, offered });
};

const connectionEntries = (slot: DynamicRecord) =>
  (Array.isArray(slot.value) ? slot.value : []) as readonly (JsonValue & {
    readonly name?: unknown;
  })[];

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
  const reg = ctx.get(K.ConnectionRegistryKey) as
    | {
        readonly getConnectionNames: () => readonly string[];
        readonly getStaticConnectionNames?: () => readonly string[];
      }
    | undefined;
  return [
    ...new Set([
      ...(reg?.getStaticConnectionNames?.() ?? reg?.getConnectionNames() ?? []),
      ...dynamicConnectionVersions(ctx).keys(),
    ]),
  ];
}

export const authoredEvaluate = (evaluate: unknown) => (ctx: InternalContext) => {
  if (typeof evaluate !== "function") throw new Error("Expected a dynamic evaluator function.");
  const d: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(ctx);
  delete d.abortSignal;
  delete d.ctx;
  delete d.history;
  return (evaluate as (c: DynamicContext) => unknown)(
    Object.defineProperties({}, d) as DynamicContext,
  );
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

function mergeMemos(
  ctx: ContextContainer,
  scope: string,
  used: Readonly<Record<string, JsonValue>>,
): void {
  if (Object.keys(used).length === 0) return;
  const cur = readDefinitionsState(ctx);
  const merged: Record<string, JsonValue> = { ...cur.memos?.[scope], ...used };
  if (memoBytes(merged) <= MEMOS_CAP)
    writeDefinitionsState(ctx, { ...cur, memos: { ...cur.memos, [scope]: merged } });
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
    const activeModelId = run.model?.id ?? effectiveModelId(ctx);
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
        ...sessionFrameOf(ctx),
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
      mergeMemos(ctx, spec.id, prepared.memos);
      return failDynamic(spec, prepared.mode, prepared.prev, error);
    }
    const value = parseJsonValue(kept?.value ?? null);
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
    const memosChanged = hasMemos
      ? prevMemos === undefined || digestOf(usedMemos) !== digestOf(prevMemos)
      : prevMemos !== undefined;
    if (
      !unchanged ||
      memosChanged ||
      hadDiscarded ||
      prev?.live !== rec.live ||
      prev?.modelId !== rec.modelId
    ) {
      const restDiscarded = hadDiscarded ? discarded.filter((id) => id !== spec.id) : cur.discarded;
      const { discarded: _d, memos: _m, ...base } = cur;
      let nextMemos = cur.memos;
      if (memosChanged) {
        const copy = { ...cur.memos };
        if (hasMemos) copy[spec.id] = usedMemos;
        else delete copy[spec.id];
        nextMemos = Object.keys(copy).length > 0 ? copy : undefined;
      }
      writeDefinitionsState(ctx, {
        ...base,
        slots: { ...cur.slots, [spec.id]: rec },
        ...(nextMemos !== undefined && { memos: nextMemos }),
        ...(restDiscarded && restDiscarded.length > 0 && { discarded: restDiscarded }),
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
  return {
    id: spec.id,
    ...(spec.install && { install: spec.install }),
    label: spec.label,
    ...(contribute.announcements && {
      prepareAnnouncements: prepare,
      resolveAnnouncements: async (r, b) => contribute.announcements!(await b(), await load(r), r),
    }),
    ...(contribute.model && {
      resolveModel: async (r, b) =>
        r.where.model?.purpose === "compaction" ? b() : contribute.model!(b, await load(r), r),
    }),
    ...(contribute.system && {
      prepareSystem: prepare,
      resolveSystem: async (r, b) => contribute.system!(await b(), await load(r), r),
    }),
    ...(contribute.tools && {
      prepareTools: prepare,
      resolveTools: async (r, b) => contribute.tools!(await b(), await load(r), r),
    }),
  };
}

const mergeNamed =
  <T extends { readonly source?: string }>(kind: "Tool" | "Skill", logSourceless: boolean) =>
  (lower: ReadonlyMap<string, T>, added: ReadonlyMap<string, T>): Map<string, T> => {
    const out = new Map(lower);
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
