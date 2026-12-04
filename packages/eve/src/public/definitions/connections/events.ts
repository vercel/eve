import type { Session } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ChannelSubscriptionsDefinition } from "#shared/channel-subscriptions.js";
import type { WebhookHandleFn, WebhookMethod, WebhookVerifyFn } from "#shared/webhook-events.js";

/** Framework-owned origin captured when the authorized caller subscribes. */
export interface ConnectionEventOrigin {
  readonly sessionId: string;
  readonly connectionName: string;
  readonly subscriptionId: string;
}

/**
 * Context passed to every {@link ConnectionEvents} callback: the subscription's origin, the
 * subscriber's auth, and `attachSession` for sending into the originating session. Use `deliveryId`
 * to deduplicate side effects, since callbacks can run more than once.
 */
export interface ConnectionEventContext {
  readonly origin: ConnectionEventOrigin;
  readonly deliveryId: string;
  /** The subscription creator's authenticated session identity. */
  readonly auth: SessionAuthContext | null;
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

interface ConnectionWebhooksBase {
  /** HTTP methods accepted by the receiver. Defaults to `["POST"]`. */
  readonly methods?: readonly WebhookMethod[];
  /** Processes each verified occurrence inside a durable workflow step. */
  readonly handle: WebhookHandleFn;
  /**
   * Optional local subscription catalog and per-subscriber handler. When present, `eve__search`
   * and `eve__subscribe` expose these events under the connection's name and `handle` receives
   * `emit`.
   */
  readonly subscriptions?: ChannelSubscriptionsDefinition;
}

/**
 * Opts a static root-agent MCP or OpenAPI connection into receiving webhooks at
 * `/eve/v1/hooks/<connectionName>` through eve's durable webhook ingress.
 *
 * Supply either `verify` (for direct provider webhook verification) or `trigger: "connect"` with
 * `parse` (for Vercel Connect-forwarded triggers verified with same-environment Vercel OIDC and
 * emitted into `vercel-connect-manifest.json`).
 */
export type ConnectionWebhooks = ConnectionWebhooksBase &
  (
    | {
        readonly trigger?: never;
        readonly parse?: never;
        /** Verifies the incoming HTTP request synchronously over raw bytes. */
        readonly verify: WebhookVerifyFn;
      }
    | {
        /**
         * Verifies forwarded Vercel Connect triggers with same-environment Vercel OIDC before
         * running `parse`, and emits `/eve/v1/hooks/<connectionName>` in the external-resources
         * snapshot. Requires a static `connect(...)` `auth` provider on the connection.
         */
        readonly trigger: "connect";
        readonly verify?: never;
        /** Parses the verified Connect-forwarded provider request into one or more occurrences. */
        readonly parse: WebhookVerifyFn;
      }
  );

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
