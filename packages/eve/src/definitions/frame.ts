import { resolveKey, type ContextKey, type ContextReader } from "#context/key.js";
import { CHANNEL_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  AgentSessionRuntimeOverridesKey,
  ChannelInstrumentationKey,
  ContinuationTokenKey,
  ParentSessionKey,
  SessionIdKey,
  SessionPredecessorKey,
} from "#context/keys.js";
import { sessionAuthSummary } from "#context/turn-authority.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import type { SessionFrame } from "#dynamic/session-frame.js";
import { appliedSession, currentView } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { isNonEmptyString } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeInstrumentationChannelKind } from "#shared/instrumentation-channel-kind.js";
import { latestTurn } from "./turn.js";

const getAdapterKind = (adapter: { readonly kind?: string }): string => adapter.kind ?? "unknown";

export function channelOf(ctx: ContextReader): SessionFrame["channel"] {
  const channelKey = resolveKey(CHANNEL_CONTEXT_KEY_NAME) as
    | ContextKey<{ readonly kind?: string }>
    | undefined;
  const adapter = channelKey === undefined ? undefined : ctx.get(channelKey);
  const instrumentation = ctx.get(ChannelInstrumentationKey);
  return {
    continuationToken: ctx.get(ContinuationTokenKey),
    kind: normalizeInstrumentationChannelKind(
      instrumentation?.kind ?? (adapter === undefined ? undefined : getAdapterKind(adapter)),
    ),
    metadata: instrumentation?.metadata ?? {},
  };
}

export function sessionFrameOf(
  ctx: ContextReader,
  input: {
    readonly at?: string;
    readonly outputSchema?: JsonObject;
    readonly sessionId?: string;
    readonly view?: SessionView;
  } = {},
): SessionFrame {
  const id = ctx.get(SessionIdKey) ?? input.sessionId;
  if (!isNonEmptyString(id)) throw new Error("Reaction state requires a session ID.");
  const conversation = ctx.get(ConversationContextKey);
  const parent = ctx.get(ParentSessionKey);
  const childMetadata = ctx.get(AgentSessionRuntimeOverridesKey)?.childMetadata;
  const view = input.view ?? currentView(ctx);
  const outputSchema = input.outputSchema ?? appliedSession<HarnessSession>(ctx)?.outputSchema;
  const reactionsKey = resolveKey("eve.reactions") as
    | ContextKey<{ readonly at?: string }>
    | undefined;
  const at =
    input.at ??
    (reactionsKey === undefined ? undefined : ctx.get(reactionsKey)?.at) ??
    view.session.startedAt;
  const markerIdx = id.lastIndexOf("::sub::");
  const parentSessionId = parent?.sessionId ?? (markerIdx > 0 ? id.slice(0, markerIdx) : undefined);
  return {
    channel: channelOf(ctx),
    ...(conversation !== undefined && { conversation }),
    now: new Date(at ?? 0),
    ...(parentSessionId !== undefined && { parentSessionId }),
    session: {
      auth: sessionAuthSummary(ctx),
      ...(childMetadata !== undefined && { childMetadata }),
      id,
      ...(parent !== undefined && { parent }),
      predecessor: ctx.get(SessionPredecessorKey),
      schedule: readSessionSchedule(ctx),
    },
    turn: latestTurn(view, outputSchema),
    view: snapshotOf(view),
  };
}
