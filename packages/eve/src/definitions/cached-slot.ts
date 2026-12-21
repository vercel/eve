import type { ModelMessage } from "ai";

import { getAdapterKind } from "#channel/adapter.js";
import { buildCallbackContext, sandboxOf } from "#context/build-callback-context.js";
import type { AlsContext, ContextContainer } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import * as K from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { sessionAgent, sessionHarness } from "#definitions/agent.js";
import {
  REACTIONS_STATE_KEY,
  type Continuation,
  type SessionEndRequest,
} from "#definitions/continuation.js";
import { sessionFrameOf } from "#definitions/frame.js";
import {
  chooseModel,
  DefinitionFailedError,
  effectiveModelId,
  harnessStepDraft,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
  type ModelChoice,
  type Section,
  type StepWhere,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { digestOf, MEMOS_CAP, memoBytes } from "#definitions/memo-version.js";
import { openMemos } from "#definitions/memos.js";
import {
  bindOpeningCancel,
  isCompiledHookLayer,
  runHookLayer,
  settleHookCommands,
} from "#compiler/stack/hooks.js";
import { staticUserInstructions } from "#compiler/stack/instructions.js";
import type { DynamicContext } from "#dynamic/definition.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import { announcementDigest, type Announcement } from "#harness/announcements.js";
import { withUsageInEffect } from "#harness/usage-sink.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import { toErrorMessage } from "#shared/errors.js";
import { isNonEmptyString } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";

export { digestOf, MEMOS_CAP, memoBytes };

const log = /*#__PURE__*/ createLogger("definitions");
const neverAborted = new AbortController().signal;

export type DynamicRecord = {
  readonly digest: string;
  readonly live?: true;
  readonly modelId?: string;
  readonly since: number;
  readonly value: JsonValue;
};
export type PendingIntent = {
  readonly occurrence: string;
  readonly reactionId: string;
  readonly reason?: string;
  readonly turnId?: string;
  readonly type: "cancel" | "fail";
};
export type DefinitionsState = {
  readonly at?: string;
  readonly cancelledBy?: string;
  readonly cancelledOpening?: { readonly by: string; readonly deliveryIds: readonly string[] };
  readonly cancelledTurnId?: string;
  readonly continuation?: Continuation;
  readonly discarded?: readonly string[];
  readonly intents?: readonly PendingIntent[];
  readonly latest: Readonly<Record<string, number>>;
  readonly memos?: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  readonly revision?: string;
  readonly sessionEnd?: SessionEndRequest;
  readonly slots?: Readonly<Record<string, DynamicRecord>>;
};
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
const EMPTY_STATE: DefinitionsState = { latest: {} };
export const DefinitionsStateKey = /*#__PURE__*/ new ContextKey<DefinitionsState>(
  REACTIONS_STATE_KEY,
);
export const readDefinitionsState = (ctx: Reader): DefinitionsState =>
  ctx.get(DefinitionsStateKey) ?? EMPTY_STATE;
export const writeDefinitionsState = (ctx: AlsContext, state: DefinitionsState): void =>
  void ctx.set(DefinitionsStateKey, state);
export const readDynamicMemos = (ctx: Reader, scope: string) =>
  readDefinitionsState(ctx).memos?.[scope];

const containerLive = new WeakMap<
  object,
  Map<string, { readonly digest: string; readonly live: unknown }>
>();
const stepEvalCache = new WeakMap<StepWhere, Map<string, Promise<Kept | undefined>>>();

const liveOf = (ctx: Reader, id: string, rec: DynamicRecord) => {
  const e = containerLive.get(ctx)?.get(id);
  return e?.digest === rec.digest ? e.live : undefined;
};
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
  const since = readDefinitionsState(ctx).slots?.[id]?.since ?? 0;
  const memos = readDynamicMemos(ctx, id);
  return (value: JsonValue): string =>
    memos && Object.keys(memos).length > 0
      ? `${since}:${digestOf([value, memos])}`
      : `${since}:${digestOf(value)}`;
};

