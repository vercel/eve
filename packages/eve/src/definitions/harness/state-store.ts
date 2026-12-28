import type { AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { REACTIONS_STATE_KEY, type SessionEndRequest } from "#shared/continuation.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { JsonValue } from "#shared/json.js";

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

export type DefinitionsStateBase<TContinuation = unknown> = {
  readonly at?: string;
  readonly cancelledBy?: string;
  readonly cancelledOpening?: { readonly by: string; readonly deliveryIds: readonly string[] };
  readonly cancelledTurnId?: string;
  readonly continuation?: TContinuation;
  readonly discarded?: readonly string[];
  readonly intents?: readonly PendingIntent[];
  readonly latest: Readonly<Record<string, number>>;
  readonly memos?: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  readonly revision?: string;
  readonly sessionEnd?: SessionEndRequest;
  readonly slots?: Readonly<Record<string, DynamicRecord>>;
};

export interface DefinitionsStatePatch {
  readonly clearDiscardedId?: string;
  readonly memos?: {
    readonly id: string;
    readonly value: Readonly<Record<string, JsonValue>> | undefined;
  };
  readonly slot?: { readonly id: string; readonly record: DynamicRecord };
}

export interface DefinitionsBatch {
  base: DefinitionsStateBase;
  connectionNames?: readonly string[];
  dirty: boolean;
  discarded?: Set<string>;
  memos?: Record<string, Readonly<Record<string, JsonValue>>>;
  memosCount: number;
  slots?: Record<string, DynamicRecord>;
  view?: DefinitionsStateBase;
}

type Reader = Pick<ContextReader, "get">;

const EMPTY_STATE: DefinitionsStateBase = { latest: {} };

export const DefinitionsStateKey = /*#__PURE__*/ new ContextKey<DefinitionsStateBase>(
  REACTIONS_STATE_KEY,
);

const activeBatches = /*#__PURE__*/ eveGlobal(
  "eve.cached-slot.active-batches",
  () => new WeakMap<object, DefinitionsBatch>(),
);
const ownedAccumulators = new WeakSet<object>();

export const markOwned = <T extends object>(value: T): T => {
  ownedAccumulators.add(value);
  return value;
};
export const unmarkOwned = (value: object): void => void ownedAccumulators.delete(value);
export const isOwned = (value: object): boolean => ownedAccumulators.has(value);

export const activeDefinitionsBatch = (ctx: Reader): DefinitionsBatch | undefined =>
  activeBatches.get(ctx);

function materializeBatch(batch: DefinitionsBatch): DefinitionsStateBase {
  if (!batch.dirty) return batch.base;
  if (batch.view !== undefined) return batch.view;
  const { discarded: _d, memos: _m, slots: _s, ...rest } = batch.base;
  const slots = batch.slots ?? batch.base.slots;
  const memos =
    batch.memos !== undefined ? (batch.memosCount > 0 ? batch.memos : undefined) : batch.base.memos;
  const discarded =
    batch.discarded !== undefined
      ? batch.discarded.size > 0
        ? [...batch.discarded]
        : undefined
      : batch.base.discarded;
  const state: DefinitionsStateBase = {
    ...rest,
    ...(slots !== undefined && { slots }),
    ...(memos !== undefined && { memos }),
    ...(discarded !== undefined && { discarded }),
  };
  batch.view = state;
  return state;
}

export const readDefinitionsStateBase = (ctx: Reader): DefinitionsStateBase => {
  const batch = activeBatches.get(ctx);
  if (batch !== undefined) return materializeBatch(batch);
  return ctx.get(DefinitionsStateKey) ?? EMPTY_STATE;
};

export const writeDefinitionsStateBase = (ctx: AlsContext, state: DefinitionsStateBase): void => {
  const batch = activeBatches.get(ctx);
  if (batch !== undefined) {
    batch.base = state;
    batch.slots = undefined;
    batch.memos = undefined;
    batch.memosCount = 0;
    batch.discarded = undefined;
    batch.connectionNames = undefined;
    batch.dirty = true;
    batch.view = state;
    return;
  }
  ctx.set(DefinitionsStateKey, state);
};

export function mutateDefinitionsState(ctx: AlsContext, patch: DefinitionsStatePatch): void {
  const batch = activeBatches.get(ctx);
  if (batch !== undefined) {
    if (patch.slot !== undefined) {
      batch.slots ??= { ...batch.base.slots };
      batch.slots[patch.slot.id] = patch.slot.record;
      if (patch.slot.id.startsWith("connection:")) batch.connectionNames = undefined;
    }
    if (patch.memos !== undefined) {
      if (batch.memos === undefined) {
        batch.memos = { ...batch.base.memos };
        batch.memosCount = Object.keys(batch.memos).length;
      }
      const existed = Object.hasOwn(batch.memos, patch.memos.id);
      if (patch.memos.value !== undefined) {
        batch.memos[patch.memos.id] = patch.memos.value;
        if (!existed) batch.memosCount += 1;
      } else if (existed) {
        delete batch.memos[patch.memos.id];
        batch.memosCount -= 1;
      }
    }
    if (patch.clearDiscardedId !== undefined) {
      batch.discarded ??= new Set(batch.base.discarded);
      batch.discarded.delete(patch.clearDiscardedId);
    }
    batch.dirty = true;
    batch.view = undefined;
    return;
  }
  const cur = readDefinitionsStateBase(ctx);
  const { discarded: _d, memos: _m, slots: _s, ...rest } = cur;
  const slots =
    patch.slot !== undefined ? { ...cur.slots, [patch.slot.id]: patch.slot.record } : cur.slots;
  let memos = cur.memos;
  if (patch.memos !== undefined) {
    const copy = { ...cur.memos };
    if (patch.memos.value !== undefined) copy[patch.memos.id] = patch.memos.value;
    else delete copy[patch.memos.id];
    memos = Object.keys(copy).length > 0 ? copy : undefined;
  }
  const discarded =
    patch.clearDiscardedId !== undefined
      ? cur.discarded?.filter((id) => id !== patch.clearDiscardedId)
      : cur.discarded;
  ctx.set(DefinitionsStateKey, {
    ...rest,
    ...(slots !== undefined && { slots }),
    ...(memos !== undefined && { memos }),
    ...(discarded !== undefined && discarded.length > 0 && { discarded }),
  });
}

export async function withDefinitionsStateBatch<T>(
  ctx: AlsContext,
  fn: () => Promise<T>,
): Promise<T> {
  if (activeBatches.has(ctx)) return await fn();
  const batch: DefinitionsBatch = {
    base: ctx.get(DefinitionsStateKey) ?? EMPTY_STATE,
    dirty: false,
    memosCount: 0,
  };
  activeBatches.set(ctx, batch);
  try {
    return await fn();
  } finally {
    activeBatches.delete(ctx);
    if (batch.dirty) ctx.set(DefinitionsStateKey, materializeBatch(batch));
  }
}
