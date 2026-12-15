import type { ModelMessage } from "ai";

import { sandboxOf } from "#context/build-callback-context.js";
import type { AlsContext, ContextContainer } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { HistoryStateKey, SessionIdKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { readTurnAuthority, sessionAuthSummary } from "#context/turn-authority.js";
import type { DynamicContext, DynamicLifetime, SessionFrame } from "#dynamic/definition.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { type Announcement, announcementDigest } from "#harness/announcements.js";
import { currentView } from "#harness/session-machine/current.js";
import { withUsageInEffect } from "#harness/usage-sink.js";
import { createLogger } from "#context/logging.js";
import { toErrorMessage } from "#shared/errors.js";
import { isNonEmptyString } from "#shared/guards.js";
import { eveGlobal } from "#shared/eve-global.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { REACTIONS_STATE_KEY, type Continuation, type SessionEndRequest } from "./continuation.js";
import { sessionFrameOf } from "./frame.js";
import { sessionHarness } from "#definitions/agent.js";
import {
  chooseModel,
  DefinitionFailedError,
  deleteLiveSessionKeys,
  effectiveModelId,
  forgetHarnessLive,
  harnessStepDraft,
  invalidateHarnessCaches,
  liveSessionKeyOf,
  recordBlockingFailure,
  touchLiveSession,
  type CommitInput,
  type Effect,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
  type ModelChoice,
  type Section,
  type StepWhere,
  type ToolEntry,
  type ToolTable,
} from "./harness/stack.js";
import { bindOpeningCancel, settleHookCommands } from "#compiler/stack/hooks.js";
import { staticUserInstructions } from "#compiler/stack/instructions.js";
import { reportEffectFailure } from "#compiler/stack/intents.js";
import { digestOf, MEMOS_CAP, memoBytes } from "./memo-version.js";
import { openMemos } from "./memos.js";

export { digestOf, MEMOS_CAP, memoBytes };

const log = createLogger("definitions");
const neverAborted = new AbortController().signal;

export type Slot = {
  readonly value: JsonValue;
  readonly digest: string;
  readonly since: number;
  readonly live?: true;
  readonly turn?: string;
};
export type PendingIntent = {
  readonly reactionId: string;
  readonly occurrence: string;
  readonly type: "cancel" | "fail";
  readonly reason?: string;
  readonly turnId?: string;
};
export type DefinitionsState = {
  readonly slots: Readonly<Record<string, Slot>>;
  readonly memos?: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  readonly discarded?: readonly string[];
  readonly latest: Readonly<Record<string, number>>;
  readonly at?: string;
  readonly revision?: string;
  readonly intents?: readonly PendingIntent[];
  readonly continuation?: Continuation;
  readonly sessionEnd?: SessionEndRequest;
  readonly cancelledTurnId?: string;
  readonly cancelledBy?: string;
  readonly cancelledOpening?: { readonly by: string; readonly deliveryIds: readonly string[] };
};
export type Kept = { readonly value: JsonValue; readonly live?: unknown };
export interface InternalContext extends DynamicContext {
  readonly abortSignal: AbortSignal;
  readonly ctx: ContextContainer;
  readonly history: readonly ModelMessage[] | undefined;
}
export type Evaluate = (
  ctx: InternalContext,
  previous: JsonValue | undefined,
) => Kept | null | Promise<Kept | null>;
export type RunEffectsInput = {
  readonly written: readonly WrittenEvent[];
  readonly abortSignal?: AbortSignal;
  readonly conversation?: readonly ModelMessage[];
  readonly cancelTurn?: CommitInput["cancelBeforeTurn"];
  readonly cancelBeforeTurn?: CommitInput["cancelBeforeTurn"];
};
export type LayerRegistryEntry = Pick<HarnessLayer, "id" | "label">;

type Reader = Pick<ContextReader, "get">;

export const DefinitionsStateKey = new ContextKey<DefinitionsState>(REACTIONS_STATE_KEY);
const EMPTY_STATE: DefinitionsState = { latest: {}, slots: {} };
const liveSessions = eveGlobal(
  "eve.cached-slot.live-sessions",
  () => new Map<string, Map<string, { readonly digest: string; readonly live: unknown }>>(),
);
const stepSlotMemo = eveGlobal(
  "eve.cached-slot.step-slot-memo",
  () => new WeakMap<StepWhere, Map<string, Promise<Kept | undefined>>>(),
);
const stepPrepareMemo = eveGlobal(
  "eve.cached-slot.step-prepare-memo",
  () => new WeakMap<StepWhere, Map<string, Promise<PreparedSlot<unknown>>>>(),
);
const stepFrameMemo = eveGlobal(
  "eve.cached-slot.step-frame-memo",
  () => new WeakMap<StepWhere, SessionFrame>(),
);
const stepTurnKeyMemo = eveGlobal(
  "eve.cached-slot.step-turn-key-memo",
  () => new WeakMap<StepWhere, Map<string, string | undefined>>(),
);

export const readDefinitionsState = (ctx: Reader): DefinitionsState =>
  ctx.get(DefinitionsStateKey) ?? EMPTY_STATE;
export const writeDefinitionsState = (ctx: AlsContext, state: DefinitionsState): void =>
  void ctx.set(DefinitionsStateKey, state);
export const discardedByDeployment = (ctx: Reader, scope: string) =>
  readDefinitionsState(ctx).discarded?.includes(scope) === true;
export const slotValueOf = <T>(value: JsonValue | null | undefined): T => value as T;
export const readSlot = (ctx: Reader, id: string): Slot | undefined =>
  readDefinitionsState(ctx).slots[id];
export const writeSlot = (ctx: ContextContainer, id: string, slot: Slot): void => {
  const state = readDefinitionsState(ctx);
  writeDefinitionsState(ctx, { ...state, slots: { ...state.slots, [id]: slot } });
};

export function keepMemos(
  ctx: AlsContext,
  scope: string,
  used: Readonly<Record<string, JsonValue>>,
): void {
  const state = readDefinitionsState(ctx);
  const discarded = state.discarded?.filter((id) => id !== scope);
  const hadMemo = state.memos?.[scope] !== undefined;
  const empty = Object.keys(used).length === 0;
  if (!hadMemo && empty && discarded?.length === state.discarded?.length) return;
  const { discarded: _old, ...base } = state;
  const memos = hadMemo || !empty ? { ...state.memos } : undefined;
  if (memos !== undefined) {
    if (empty) delete memos[scope];
    else memos[scope] = used;
  }
  const next: DefinitionsState = { ...base };
  writeDefinitionsState(ctx, {
    ...next,
    ...(discarded !== undefined && discarded.length > 0 && { discarded }),
    ...(memos !== undefined && { memos }),
  });
}

export function mergeMemos(
  ctx: AlsContext,
  scope: string,
  used: Readonly<Record<string, JsonValue>>,
): void {
  if (Object.keys(used).length === 0) return;
  const state = readDefinitionsState(ctx);
  const merged = { ...state.memos?.[scope], ...used };
  if (memoBytes(merged) <= MEMOS_CAP)
    writeDefinitionsState(ctx, { ...state, memos: { ...state.memos, [scope]: merged } });
}

export function sessionIdOf(ctx: Reader): string {
  const id = ctx.get(SessionIdKey);
  if (!isNonEmptyString(id)) throw new Error("Reaction state requires a session ID.");
  return id;
}

export function readLive(ctx: Reader, id: string, slot: Slot) {
  const key = liveSessionKeyOf(ctx, sessionIdOf(ctx));
  const entries = liveSessions.get(key);
  const entry = entries?.get(id);
  if (entries === undefined || entry === undefined || entry.digest !== slot.digest)
    return undefined;
  touchLiveSession(liveSessions, key, entries);
  return { live: entry.live };
}

export function writeLive(ctx: Reader, id: string, slot: Slot, live: unknown): void {
  const key = liveSessionKeyOf(ctx, sessionIdOf(ctx));
  const entries = liveSessions.get(key) ?? new Map();
  touchLiveSession(liveSessions, key, entries);
  entries.set(id, { digest: slot.digest, live });
}

export function clearLive(ctx: Reader, id: string): void {
  const key = liveSessionKeyOf(ctx, sessionIdOf(ctx));
  const entries = liveSessions.get(key);
  if (entries === undefined) return;
  entries.delete(id);
  if (entries.size === 0) liveSessions.delete(key);
}

export function forgetSessionLive(sessionId: string): void {
  deleteLiveSessionKeys(liveSessions, sessionId);
  forgetHarnessLive(sessionId);
}

export const slotsOf = (ctx: Reader, kind: string) =>
  Object.entries(readDefinitionsState(ctx).slots)
    .filter(([id]) => id.startsWith(`${kind}:`))
    .map(([id, slot]) => {
      const live = slot.live === true ? readLive(ctx, id, slot) : undefined;
      return live === undefined ? { id, slot } : { id, live: live.live, slot };
    });

export const entryVersions = (ctx: Reader, id: string) => {
  const memos = digestOf(readDefinitionsState(ctx).memos?.[id] ?? {});
  return (offered: JsonValue) => digestOf({ memos, offered });
};

const connectionEntries = (slot: Slot) =>
  (Array.isArray(slot.value) ? slot.value : []) as readonly (JsonValue & {
    readonly name?: unknown;
  })[];

export function dynamicConnectionVersions(ctx: Reader): ReadonlyMap<string, string> {
  const versions = new Map<string, string>();
  for (const { id, slot } of slotsOf(ctx, "connection")) {
    const versionOf = entryVersions(ctx, id);
    for (const target of connectionEntries(slot)) {
      if (typeof target?.name === "string" && !versions.has(target.name))
        versions.set(target.name, versionOf(target));
    }
  }
  return versions;
}

export function sessionConnectionNames(ctx: Reader): readonly string[] {
  const registry = ctx.get(ConnectionRegistryKey) as
    | {
        readonly getStaticConnectionNames?: () => readonly string[];
        readonly getConnectionNames: () => readonly string[];
      }
    | undefined;
  const names = new Set(
    registry?.getStaticConnectionNames?.() ?? registry?.getConnectionNames() ?? [],
  );
  for (const { slot } of slotsOf(ctx, "connection")) {
    for (const entry of connectionEntries(slot)) {
      if (isNonEmptyString(entry?.name)) names.add(entry.name);
    }
  }
  return [...names];
}

export function authoredEvaluate(evaluate: unknown): (ctx: InternalContext) => unknown {
  const fn = evaluate as (ctx: DynamicContext) => unknown;
  return (ctx) => {
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(ctx);
    delete descriptors.abortSignal;
    delete descriptors.ctx;
    delete descriptors.history;
    return fn(Object.defineProperties({}, descriptors) as DynamicContext);
  };
}

export function requireHistory(
  history: readonly ModelMessage[] | undefined,
  label: string,
): readonly ModelMessage[] {
  if (history !== undefined) return history;
  throw new Error(
    `"${label}" read the conversation where the step doesn't hold it: steps that settle background work between turns don't carry it. Read it in a turn, or keep what a turn read in a memo.`,
  );
}

export const committed = <T extends WrittenEvent["event"]["type"]>(
  commit: CommitInput | undefined,
  type: T,
): Extract<WrittenEvent["event"], { type: T }>[] =>
  (commit?.written ?? []).flatMap(({ event }) =>
    event.type === type ? [event as Extract<WrittenEvent["event"], { type: T }>] : [],
  );

export interface SlotSpec {
  readonly id: string;
  readonly label: string;
  readonly install?: (ctx: ContextContainer) => Promise<void>;
  readonly lifetime?: DynamicLifetime;
}

type LayerResolvers<TRaw = Kept | null> = {
  readonly choosesModel?: true;
  readonly finalize?: (raw: TRaw, ctx: ContextContainer) => Kept | null | Promise<Kept | null>;
  readonly announcements?: (
    lower: Readonly<Record<string, Announcement>>,
    kept: Kept | undefined,
  ) => Readonly<Record<string, Announcement>>;
  readonly model?: (
    below: () => Promise<ModelChoice | undefined>,
    kept: Kept | undefined,
  ) => Promise<ModelChoice | undefined>;
  readonly modelPurpose?: "turn" | "compaction";
  readonly system?: (lower: readonly Section[], kept: Kept | undefined) => readonly Section[];
  readonly tools?: (lower: ToolTable, kept: Kept | undefined, run: InternalLayerRun) => ToolTable;
};

type PreparedSlot<TRaw> =
  | { readonly kind: "skip" }
  | { readonly kind: "reuse"; readonly kept: Kept }
  | {
      readonly kind: "evaluated";
      readonly memos: Readonly<Record<string, JsonValue>>;
      readonly mode: "evaluate" | "restore";
      readonly previous: Slot | undefined;
      readonly raw: TRaw;
      readonly reuseKey: string | undefined;
      readonly started: number;
    }
  | {
      readonly kind: "failed";
      readonly error: unknown;
      readonly mode: "evaluate" | "restore";
      readonly previous: Slot | undefined;
    };

type SlotRun = Pick<InternalLayerRun, "container" | "mode" | "where">;

const identityFinalize = (raw: Kept | null): Kept | null => raw;

export function dynamicSlotLayer<TRaw = Kept | null>(
  spec: SlotSpec,
  evaluate: (ctx: InternalContext, previous: JsonValue | undefined) => TRaw | Promise<TRaw>,
  {
    announcements,
    choosesModel,
    finalize,
    model,
    modelPurpose,
    system,
    tools,
  }: LayerResolvers<TRaw>,
): HarnessLayer {
  const options = choosesModel ? { choosesModel: true as const } : undefined;
  const finish =
    finalize ?? (identityFinalize as (raw: TRaw, ctx: ContextContainer) => Kept | null);
  const prepare = (run: InternalLayerRun) => prepareSlot(run, spec, evaluate, options);
  const read = (run: InternalLayerRun) => commitSlot(run, spec, evaluate, finish, options);
  return {
    ...spec,
    ...(announcements && {
      prepareAnnouncements: prepare,
      resolveAnnouncements: async (run, below) => announcements(await below(), await read(run)),
    }),
    ...(model && {
      resolveModel: async (run, below) =>
        (run.where.model?.purpose ?? "turn") !== (modelPurpose ?? "turn")
          ? await below()
          : await model(below, await read(run)),
    }),
    ...(system && {
      prepareSystem: prepare,
      resolveSystem: async (run, below) => system(await below(), await read(run)),
    }),
    ...(tools && {
      prepareTools: prepare,
      resolveTools: async (run, below) => tools(await below(), await read(run), run),
    }),
  };
}

function stepFrameOf(run: SlotRun, ctx: ContextContainer): SessionFrame {
  let frame = stepFrameMemo.get(run.where);
  if (frame === undefined) {
    frame = sessionFrameOf(ctx);
    stepFrameMemo.set(run.where, frame);
  }
  return frame;
}

function turnReuseKeyOf(
  run: SlotRun,
  ctx: ContextReader,
  choosesModel: boolean,
): string | undefined {
  let keys = stepTurnKeyMemo.get(run.where);
  if (keys === undefined) stepTurnKeyMemo.set(run.where, (keys = new Map()));
  const modelId = choosesModel ? null : (effectiveModelId(ctx) ?? null);
  const cacheKey = `${choosesModel ? "m" : "v"}:${modelId ?? ""}`;
  if (keys.has(cacheKey)) return keys.get(cacheKey);
  const computed = computeTurnReuseKey(ctx, modelId);
  keys.set(cacheKey, computed);
  return computed;
}

function computeTurnReuseKey(ctx: ContextReader, modelId: string | null): string | undefined {
  const view = currentView(ctx);
  const turnId = view.session.latestTurnId;
  const turn = turnId === undefined ? undefined : view.turns[turnId];
  if (turn === undefined || turn.status !== "running") return undefined;

  const state = readDefinitionsState(ctx);
  const authority = readTurnAuthority(ctx);
  const deliveryIds = new Set(authority.deliveryIds);
  for (const delivery of Object.values(view.deliveries)) {
    if (
      delivery.turnId === turnId &&
      (delivery.status === "consumed" || delivery.status === "settled")
    ) {
      deliveryIds.add(delivery.deliveryId);
    }
  }
  const settledSignIns: string[] = [];
  for (const interaction of Object.values(view.interactions)) {
    if (interaction.request.kind === "sign-in" && interaction.status === "settled") {
      settledSignIns.push(`${interaction.interactionId}:${interaction.outcome ?? ""}`);
    }
  }
  const settledChanges: string[] = [];
  for (const change of Object.values(view.changes)) {
    if (change.status === "settled") {
      settledChanges.push(`${change.changeId}:${change.kind}:${change.outcome ?? ""}`);
    }
  }
  return digestOf(
    parseJsonValue(
      JSON.parse(
        JSON.stringify({
          auth: sessionAuthSummary(ctx),
          modelId,
          revision: state.revision ?? null,
          settledChanges: settledChanges.sort(),
          settledSignIns: settledSignIns.sort(),
          turnDeliveries: [...deliveryIds].sort(),
          turnId,
        }),
      ),
    ),
  );
}

function handleSlotFailure(
  spec: SlotSpec,
  mode: "evaluate" | "restore",
  previous: Slot | undefined,
  error: unknown,
): Kept {
  if (mode === "evaluate") {
    log.error(`Dynamic value "${spec.label}" failed; the turn fails.`, {
      error: toErrorMessage(error),
    });
    throw new DefinitionFailedError(spec.label, error);
  }
  log.warn(`Dynamic value "${spec.label}" didn't evaluate for this step.`, {
    error: toErrorMessage(error),
  });
  return { value: previous!.value };
}

export function prepareSlot<TRaw>(
  run: SlotRun,
  spec: SlotSpec,
  fn: (ctx: InternalContext, previous: JsonValue | undefined) => TRaw | Promise<TRaw>,
  options?: { readonly choosesModel?: true },
): Promise<PreparedSlot<TRaw>> {
  let cache = stepPrepareMemo.get(run.where);
  if (cache === undefined) stepPrepareMemo.set(run.where, (cache = new Map()));
  const key = `${run.mode}:${spec.id}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit as Promise<PreparedSlot<TRaw>>;
  const choosesModel = options?.choosesModel === true;
  const pending = (async (): Promise<PreparedSlot<TRaw>> => {
    if (run.container.get(SessionIdKey) === undefined) return { kind: "skip" };
    const ctx = run.container as ContextContainer;
    const mode = run.mode === "read" ? "restore" : "evaluate";
    const previous = readSlot(ctx, spec.id);
    const reuseKey = spec.lifetime === "turn" ? turnReuseKeyOf(run, ctx, choosesModel) : undefined;
    if (mode === "restore") {
      if (previous === undefined) return { kind: "skip" };
      if (previous.live !== true) return { kept: { value: previous.value }, kind: "reuse" };
      const live = readLive(ctx, spec.id, previous);
      if (live !== undefined)
        return { kept: { live: live.live, value: previous.value }, kind: "reuse" };
    } else if (reuseKey !== undefined && previous !== undefined && previous.turn === reuseKey) {
      if (previous.live !== true) return { kept: { value: previous.value }, kind: "reuse" };
      const live = readLive(ctx, spec.id, previous);
      if (live !== undefined)
        return { kept: { live: live.live, value: previous.value }, kind: "reuse" };
    }
    const started = Date.now();
    const signal = run.where.signal ?? neverAborted;
    const history = run.where.history;
    const memos = openMemos({
      abortSignal: signal,
      afterDeployment: discardedByDeployment(ctx, spec.id),
      kept: readDefinitionsState(ctx).memos?.[spec.id],
      label: spec.label,
      scope: spec.id,
      sessionId: sessionIdOf(ctx),
    });
    const evalCtx = Object.defineProperties(
      {
        ...stepFrameOf(run, ctx),
        abortSignal: signal,
        ctx,
        getSandbox: choosesModel
          ? () => {
              throw new Error(
                `"${spec.label}" called ctx.getSandbox() while choosing the model. Choose the model from the session, and read the sandbox in the definitions that use it.`,
              );
            }
          : mode === "restore"
            ? () => {
                throw new Error(
                  `"${spec.label}" called ctx.getSandbox() while eve rebuilt it in a fresh process, before the step opened its sandbox. eve evaluates it again, with the sandbox, before the next model call.`,
                );
              }
            : sandboxOf(ctx),
        history,
        memo: memos.memo,
        messages: async () => requireHistory(history, spec.label),
      },
      {
        model: {
          enumerable: true,
          get() {
            if (choosesModel)
              throw new Error(
                `"${spec.label}" read ctx.model while choosing the model. The model field's function runs before the model is chosen.`,
              );
            const id = effectiveModelId(ctx);
            if (id === undefined)
              throw new Error(`"${spec.label}" read ctx.model before the session chose one.`);
            return { id };
          },
        },
      },
    ) as InternalContext;
    try {
      const raw = await fn(evalCtx, previous?.value);
      return {
        kind: "evaluated",
        memos: memos.used(),
        mode,
        previous,
        raw,
        reuseKey,
        started,
      };
    } catch (error) {
      mergeMemos(ctx, spec.id, memos.used());
      return { error, kind: "failed", mode, previous };
    } finally {
      memos.close();
    }
  })();
  cache.set(key, pending);
  return pending;
}