export function dynamicConnectionVersions(ctx: Reader): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { id, slot } of dynamicEntriesOf(ctx, "connection")) {
    const memos = readDynamicMemos(ctx, id);
    const v = memos
      ? `${slot.since}:${slot.digest}:${digestOf(memos)}`
      : `${slot.since}:${slot.digest}`;
    for (const e of Array.isArray(slot.value) ? slot.value : [slot.value]) {
      const name = typeof e === "object" && e !== null ? Reflect.get(e, "name") : undefined;
      if (typeof name === "string") out.set(name, v);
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

export async function evaluateDynamic<TRaw>(
  run: InternalLayerRun,
  spec: DynamicLayerSpec,
  evaluate: (ctx: InternalContext) => TRaw | Promise<TRaw>,
  options?: {
    readonly choosesModel?: boolean;
    readonly finalize?: (raw: TRaw, ctx: ContextContainer) => Kept | null | Promise<Kept | null>;
  },
): Promise<Kept | undefined> {
  const ctx = run.container as ContextContainer;
  const prev = readDefinitionsState(ctx).slots?.[spec.id];
  const live = prev ? liveOf(ctx, spec.id, prev) : undefined;
  const modelMismatch =
    run.mode === "read" &&
    run.model !== undefined &&
    run.model.id !== effectiveModelId(ctx) &&
    prev?.modelId !== undefined &&
    prev.modelId !== run.model.id;
  const needsLive = prev?.live === true && live === undefined && run.where.metadataOnly !== true;
  if (
    run.mode === "read" &&
    prev !== undefined &&
    (!needsLive || run.where.metadataOnly) &&
    !modelMismatch
  )
    return live !== undefined
      ? { digest: prev.digest, live, value: prev.value }
      : { digest: prev.digest, value: prev.value };
  if (run.mode === "read" && prev === undefined && !modelMismatch) return undefined;
  const cache =
    stepEvalCache.get(run.where) ??
    (stepEvalCache.set(run.where, new Map()), stepEvalCache.get(run.where)!);
  const existing = cache.get(spec.id);
  if (existing) return existing;
  const promise = (async (): Promise<Kept | undefined> => {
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
      const kept = options?.finalize
        ? await options.finalize(raw, ctx)
        : (raw as Kept | null | undefined);
      const value = parseJsonValue(kept?.value ?? null);
      const digest = kept?.digest ?? digestOf(value);
      const unchanged = prev?.digest === digest;
      const hasLive = kept?.live !== undefined;
      const hadLive = hasLive && prev !== undefined && live !== undefined;
      const cur = readDefinitionsState(ctx);
      const since = unchanged ? prev!.since : (cur.latest["*"] ?? (prev?.since ?? 0) + 1);
      if (!modelMismatch) {
        const rec: DynamicRecord = {
          digest,
          ...(hasLive && { live: true as const }),
          ...(readModelId && { modelId: readModelId }),
          since,
          value,
        };
        const usedMemos = memos.used();
        const hadDiscarded = discarded.includes(spec.id);
        const hasMemos = Object.keys(usedMemos).length > 0;
        const memosChanged =
          hasMemos && digestOf(usedMemos) !== digestOf(cur.memos?.[spec.id] ?? {});
        if (
          !unchanged ||
          memosChanged ||
          hadDiscarded ||
          prev?.live !== rec.live ||
          prev?.modelId !== rec.modelId
        ) {
          const restDiscarded = hadDiscarded
            ? discarded.filter((id) => id !== spec.id)
            : cur.discarded;
          const { discarded: _d, ...base } = cur;
          writeDefinitionsState(ctx, {
            ...base,
            slots: { ...cur.slots, [spec.id]: rec },
            ...(hasMemos && { memos: { ...cur.memos, [spec.id]: usedMemos } }),
            ...(restDiscarded && restDiscarded.length > 0 && { discarded: restDiscarded }),
          });
        }
        if (hasLive) {
          const map =
            containerLive.get(ctx) ?? (containerLive.set(ctx, new Map()), containerLive.get(ctx)!);
          map.set(spec.id, { digest, live: kept!.live });
        } else containerLive.get(ctx)?.delete(spec.id);
        if (spec.install && (!unchanged || (hasLive && !hadLive))) await spec.install(ctx);
      }
      return hasLive ? { digest, live: kept!.live, value } : { digest, value };
    } catch (error) {
      const used = memos.used();
      if (Object.keys(used).length > 0) {
        const cur = readDefinitionsState(ctx);
        const merged: Record<string, JsonValue> = { ...cur.memos?.[spec.id], ...used };
        if (memoBytes(merged) <= MEMOS_CAP)
          writeDefinitionsState(ctx, { ...cur, memos: { ...cur.memos, [spec.id]: merged } });
      }
      if (run.mode === "evaluate") {
        log.error(`Dynamic definition "${spec.label}" failed; the turn fails.`, {
          error: toErrorMessage(error),
        });
        throw new DefinitionFailedError(spec.label, error);
      }
      log.warn(`Dynamic definition "${spec.label}" didn't evaluate for this step.`, {
        error: toErrorMessage(error),
      });
      return prev ? { digest: prev.digest, value: prev.value } : undefined;
    } finally {
      memos.close();
    }
  })();
  cache.set(spec.id, promise);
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
  const load = (run: InternalLayerRun) => evaluateDynamic(run, spec, evaluate, contribute);
  return {
    id: spec.id,
    ...(spec.install && { install: spec.install }),
    label: spec.label,
    ...(contribute.announcements && {
      resolveAnnouncements: async (r, b) => contribute.announcements!(await b(), await load(r), r),
    }),
    ...(contribute.model && {
      resolveModel: async (r, b) =>
        r.where.model?.purpose === "compaction" ? b() : contribute.model!(b, await load(r), r),
    }),
    ...(contribute.system && {
      resolveSystem: async (r, b) => contribute.system!(await b(), await load(r), r),
    }),
    ...(contribute.tools && {
      resolveTools: async (r, b) => contribute.tools!(await b(), await load(r), r),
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
    const rtInput = {
      agent: {
        id: identity?.id ?? sessionAgent(ctx)?.id ?? "",
        name: identity?.name ?? sessionAgent(ctx)?.name ?? "",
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
  if (input.revision !== undefined && input.revision !== cur.revision) {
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
  const activeIds = new Set(stack.layers.flatMap((l) => (l.id ? [l.id] : [])));
  if (cur.slots) {
    const slots = Object.fromEntries(Object.entries(cur.slots).filter(([id]) => activeIds.has(id)));
    if (Object.keys(slots).length !== Object.keys(cur.slots).length)
      writeDefinitionsState(ctx, { ...cur, slots });
  }
  if (input.restoreLive === false) return;
  const where: StepWhere = { history: input.conversation, signal: input.abortSignal };
  await chooseModel(stack, ctx, { container: ctx, mode: "read", where });
  const draft = harnessStepDraft(stack, { container: ctx, mode: "read", where });
  await draft.tools();
  await draft.system();
  await draft.announcements();
}

export async function installStack(ctx: ContextContainer, stack?: HarnessStack): Promise<void> {
  for (const install of new Set(
    [...(stack ?? (await sessionHarness(ctx))).layers].reverse().map((l) => l.install),
  ))
    await install?.(ctx);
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
