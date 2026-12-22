import type { ChannelCors } from "#channel/cors.js";
import type { MessageContent } from "#shared/message-content.js";

import type { SessionAuthContext, TurnMode, TurnPolicy } from "#channel/types.js";
import type { TrustedForwarders } from "#channel/forwarded-principal.js";
import type { AuthFn, AuthResult } from "#channel/auth/definitions.js";
import type { UploadPolicyInput } from "#channel/upload-policy.js";
import type { FetchFileFunction } from "#shared/channel-definition.js";
import type { JsonObject } from "#shared/json.js";
import type {
  AudienceContext,
  Channel,
  ChannelContinuationOps,
  ChannelEvents,
} from "#definitions/authoring/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { ForwardedAssertion, TrustedForwarders } from "#channel/forwarded-principal.js";

/** Verified caller identity and request-local permissions for the eve HTTP channel. */
export interface EveAuthResult extends AuthResult {
  /**
   * Allows creating sessions with tool replacements and reading stub verification results.
   * Omitted or false denies both operations. Never persisted or forwarded as session identity.
   */
  readonly allowToolStubs?: boolean;
  /**
   * Decides whether this request may read `GET /eve/v1/info`. `true` allows it, `false` denies
   * it even for operator principals, and omitted serves only operators (`service`, `runtime`,
   * and callers a configured `localDev()` admits). Never persisted or forwarded.
   */
  readonly allowAgentInfo?: boolean;
}

/** An eve-channel authenticator; ordinary identity-only authenticators also satisfy this type. */
export type EveAuthFn = AuthFn<Request, EveAuthResult>;

/**
 * Event-handler channel context exposed by `eveChannel({ events })`. The default eve HTTP channel
 * has no platform-specific state, so handlers receive optional continuation routing here and the
 * `SessionContext` third argument from {@link ChannelEvents}.
 */
export type EveEventContext = ChannelContinuationOps;

/** Runtime stream-event handlers supported by `eveChannel({ events })`. */
export type EveChannelEvents = ChannelEvents<EveEventContext>;

/**
 * Turn-scoped context: a string, an array of strings, or a JSON object. The same
 * shape the eve client sends as `clientContext`.
 */
export type ClientContextValue = string | readonly string[] | JsonObject;

