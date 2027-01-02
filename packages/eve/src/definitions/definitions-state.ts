import type { AlsContext } from "#context/container.js";
import type { ContextKey, ContextReader } from "#context/key.js";
import type { Continuation } from "#definitions/continuation.js";
import {
  DefinitionsStateKey as DefinitionsStateBaseKey,
  mutateDefinitionsState,
  readDefinitionsStateBase,
  withDefinitionsStateBatch,
  writeDefinitionsStateBase,
  type DefinitionsStateBase,
  type DynamicRecord,
  type PendingIntent,
} from "#definitions/harness/state-store.js";

export type DefinitionsState = DefinitionsStateBase<Continuation>;

type Reader = Pick<ContextReader, "get">;

export const DefinitionsStateKey = DefinitionsStateBaseKey as ContextKey<DefinitionsState>;

export const readDefinitionsState = (ctx: Reader): DefinitionsState =>
  readDefinitionsStateBase(ctx) as DefinitionsState;

export const writeDefinitionsState = (ctx: AlsContext, state: DefinitionsState): void =>
  writeDefinitionsStateBase(ctx, state);

export const readDynamicMemos = (ctx: Reader, scope: string) =>
  readDefinitionsState(ctx).memos?.[scope];

export {
  mutateDefinitionsState,
  withDefinitionsStateBatch,
  type DynamicRecord,
  type PendingIntent,
};
