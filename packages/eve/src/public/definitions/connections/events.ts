import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import type { Session } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";

/** Framework-owned origin captured when the authorized caller subscribes. */
export interface ConnectionEventOrigin {
  readonly sessionId: string;
  readonly connectionName: string;
  readonly subscriptionId: string;
}

/**
 * Context passed to every {@link ConnectionEvents} callback: the subscription's origin, the
 * subscriber's auth, `to` for handing work to an authored channel, and `attachSession` for
 * sending into an existing session. Sends through `to` and `attachSession` default their
 * `idempotencyKey` from the connection and `deliveryId`; use `deliveryId` directly to deduplicate
 * other side effects, since callbacks can run more than once.
 */
export interface ConnectionEventContext {
  readonly origin: ConnectionEventOrigin;
  readonly deliveryId: string;
  /** The subscription creator's authenticated session identity. */
  readonly auth: SessionAuthContext | null;
  /** Selects a proactive target on an authored channel. */
  readonly to: CrossChannelToFn;
  /** Attaches to an existing session; never creates a replacement session. */
  readonly attachSession: (sessionId: string) => Session;
}

/**
 * One webhook event delivered by an upstream MCP server to {@link ConnectionEvents} `onEvent`.
 */
export interface ConnectionEvent {
  readonly eventId: string;
  readonly name: string;
  readonly timestamp: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly cursor: string | null;
}

/** Opts a static Connect-backed MCP connection into managed webhook events. */
export interface ConnectionEvents {
  /** Called durably after verification and subscription binding checks. */
  readonly onEvent: (
    input: ConnectionEventContext & {
      readonly event: ConnectionEvent;
    },
  ) => void | PromiseLike<void>;
  /** The upstream server could not deliver a contiguous event stream. */
  readonly onGap?: (
    input: ConnectionEventContext & {
      readonly cursor: string | null;
      readonly truncated?: true;
    },
  ) => void | PromiseLike<void>;
  /** The upstream subscription ended; no model turn starts automatically. */
  readonly onTerminated?: (
    input: ConnectionEventContext & {
      readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
    },
  ) => void | PromiseLike<void>;
}