/** Low-level eve HTTP handle exposed to `eveChannel({ onMessage })`. */
export interface EveHandle {
  /** Route-auth result for the request; `onMessage` chooses session auth by returning `{ auth }`. */
  readonly caller: SessionAuthContext | null;
  /** The request's `clientContext`, exactly as the client sent it. `undefined` when it sent none. */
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

/**
 * Result of `eveChannel({ onMessage })`. The object dispatches the inbound message,
 * optionally prepending `context` strings as user messages.
 */
export type EveMessageResult = {
  readonly auth: SessionAuthContext | null;
  /** Context strings prepended as user messages and kept in session history. */
  readonly context?: readonly string[];
  /**
   * Optional replacement message content dispatched instead of the raw inbound message
   * (for example after server-side redaction). Omit to keep the inbound message unchanged.
   */
  readonly message?: MessageContent;
  /**
   * Context for this turn only, replacing the request's `clientContext`. Like
   * request `clientContext`, it reaches every model call in the turn and is not
   * kept in session history. It takes the same shape as request `clientContext`
   * and becomes model messages the same way, without the `Client context:` label
   * eve adds to client-supplied entries. Return `[]` to drop the request's
   * context; omit it to keep the request's context.
   */
  readonly clientContext?: ClientContextValue;
  /**
   * Prior conversation added as user and assistant turns before this message.
   * Resolve it on the server and authorize the caller against the stored
   * conversation.
   */
  readonly history?: readonly SessionHistoryMessage[];
  /** Sets the title when creating a workflow or sending its first message after prewarming. */
  readonly title?: string;
  /**
   * How this one message treats a running turn, replacing the channel's and request's
   * `turnPolicy` as a whole.
   */
  readonly turnPolicy?: TurnPolicy;
};

/** Synchronous or asynchronous `onMessage` result. */
export type EveMessageResultOrPromise = EveMessageResult | Promise<EveMessageResult>;

/**
 * Default `onMessage` auth projection: returns {@link EveHandle.caller} unchanged as the
 * runtime session auth when {@link EveChannelConfig.onMessage} is omitted. Call it from a custom `onMessage` to inherit the default while adding `context`.
 */
export function defaultEveAuth(ctx: EveMessageContext): SessionAuthContext | null {
  return ctx.eve.caller;
}

/** The channel address a session was created with. */
export interface EveSessionChannelAddress {
  /** The name of the channel that owns the address, such as `slack` or `board`. */
  readonly channel: string;
  /** The channel's own address, without the channel name. */
  readonly address: string;
}

/** Request details passed to {@link EveChannelConfig.sessionAccess}. */
export interface EveSessionAccessContext {
  /** The session the request names. */
  readonly sessionId: string;
  /**
   * The channel address the session was created with, so a rule can check that the caller owns
   * what the session is attached to. eve records it once, when the session is created, and never
   * updates it. A channel that later moves the session to another address with
   * `continuation.alias()` (Slack, Discord, Teams and Telegram do) is not reflected here. A
   * session started from a scheduled send carries a placeholder address, such as
   * `eve-scheduled-send:<hash>`, instead of a thread. A rule must deny any address it does not
   * recognise.
   *
   * Absent for a session created without an address, one created before eve recorded addresses,
   * and one whose recorded address is not in the form `<channel>:<address>`. An address longer
   * than 256 bytes cannot be recorded; eve then refuses non-members and does not call the rule.
   */
  readonly channelAddress?: EveSessionChannelAddress;
  readonly request: Request;
}

/**
 * Decides whether a caller that is not a member of a session may use it. Receives the verified
 * route-auth principal. Return `true` to admit this request; eve records nothing, so the policy
 * runs again on the next request.
 */
export type EveSessionAccess = (
  caller: SessionAuthContext,
  context: EveSessionAccessContext,
) => boolean | Promise<boolean>;

/**
 * Configuration for {@link eveChannel}. Only {@link auth} is required;
 * `uploadPolicy`, `onMessage`, and `events` refine the default HTTP behavior.
 */
export interface EveChannelConfig {
  /**
   * Route auth policy: a single {@link EveAuthFn} or an ordered array walked by {@link routeAuth}.
   * The first entry returning an {@link EveAuthResult} wins; `null` / `undefined` skips to
   * the next; exhaustion (including the empty array) rejects with 401. Include `none()` last for anonymous traffic.
   * Ordinary authenticators grant no tool-replacement permission; return `allowToolStubs: true`
   * from an eve-channel callback to grant it for that request. Return `allowAgentInfo` to
   * override who reads `GET /eve/v1/info`.
   */
  readonly auth: EveAuthFn | readonly EveAuthFn[];
  /**
   * Conversation audience classification, fixed when the session is created.
   *
   * By default, `user`, `service`, and `runtime` principals are `private`.
   * Anonymous callers and every other principal type are `unknown`, which
   * trace consumers treat as non-public.
   *
   * Pass a constant audience, or a function receiving the authenticated
   * principal, channel, and deployment environment. Continuation
   * turns from a different caller do not reclassify an existing session.
   */
  readonly audience?:
    | ChannelAudience
    | ((input: Omit<AudienceContext<undefined>, "state">) => ChannelAudience);
  /**
   * The trusted-forwarders policy: which transport-authenticated callers may
   * assert a forwarded principal, callback-marked public trace audience, or
   * remote parent lineage. The predicate receives the *verified* route-auth
   * principal of the forwarder and must match it precisely (for example
   * `(forwarder) => forwarder.subject === vercelSubject({ teamSlug, projectName })`).
   * A permissive predicate lets any authenticated forwarder assert any principal,
   * public trace audience, or remote lineage.
   *
   * The second argument carries what the forwarder asserts. `assertion.principal`
   * holds the stamped `current` and `initiator` contexts the forwarder asserts,
   * so a receiver can limit a forwarder to the identities it may speak for, such as
   * one authenticator and issuer. `initiator` takes effect only on session
   * creation; on continuation it is the asserted value, not the session's pinned
   * initiator. `assertion.principal` is absent when the predicate decides remote
   * parent lineage for a request that forwards no principal.
   *
   * When a trusted forwarder's assertion is accepted on session creation, the
   * forwarded principal replaces `session.auth.current` and
   * `session.auth.initiator`. On continuation, only `session.auth.current`
   * changes; the initiator remains pinned to the session's creator. The
   * forwarder is recorded on accepted contexts as the `eve:forwarded-by`
   * attribute. An accepted public audience is evaluated by this deployment's
   * trace policies; the default records model and tool content. Omit the option
   * to reject forwarded principals with 403 and ignore forwarded audience and
   * remote lineage.
   */
  readonly trustedForwarders?: TrustedForwarders;
  /**
   * Admits callers to sessions they are not members of. A session's members are the principals
   * recorded when it was created (the route-auth caller, the principal `onMessage` chose, and
   * any forwarded principal from a trusted forwarder). Every session route (stream, send, answer,
   * prepare, cancel, compact, clear, end, and stubs) admits members, `localDev()` callers, and
   * the deployment's own `vercelOidc()` `runtime` principal, and answers anyone else the way it
   * answers a session that doesn't exist. Omit the option to admit no one else.
   */
  readonly sessionAccess?: EveSessionAccess;
  /**
   * Attachment policy for inbound file parts. Omit for the framework default (25 MB cap, all media
   * types); `"disabled"` rejects every attachment; a partial config is merged onto the default. Violations in the
   * request reject with 413 (too large) or 415 (bad type). eve also checks every file it stages, including URLs, on
   * its final bytes and verified media type; a file that breaks the policy there reaches the model as a note.
   */
  readonly uploadPolicy?: UploadPolicyInput;
  /**
   * Loads a file part whose `data` is a URL, such as a browser upload that went
   * to your own storage first. The bytes then skip the request body limit and
   * the workflow start payload, and load inside the workflow step.
   *
   * Return bytes or `{ bytes, mediaType?, filename? }` to stage the file, or
   * `null` when the URL is not yours: eve then downloads a public `https:` URL
   * itself. Fetched bytes must pass {@link uploadPolicy}.
   */
  readonly fetchFile?: FetchFileFunction;
  /**
   * Browser CORS policy for the eve HTTP routes. Omit or pass `false` to leave
   * CORS untouched, pass `true` for fully permissive CORS, or pass an options
   * object to narrow the policy.
   */
  readonly cors?: ChannelCors;
  /** Policy for follow-up messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /**
   * Pre-dispatch hook for inbound eve HTTP messages. Runs after route auth and body
   * parsing, before runtime dispatch. Message-free creation skips this hook and
   * parks before session initialization. The first message supplies auth and context
   * for initialization and its first turn. Throw an `HttpError` from `eve/channels/auth`,
   * such as `TooManyRequestsError`, to refuse the message with that error's response;
   * any other thrown error answers `500`.
   */
  readonly onMessage?: (
    ctx: EveMessageContext,
    message: MessageContent,
  ) => EveMessageResultOrPromise;
  /**
   * Runtime stream-event handlers for the default eve HTTP channel. Handlers receive
   * the event data, {@link EveEventContext}, and `SessionContext` (the same shape as custom channels).
   */
  readonly events?: EveChannelEvents;
}

/**
 * Concrete return type of {@link eveChannel}. Named so consumers can default-export an
 * `eveChannel(...)` call under `declaration: true` without TypeScript falling back to an
 * internal path for `Channel`.
 */
export interface EveChannel extends Channel {}
