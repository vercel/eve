import type { ChannelCors } from "#channel/cors.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext, TurnMode, TurnPolicy } from "#channel/types.js";
import type { TrustedForwarders } from "#channel/forwarded-principal.js";
import type { AuthFn, AuthResult } from "#public/channels/auth.js";
import type { UploadPolicyInput } from "#public/channels/upload-policy.js";
import type { FetchFileFunction } from "#shared/channel-definition.js";
import type { JsonObject } from "#shared/json.js";
import type {
  AudienceContext,
  Channel,
  ChannelContinuationOps,
  ChannelEvents,
} from "#public/definitions/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { ForwardedAssertion, TrustedForwarders } from "#channel/forwarded-principal.js";

/** Verified caller identity and request-local permissions for the eve HTTP channel. */
export interface EveAuthResult extends AuthResult {
  /** Allows creating sessions with tool stubs and reading stub verification results. */
  readonly allowToolStubs?: boolean;
  /** Overrides whether this request may read `GET /eve/v1/info`. */
  readonly allowAgentInfo?: boolean;
}

/** An eve-channel authenticator; ordinary identity-only authenticators also satisfy this type. */
export type EveAuthFn = AuthFn<Request, EveAuthResult>;

/** Event-handler channel context exposed by `eveChannel({ events })`. */
export type EveEventContext = ChannelContinuationOps;

/** Runtime stream-event handlers supported by `eveChannel({ events })`. */
export type EveChannelEvents = ChannelEvents<EveEventContext>;

/** Turn-scoped context: a string, an array of strings, or a JSON object. */
export type ClientContextValue = string | readonly string[] | JsonObject;

/** Low-level eve HTTP handle exposed to `eveChannel({ onMessage })`. */
export interface EveHandle {
  /** Route-auth result for the request; `onMessage` chooses session auth by returning `{ auth }`. */
  readonly caller: SessionAuthContext | null;
  /** The request's `clientContext`, or `undefined` when omitted. */
  readonly clientContext?: ClientContextValue;
  /** Replay-stable identity of a trusted remote-subagent create operation. */
  readonly invocation?: { readonly operationId: string };
  readonly request: Request;
  /** Existing runtime session id for follow-up requests. */
  readonly sessionId?: string;
  /** The request's `turnPolicy` (`"steer"` or `"queue"`), or `undefined` when omitted. */
  readonly turnPolicy?: TurnMode;
}

/** Pre-dispatch context passed to `eveChannel({ onMessage })`. */
export interface EveMessageContext {
  readonly eve: EveHandle;
}

/** Result of `eveChannel({ onMessage })`. */
export type EveMessageResult = {
  readonly auth: SessionAuthContext | null;
  /** Context strings prepended as user messages and kept in session history. */
  readonly context?: readonly string[];
  /** Turn-only context replacing the request's `clientContext`. */
  readonly clientContext?: ClientContextValue;
  /** Prior conversation turns added before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Sets the workflow title on creation or first message after prewarming. */
  readonly title?: string;
  /** Replaces the channel's and request's `turnPolicy` for this message. */
  readonly turnPolicy?: TurnPolicy;
};

/** Synchronous or asynchronous `onMessage` result. */
export type EveMessageResultOrPromise = EveMessageResult | Promise<EveMessageResult>;

/** Default `onMessage` auth projection returning {@link EveHandle.caller} unchanged. */
export function defaultEveAuth(ctx: EveMessageContext): SessionAuthContext | null {
  return ctx.eve.caller;
}

/** Configuration for {@link eveChannel}. */
export interface EveChannelConfig {
  /** Route auth policy walked by {@link routeAuth}. */
  readonly auth: EveAuthFn | readonly EveAuthFn[];
  /** Conversation audience classification, fixed when the session is created. */
  readonly audience?:
    | ChannelAudience
    | ((input: Omit<AudienceContext<undefined>, "state">) => ChannelAudience);
  /** Policy for transport-authenticated callers allowed to assert forwarded principals, trace audience, or remote lineage. */
  readonly trustedForwarders?: TrustedForwarders;
  /** Attachment policy for inbound file parts. */
  readonly uploadPolicy?: UploadPolicyInput;
  /** Loads a URL file part before staging inside the workflow step. */
  readonly fetchFile?: FetchFileFunction;
  /** Browser CORS policy for eve HTTP routes. */
  readonly cors?: ChannelCors;
  /** Policy for follow-up messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Pre-dispatch hook for inbound eve HTTP messages. */
  readonly onMessage?: (
    ctx: EveMessageContext,
    message: MessageContent,
  ) => EveMessageResultOrPromise;
  /** Runtime stream-event handlers for the default eve HTTP channel. */
  readonly events?: EveChannelEvents;
}

/** Concrete return type of {@link eveChannel}. */
export interface EveChannel extends Channel {}
