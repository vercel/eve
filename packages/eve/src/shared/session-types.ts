import type { TurnPolicy } from "#protocol/turn-mode.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { SessionInboxAddress } from "#shared/session-inbox-address.js";
import type { ForwardedTraceAssertion, InstrumentationDecision } from "#shared/trace-policy.js";

export interface RemoteAgentBinding {
  readonly forwardPrincipal?: boolean;
  readonly name: string;
  readonly resolverId?: string;
  readonly dynamicBinding?: JsonValue;
  readonly url: string;
  readonly earlierProtocol?: number;
}

/**
 * Identifies one turn within a session.
 *
 * `id` is the stable, unique turn identifier. `sequence` is the turn's
 * zero-based position in the session's turn order (the first turn is `0`).
 */
export interface SessionTurn {
  readonly id: string;
  readonly sequence: number;
}

/**
 * Lineage metadata for the eve parent execution that delegated this session.
 *
 * `sessionId` and `turn` describe the **immediate** parent that dispatched
 * this child. `rootSessionId` denormalizes the top of the dispatch chain so
 * descendants identify the user-facing session without walking up
 * parent-by-parent. Always populated at dispatch: a first-level child sets it
 * to the top session's id (its immediate parent), and deeper descendants
 * inherit the same root.
 */
export interface SessionParent {
  /**
   * Parent runtime-action tool call id that created this child session.
   */
  readonly callId: string;
  readonly rootSessionId: string;
  readonly sessionId: string;
  readonly turn: SessionTurn;
}

export type SessionTraceRoot =
  | { readonly kind: "own" }
  | { readonly kind: "inherited"; readonly sessionId: string };

export interface SessionTraceSeed {
  readonly decision?: InstrumentationDecision;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly traceId: string;
}

export interface ChannelDeliveryMetadata {
  readonly acceptedDeploymentId?: string;
  readonly channelKind: string;
  readonly channelName: string;
  readonly deliveryId: string;
  readonly hook?: string;
  readonly requestId?: string;
  readonly requestTraceContext?: SessionTraceSeed;
}

/**
 * Authenticated caller principal attached to a request.
 *
 * Route-level auth strategies (JWT, OIDC, HTTP Basic, etc.) produce this
 * and pass it to the runtime on `RunInput.auth` and
 * `DeliverInput.auth`.
 */
export interface SessionAuthContext {
  readonly attributes: Readonly<Record<string, string | readonly string[]>>;
  readonly authenticator: string;
  readonly issuer?: string;
  readonly principalId: string;
  readonly principalType: string;
  /**
   * Admission-only discriminator a channel sets so that deliveries with the same
   * principal but a different scope never share a turn or a batch. Never recorded
   * as the caller.
   */
  readonly scope?: string;
  readonly subject?: string;
}

export interface RelayRoute {
  readonly childContinuationToken: string;
  readonly childSessionInbox?: SessionInboxAddress;
  readonly inputSource?: string;
  readonly remote?: RemoteAgentBinding & {
    readonly sessionId: string;
  };
}

export interface SessionCallback {
  readonly callId: string;
  readonly subagentName: string;
  readonly token: string;
  readonly url: string;
}

export interface SessionCapabilities {
  readonly requestInput?: boolean;
}

export interface ExternalInvocation {
  readonly continuationToken: string;
  readonly ownerKey: string;
}

/**
 * Options every server-side message send accepts: `Session.send()`,
 * `from(address).send()`, `to(channel, target).send()`, and the input a
 * channel's `receive()` hook gets.
 */
export interface SessionSendOptions {
  /** Who the session runs as. */
  readonly auth: SessionAuthContext | null;
  /** Strings added as user messages before the message, kept in session history. */
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message and its `context`. */
  readonly history?: readonly SessionHistoryMessage[];
  /**
   * Stable delivery identity. Deduplicated within the receiving session's recent-key window, which
   * every sender to that session shares, so make it unique across senders, for example by
   * prefixing the source. A threadless Slack target also derives its session from it.
   */
  readonly idempotencyKey?: string;
  /** JSON Schema for a structured final answer. */
  readonly outputSchema?: JsonObject;
  /** Workflow run title for a session this send starts. Defaults to one derived from the message. */
  readonly title?: string;
  /**
   * How the message treats a running turn. `{ mode: "steer", principal }` also decides what it
   * does to a turn that runs as someone else. Replaces the channel's `turnPolicy` as a whole.
   */
  readonly turnPolicy?: TurnPolicy;
}
