import type { InstrumentationChannelKind } from "#shared/instrumentation-channel.js";
import { ContextKey } from "#context/key.js";
import { normalizeInstrumentationChannelKind } from "#shared/instrumentation-channel-kind.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import type { ForwardedTraceAssertion } from "#shared/trace-policy.js";

/** Where the agent is running: local development, a preview deployment, or production. */
export type ConversationEnvironment = "development" | "preview" | "production";

/**
 * What kind of place a {@link ConversationSpace} is. `direct` is a one-to-one
 * conversation between one person and the agent. `shared` is any place with
 * more people, such as a Slack channel or a group chat.
 */
export type ConversationSpaceType = "direct" | "shared";

export const CONVERSATION_SPACE_TYPES = ["direct", "shared"] as const;

/**
 * Who can find and join a {@link ConversationSpace}. `public` is open to anyone
 * in its workspace, such as a public Slack channel. `private` is limited to its
 * members, such as a DM, a group DM, or a private channel.
 */
export type ConversationSpaceVisibility = "public" | "private";

/**
 * The place on a chat platform where a conversation happens, such as a Slack
 * channel, a Discord channel, or a Teams chat. Every session in that place
 * reports the same space, so code can share data per place instead of per
 * session or per caller.
 */
export interface ConversationSpace {
  /**
   * Stable ID of the place, namespaced by platform and workspace so it is
   * unique across channels, such as `slack:T0123:C0456`.
   */
  readonly id: string;
  readonly type: ConversationSpaceType;
  /**
   * Who can find and join the space. Absent when the channel can't tell, so
   * code that needs it must treat a missing value as unknown, not as public.
   * Unlike `audience`, which classifies the conversation for trace capture and
   * reads `private` when unsure, this reports only what the platform says.
   */
  readonly visibility?: ConversationSpaceVisibility;
  /**
   * Stable ID of the workspace, server, or tenant that contains the space,
   * such as `slack:T0123`. Absent when the platform has none.
   */
  readonly workspaceId?: string;
}

/**
 * What eve knows about where a conversation happens, fixed when the session
 * is created. A local subagent inherits its parent's.
 */
export interface ConversationContext {
  /** The eve channel that created the session. */
  readonly channel: {
    readonly kind: InstrumentationChannelKind;
    readonly name?: string;
  };
  /** Who can observe the conversation, for trace capture. Not an access control. */
  readonly audience: ChannelAudience;
  readonly environment: ConversationEnvironment;
  readonly principalType: string;
  /** Where the conversation happens. Absent when the channel doesn't report one. */
  readonly space?: ConversationSpace;
}

/**
 * The caller an audience classifier sees: `anonymous`, or an authenticated principal with its
 * kind, authenticator, and attributes.
 */
export type AudienceCaller =
  | { readonly type: "anonymous" }
  | {
      readonly type: "principal";
      readonly principal: {
        readonly kind: string;
        readonly authenticator: string;
        readonly attributes: Readonly<Record<string, string | readonly string[]>>;
      };
    };

/** Privacy-limited input for conversation audience classification. */
export interface AudienceContext<TState> {
  readonly state: TState;
  readonly caller: AudienceCaller;
  readonly channel: ConversationContext["channel"];
  readonly environment: ConversationEnvironment;
}

/** Input for a channel's conversation space projection. */
export interface ConversationSpaceContext<TState> {
  readonly state: TState;
}

const MAX_SPACE_ID_LENGTH = 512;

function readSpaceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  // oxlint-disable-next-line no-control-regex -- Space IDs key storage and must not contain controls.
  if (id.length === 0 || id.length > MAX_SPACE_ID_LENGTH || /[\u0000-\u001f\u007f]/u.test(id)) {
    return undefined;
  }
  return id;
}

export function normalizeConversationSpace(value: unknown): ConversationSpace | undefined {
  if (!isObject(value)) return undefined;
  const id = readSpaceId(value.id);
  const type = value.type;
  if (
    id === undefined ||
    typeof type !== "string" ||
    !CONVERSATION_SPACE_TYPES.includes(type as ConversationSpaceType)
  ) {
    return undefined;
  }
  const workspaceId = readSpaceId(value.workspaceId);
  const visibility =
    value.visibility === "public" || value.visibility === "private" ? value.visibility : undefined;
  return {
    id,
    type: type as ConversationSpaceType,
    ...(visibility !== undefined && { visibility }),
    ...(workspaceId !== undefined && { workspaceId }),
  };
}

export const UNKNOWN_CONVERSATION_CONTEXT: ConversationContext = {
  audience: "unknown",
  channel: { kind: "unknown" },
  environment: "production",
  principalType: "anonymous",
};

interface ConversationContextFallback {
  readonly channelKind?: string;
  readonly environment: ConversationEnvironment;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly principalType?: string;
}

export function resolveConversationContext(
  stored: ConversationContext | undefined,
  fallback: ConversationContextFallback,
  options: { readonly forwardedOverridesStored?: boolean } = {},
): ConversationContext {
  if (stored !== undefined) {
    return !options.forwardedOverridesStored || fallback.forwardedTracePolicy === undefined
      ? stored
      : { ...stored, audience: fallback.forwardedTracePolicy.originAudience };
  }
  return {
    ...UNKNOWN_CONVERSATION_CONTEXT,
    audience: fallback.forwardedTracePolicy?.originAudience ?? "unknown",
    channel: {
      kind: normalizeInstrumentationChannelKind(fallback.channelKind),
    },
    environment: fallback.environment,
    principalType: fallback.principalType ?? "anonymous",
  };
}

export const ConversationContextKey = new ContextKey<ConversationContext>("eve.conversation", {
  codec: {
    serialize: (value) => value,
    deserialize: (data) => normalizeConversationContext(data) ?? UNKNOWN_CONVERSATION_CONTEXT,
  },
  persistence: "durable",
});

export function normalizeConversationContext(value: unknown): ConversationContext | undefined {
  if (!isObject(value)) return undefined;
  const channel = normalizeConversationChannel(value.channel);
  const environment = value.environment;
  const principalType = value.principalType;
  if (
    channel === undefined ||
    (environment !== "development" && environment !== "preview" && environment !== "production") ||
    !isNonEmptyString(principalType)
  ) {
    return undefined;
  }
  const space = normalizeConversationSpace(value.space);
  return {
    audience: normalizeChannelAudience(value.audience),
    channel,
    environment,
    principalType,
    ...(space !== undefined && { space }),
  };
}

function normalizeConversationChannel(value: unknown): ConversationContext["channel"] | undefined {
  if (!isObject(value)) return undefined;
  return {
    kind: normalizeInstrumentationChannelKind(
      typeof value.kind === "string" ? value.kind : undefined,
    ),
    name: isNonEmptyString(value.name) ? value.name : undefined,
  };
}