export function commitSlot<TRaw>(
  run: SlotRun,
  spec: SlotSpec,
  fn: (ctx: InternalContext, previous: JsonValue | undefined) => TRaw | Promise<TRaw>,
  finalize: (raw: TRaw, ctx: ContextContainer) => Kept | null | Promise<Kept | null>,
  options?: { readonly choosesModel?: true },
): Promise<Kept | undefined> {
  let cache = stepSlotMemo.get(run.where);
  if (cache === undefined) stepSlotMemo.set(run.where, (cache = new Map()));
  const key = `${run.mode}:${spec.id}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const pending = (async (): Promise<Kept | undefined> => {
    const prepared = await prepareSlot(run, spec, fn, options);
    if (prepared.kind === "skip") return undefined;
    if (prepared.kind === "reuse") return prepared.kept;
    if (prepared.kind === "failed") {
      return handleSlotFailure(spec, prepared.mode, prepared.previous, prepared.error);
    }
    const ctx = run.container as ContextContainer;
    let result: Kept;
    try {
      result = (await finalize(prepared.raw, ctx)) ?? { value: null };
    } catch (error) {
      mergeMemos(ctx, spec.id, prepared.memos);
      return handleSlotFailure(spec, prepared.mode, prepared.previous, error);
    }
    keepMemos(ctx, spec.id, prepared.memos);
    const value = parseJsonValue(result.value ?? null);
    const digest = digestOf(value);
    const turn = prepared.reuseKey;
    let changed = false;
    if (
      value !== null ||
      prepared.previous !== undefined ||
      result.live !== undefined ||
      turn !== undefined
    ) {
      const unchanged = prepared.previous?.digest === digest;
      if (!unchanged && prepared.previous !== undefined && prepared.mode === "restore")
        log.warn(
          `Dynamic value "${spec.label}" offers something other than what the session was offered after a restart: code outside its memos answered differently. eve offers the new value from the next model call.`,
        );
      const slot: Slot = {
        digest,
        since: unchanged ? prepared.previous.since : (readDefinitionsState(ctx).latest["*"] ?? 0),
        value,
        ...(result.live !== undefined && { live: true as const }),
        ...(turn !== undefined && { turn }),
      };
      writeSlot(ctx, spec.id, slot);
      if (result.live === undefined) clearLive(ctx, spec.id);
      else writeLive(ctx, spec.id, slot, result.live);
      changed = !unchanged || result.live !== undefined;
    }
    log.debug("Evaluated a dynamic value", {
      changed,
      definition: spec.label,
      durationMs: Date.now() - prepared.started,
    });
    if (changed) await spec.install?.(ctx);
    return { value, ...(result.live !== undefined && { live: result.live }) };
  })();
  cache.set(key, pending);
  return pending;
}

export function cachedSlot(
  run: SlotRun,
  spec: SlotSpec,
  fn: Evaluate,
  options?: { readonly choosesModel?: true },
): Promise<Kept | undefined> {
  return commitSlot(run, spec, fn, identityFinalize, options);
}

export async function runEffects(
  ctx: ContextContainer,
  input: RunEffectsInput,
  resolvedStack?: HarnessStack,
): Promise<void> {
  if (input.written.length === 0) return;
  const stack = resolvedStack ?? (await sessionHarness(ctx));
  writeDefinitionsState(
    ctx,
    bindOpeningCancel(withLatest(readDefinitionsState(ctx), input.written), input.written),
  );
  let cancelBeforeTurn: (() => void) | undefined;
  const beforeTurn = input.cancelBeforeTurn;
  const commit: CommitInput = {
    ...(beforeTurn !== undefined && {
      cancelBeforeTurn: (c) => (cancelBeforeTurn ??= () => beforeTurn(c)),
    }),
    written: input.written,
  };
  const ordered = [...stack.layers].reverse();
  const runEffect = async (effect: Effect) => {
    try {
      await withUsageInEffect(() => effect.run());
    } catch (error) {
      if (effect.blocking !== true)
        reportEffectFailure(ctx, { id: effect.id, label: effect.label ?? effect.id }, error);
      else recordBlockingFailure(ctx, error);
    }
  };
  for (const layer of ordered) {
    for (const effect of layer.resolveEffects?.(ctx, commit, {
      history: input.conversation,
      signal: input.abortSignal,
    }) ?? [])
      await runEffect(effect);
  }
  settleHookCommands(ctx, ordered, input);
  cancelBeforeTurn?.();
}

export async function restoreStack(
  ctx: ContextContainer,
  input: {
    readonly abortSignal?: AbortSignal;
    readonly conversation?: readonly ModelMessage[];
    readonly restoreLive?: boolean;
    readonly revision?: string;
  } = {},
): Promise<void> {
  announceHeldInstructions(ctx, input.conversation);
  const before = readDefinitionsState(ctx);
  if (input.revision !== undefined && input.revision !== before.revision) {
    const moved = before.revision !== undefined && before.memos !== undefined;
    if (moved) log.info("The session moved to another deployment; its memos run again.");
    const { memos, ...rest } = before;
    writeDefinitionsState(ctx, {
      ...(moved ? { ...rest, discarded: Object.keys(memos ?? {}) } : before),
      revision: input.revision,
    });
  }
  const stack = await sessionHarness(ctx);
  const invalidated = invalidateHarnessCaches(ctx, stack, input.revision ?? before.revision);
  const cold = process.env.NODE_ENV !== "production" && process.env.EVE_DEFINITIONS_COLD === "1";
  const sessionId = ctx.get(SessionIdKey);
  if ((invalidated || cold) && sessionId !== undefined) forgetSessionLive(sessionId);
  dropRemovedSlots(ctx, stack);
  if (input.restoreLive === false) return;
  const where: StepWhere = { history: input.conversation, signal: input.abortSignal };
  await chooseModel(stack, ctx, { container: ctx, mode: "read", where });
  const draft = harnessStepDraft(stack, { container: ctx, mode: "read", where });
  await draft.tools();
  await draft.system();
}

export async function installStack(ctx: ContextContainer, stack?: HarnessStack): Promise<void> {
  const active = stack ?? (await sessionHarness(ctx));
  for (const install of new Set([...active.layers].reverse().map((l) => l.install)))
    await install?.(ctx);
}

function announceHeldInstructions(
  ctx: ContextContainer,
  conversation: readonly ModelMessage[] | undefined,
): void {
  const history = ctx.get(HistoryStateKey) ?? {};
  const unannounced = staticUserInstructions(ctx).filter(
    ({ key }) => history.announcements?.[key] === undefined,
  );
  if (unannounced.length === 0) return;
  const said = new Set(
    (conversation ?? []).flatMap((m) =>
      m.role === "user" &&
      (m as { readonly kind?: string }).kind === "context.instruction" &&
      typeof m.content === "string"
        ? [m.content]
        : [],
    ),
  );
  const announcements = { ...history.announcements };
  const messages = { ...history.messages };
  let added = false;
  for (const { content, key } of unannounced) {
    if (!said.has(content)) continue;
    announcements[key] = digestOf(content);
    messages[key] = announcementDigest("context.instruction", content);
    added = true;
  }
  if (added) ctx.set(HistoryStateKey, { ...history, announcements, messages });
}

function dropRemovedSlots(ctx: ContextContainer, stack: HarnessStack): void {
  const state = readDefinitionsState(ctx);
  const ids = new Set(
    stack.layers.flatMap((l) => [...(l.id === undefined ? [] : [l.id]), ...(l.slotIds ?? [])]),
  );
  const removed = Object.keys(state.slots).filter((id) => !ids.has(id));
  const removedMemos = Object.keys(state.memos ?? {}).filter((s) => !ids.has(s.split("#")[0]!));
  if (removed.length === 0 && removedMemos.length === 0) return;
  const slots = { ...state.slots };
  for (const id of removed) {
    delete slots[id];
    clearLive(ctx, id);
  }
  const memos = { ...state.memos };
  for (const scope of removedMemos) delete memos[scope];
  writeDefinitionsState(ctx, { ...state, memos, slots });
}

function withLatest(state: DefinitionsState, written: readonly WrittenEvent[]): DefinitionsState {
  const latest = { ...state.latest };
  let at = state.at;
  for (const { event, position, progress } of written) {
    latest[event.type] = position.line;
    if (progress) continue;
    latest["*"] = position.line;
    at = event.meta?.at ?? at;
    if (event.type === "context.started" || event.type === "context.settled") {
      latest[`${event.type}:${(event.data as { readonly kind?: string }).kind ?? ""}`] =
        position.line;
    }
  }
  return { ...state, latest, ...(at !== undefined && { at }) };
}

const mergeNamed =
  <T extends { readonly source?: string }>(kind: "Tool" | "Skill", logSourceless: boolean) =>
  (lower: ReadonlyMap<string, T>, added: ReadonlyMap<string, T>): Map<string, T> => {
    const out = new Map(lower);
    for (const [name, item] of added) {
      const taken = out.get(name);
      if (taken === undefined) out.set(name, item);
      else if (logSourceless || item.source !== undefined)
        log.error(
          `${kind} "${name}" from "${item.source ?? ""}" collides with the one from "${taken.source ?? ""}"; the first keeps it.`,
        );
    }
    return out;
  };

export const mergeToolEntries = mergeNamed<ToolEntry>("Tool", true);
export const mergeSkills = mergeNamed<CatalogSkill>("Skill", false);

export function mergeAnnouncements(
  lower: Readonly<Record<string, Announcement>>,
  added: Readonly<Record<string, Announcement>>,
): Readonly<Record<string, Announcement>> {
  const merged = { ...lower };
  for (const [key, entry] of Object.entries(added)) {
    if (key in merged)
      log.error(`Two definitions make the announcement "${key}"; the first keeps it.`);
    else merged[key] = entry;
  }
  return merged;
}
