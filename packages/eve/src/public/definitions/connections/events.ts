import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import type { Session } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";

/** HTTP method a static connection webhook receiver accepts. */
export type ConnectionEventMethod = "POST" | "GET";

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
 * One webhook event delivered to a connection's `onEvent` callback.
 */
export interface ConnectionEvent {
  readonly eventId: string;
  readonly name: string;
  readonly timestamp: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly cursor: string | null;
}

/**
 * One verified inbound event returned from a static connection webhook's `verify` callback.
 */
export interface InboundConnectionEvent {
  /** Stable provider delivery identifier used to deduplicate sends and side effects. */
  readonly deliveryId: string;
  /** Provider event name, such as `invoice.payment_failed` or `jira:issue_created`. */
  readonly name: string;
  /** Structured event payload passed to `onEvent` as `event.data`. */
  readonly data: Readonly<Record<string, unknown>>;
  /** Optional provider event identifier; defaults to `deliveryId`. */
  readonly eventId?: string;
  /** Optional ISO-8601 event timestamp; defaults to the time the receiver accepted the delivery. */
  readonly timestamp?: string;
  /**
   * Optional verified principal derived by `verify` after cryptographic verification. When
   * omitted, `onEvent` receives `appAuth`.
   */
  readonly auth?: SessionAuthContext | null;
}

/**
 * Result returned by a static connection webhook's `verify` callback:
 *
 * - `{ ok: true, delivery }` or `{ ok: true, deliveries }`: accepts one or more verified events
 *   and enqueues a durable delivery for each.
 * - `{ ok: true, respond }`: returns `respond` directly (for verification challenges or ignored
 *   events) without starting durable work.
 * - `{ ok: false, status? }`: rejects the request with `status` (defaults to `401`).
 */
export type VerifyConnectionEventResult =
  | { readonly ok: true; readonly delivery: InboundConnectionEvent }
  | { readonly ok: true; readonly deliveries: readonly InboundConnectionEvent[] }
  | { readonly ok: true; readonly respond: Response }
  | { readonly ok: false; readonly status?: 400 | 401 | 403 };

/** Request metadata handed to a static connection webhook's `verify` callback. */
export interface VerifyConnectionEventContext {
  /** Logical connection name derived from its file path under `agent/connections/`. */
  readonly connectionName: string;
  /** Public receiver path registered for this connection, including any configured route prefix. */
  readonly path: string;
  /** Best-effort client IP reported by the host, or `null` when unavailable. */
  readonly requestIp: string | null;
}

/**
 * Context passed to a {@link StaticConnectionEvents} `onEvent` callback. Sends through `to` and
 * `attachSession` default their `idempotencyKey` from the connection and `deliveryId`; use
 * `deliveryId` directly to deduplicate other side effects, since callbacks can run more than once.
 */
export interface StaticConnectionEventContext {
  /** Logical connection name derived from its file path under `agent/connections/`. */
  readonly connectionName: string;
  readonly deliveryId: string;
  /** Verified principal returned by `verify`, falling back to `appAuth`. */
  readonly auth: SessionAuthContext | null;
  /** Framework-built service principal representing this connection. */
  readonly appAuth: SessionAuthContext;
  /** Selects a proactive target on an authored channel. */
  readonly to: CrossChannelToFn;
  /** Attaches to an existing session; never creates a replacement session. */
  readonly attachSession: (sessionId: string) => Session;
}

/**
 * Opts a static root-agent connection into receiving service webhooks at
 * `/eve/v1/hooks/<connectionName>`. `verify` runs synchronously on the HTTP route; each verified
 * delivery runs `onEvent` in a durable workflow step.
 */
export interface StaticConnectionEvents {
  /** HTTP methods accepted by the receiver. Defaults to `["POST"]`. */
  readonly methods?: readonly ConnectionEventMethod[];
  /**
   * Verifies the incoming request over raw bytes and parses one or more events, or returns a
   * handshake/challenge `Response`.
   */
  readonly verify: (
    request: Request,
    ctx: VerifyConnectionEventContext,
  ) => VerifyConnectionEventResult | PromiseLike<VerifyConnectionEventResult>;
  /** Called durably for each verified delivery returned by `verify`. */
  readonly onEvent: (
    input: StaticConnectionEventContext & {
      readonly event: ConnectionEvent;
    },
  ) => void | PromiseLike<void>;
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
