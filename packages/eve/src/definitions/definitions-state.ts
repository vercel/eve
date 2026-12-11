import { ContextKey, type ContextReader } from "#context/key.js";
import type { JsonValue } from "#shared/json.js";
import { REACTIONS_STATE_KEY, type Continuation, type SessionEndRequest } from "./continuation.js";

export type Slot = {
  readonly value: JsonValue;
  readonly digest: string;
  readonly since: number;
  readonly live?: true;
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

export const DefinitionsStateKey = new ContextKey<DefinitionsState>(REACTIONS_STATE_KEY);
const EMPTY_STATE: DefinitionsState = { latest: {}, slots: {} };

export const readDefinitionsState = (ctx: Pick<ContextReader, "get">): DefinitionsState =>
  ctx.get(DefinitionsStateKey) ?? EMPTY_STATE;
