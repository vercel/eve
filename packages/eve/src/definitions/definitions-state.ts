import type { AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import {
  REACTIONS_STATE_KEY,
  type Continuation,
  type SessionEndRequest,
} from "#definitions/continuation.js";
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
