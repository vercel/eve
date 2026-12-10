import type { JsonValue } from "#shared/json.js";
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
