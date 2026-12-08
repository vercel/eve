import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import type { Session } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { EmitChannelEventFn } from "#shared/channel-subscriptions.js";
import type { JsonObject } from "#shared/json.js";

/** HTTP method accepted by a durable webhook receiver. */
export type WebhookMethod = "POST" | "GET";

/**
 * One verified inbound webhook occurrence produced by a webhook receiver's `verify` or `parse`
 * callback and handed to its durable `handle` callback.
 */
export interface EventOccurrence {
  /** Stable provider delivery or event identifier used for deduplication and idempotency keys. */
  readonly id: string;
  /** Provider event name, such as `invoice.payment_failed` or `jira:issue_created`. */
  readonly name: string;
  /** JSON-serializable event payload. */
  readonly data: JsonObject;
  /** Optional ISO-8601 timestamp supplied by the provider. */
  readonly timestamp?: string;
  /**
   * Optional verified principal derived after cryptographic verification. When omitted, `handle`
   * receives `appAuth`.
   */
  readonly auth?: SessionAuthContext | null;
}

/** Request metadata passed to a webhook receiver's synchronous `verify` or `parse` callback. */
export interface VerifyWebhookContext {
  /** Logical channel or connection name derived from its file path. */
  readonly sourceName: string;
  /** Public receiver path, including any configured route prefix. */
  readonly path: string;
  /** Best-effort client IP reported by the host, or `null` when unavailable. */
  readonly requestIp: string | null;
}

/**
 * Result returned by a webhook receiver's synchronous `verify` or `parse` callback:
 *
 * - `{ ok: true, occurrence }` or `{ ok: true, occurrences }`: accepts one or more verified
 *   occurrences and enqueues them atomically for durable dispatch.
 * - `{ ok: true, respond }`: returns `respond` directly (for verification challenges or ignored
 *   events) without starting durable work.
 * - `{ ok: false, status? }`: rejects the request with `status` (defaults to `401`).
 */
export type VerifyWebhookResult =
  | { readonly ok: true; readonly occurrence: EventOccurrence }
  | { readonly ok: true; readonly occurrences: readonly EventOccurrence[] }
  | { readonly ok: true; readonly respond: Response }
  | { readonly ok: false; readonly status?: 400 | 401 | 403 };

/** Verifies an incoming webhook HTTP request synchronously over raw bytes. */
export type WebhookVerifyFn = (
  request: Request,
  ctx: VerifyWebhookContext,
) => VerifyWebhookResult | PromiseLike<VerifyWebhookResult>;

/**
 * Context passed to a durable webhook `handle` callback. Sends through `to` and `attachSession`
 * default their `idempotencyKey` from the source, `occurrence.id`, target, and call index.
 */
export interface WebhookHandleContext {
  /** Logical channel or connection name that received the webhook. */
  readonly sourceName: string;
  /** The verified webhook occurrence being processed. */
  readonly occurrence: EventOccurrence;
  /** Verified principal returned on the occurrence, falling back to `appAuth`. */
  readonly auth: SessionAuthContext | null;
  /** Framework-built service principal representing this webhook source. */
  readonly appAuth: SessionAuthContext;
  /** Selects a proactive target on an authored channel. */
  readonly to: CrossChannelToFn;
  /** Attaches to an existing session; never creates a replacement session. */
  readonly attachSession: (sessionId: string) => Session;
  /**
   * Emits a scoped occurrence to matching `eve__subscribe` subscribers on this source. Present
   * when the channel or connection declares local subscriptions.
   */
  readonly emit?: EmitChannelEventFn;
}

/** Processes one verified webhook occurrence inside a durable workflow step. */
export type WebhookHandleFn = (ctx: WebhookHandleContext) => void | PromiseLike<void>;
