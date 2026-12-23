import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { Delivery, TurnDeliveryFields } from "#shared/delivery.js";
import type { Answer, StrictAnswers } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext, SessionSendOptions } from "#shared/session-types.js";
import type {
  ActiveTurnSnapshot,
  ActiveTurnTaskSummary,
  ActiveTurnWaitKind,
} from "#shared/active-turn.js";

export type { ActiveTurnSnapshot, ActiveTurnTaskSummary, ActiveTurnWaitKind };

/** Settings for opening client stream connections and retrying bounded reads. */
export interface ReconnectOptions {
  /** Initial delay before retrying a connection open, in milliseconds (default: 250). */
  readonly baseDelayMs?: number;

  /**
   * Maximum time in milliseconds to wait for HTTP response headers when opening a
   * stream connection before aborting and retrying that attempt.
   */
  readonly headersTimeoutMs?: number;

  /**
   * Maximum attempts to open each HTTP connection (default: 12). Also bounds consecutive
   * transport failures for `follow: false`; following reads reconnect until stopped.
   */
  readonly maxAttempts?: number;

  /**
   * Maximum consecutive stream disconnects without forward progress before failing a
   * following stream read. Omit for unlimited reconnects on following reads.
   */
  readonly maxConsecutiveDisconnects?: number;

  /** Maximum delay between connection-open retries, in milliseconds (default: 5000). */
  readonly maxDelayMs?: number;

  /**
   * HTTP response statuses to retry; replaces the default list
   * (404, 409, 425, 500, 502, 503, 504).
   */
  readonly retryableStatuses?: readonly number[];
}

/** Who sends a control, so the delivery it arrives as names them. */
export interface SessionControlOptions {
  readonly auth?: SessionAuthContext | null;
}

/** Options common to session readers on the client and server. */
export interface SessionStreamOptions {
  /**
   * Zero-based durable line position, matching `event.meta.position.line`,
   * not an event count. One line may contain several events. Negative values
   * count back from the tail (`-1` starts at the latest line). Defaults to `0`.
   */
  readonly startIndex?: number;
  /** Follow new lines (default), or stop at the durable tail observed on open. */
  readonly follow?: boolean;
  /** Stops the read and releases its stream reader. */
  readonly signal?: AbortSignal;
  /** Client-only reconnection policy; server-side readers do not reconnect. */
  readonly reconnect?: false | ReconnectOptions;
}

/** A read-only session handle. Attaching it performs no I/O and grants no command authority. */
export interface SessionReader {
  readonly id: string;
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
}

/** Options accepted by session turn-sending APIs. */
export interface SessionSendTurnOptions extends TurnDeliveryFields {}

export interface SessionRespondTurnOptions {
  readonly outputSchema?: JsonObject;
}

export interface SessionCancelOptions {
  readonly turnId?: string | null;
}

/** Capability to open a read-only stream handle for a descendant subagent session. */
export interface SubagentReadable {
  /**
   * Returns a read-only reader for a descendant child session identified by a `child.opened` event
   * or its session ID. Opening the stream verifies that the target belongs to this session's
   * descendant lineage.
   */
  agent(target: { readonly data: { readonly sessionId: string } } | string): ChildSessionReader;
}

/** Read-only handle for a descendant child session, supporting nested subagent traversal. */
export interface ChildSessionReader extends SessionReader, SubagentReadable {}

export interface SessionHandle extends SessionReader {
  send(message: MessageContent, options?: SessionSendTurnOptions): Promise<Delivery>;
  respond(answers: readonly Answer[], options?: SessionRespondTurnOptions): Promise<Delivery>;
  cancel(options?: SessionCancelOptions): Promise<Delivery>;
  clear(): Promise<Delivery>;
  compact(): Promise<Delivery>;
  end(): Promise<Delivery>;
}

/** Options for answering pending input requests through a fixed session handle. */
export interface SessionRespondOptions {
  /** Stable delivery identity, deduplicated within this session's recent-key window. */
  readonly idempotencyKey?: string;
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly outputSchema?: JsonObject;
}

/** Options for `Session.reply()`: who sent the reply, and its delivery identity. */
export type SessionReplyOptions = Pick<SessionSendOptions, "auth" | "idempotencyKey">;

/** Immutable-ID handle for one exact durable session. */
export interface Session extends SessionReader, SubagentReadable {
  /**
   * Sends a user message, or passes `undefined` with a non-empty `options.context` array for a
   * context-only delivery that queues behind open approvals without steering them and opens a turn
   * when idle.
   */
  send(message: MessageContent | undefined, options: SessionSendOptions): Promise<Delivery>;
  /**
   * Posts `text` as the agent's reply without calling the model. It runs as its own turn once the
   * session is idle: the session's channel delivers it like a model reply, and later turns see it
   * in history. Its delivery records `reply: true`, so hooks and channels can tell it from a
   * person's message. Throws `SessionNotActiveError` when the session is not active.
   */
  reply(text: string, options: SessionReplyOptions): Promise<Delivery>;
  respond<const TAnswers extends readonly Answer[]>(
    answers: StrictAnswers<TAnswers>,
    options: SessionRespondOptions,
  ): Promise<Delivery>;
  cancel(options?: SessionControlOptions & { readonly turnId?: string | null }): Promise<Delivery>;
  /** Prepares an idle session on the deployment accepting this request, without a model turn. */
  prewarm(): Promise<PrewarmSessionResult>;
  clear(options?: SessionControlOptions): Promise<Delivery>;
  compact(options?: SessionControlOptions): Promise<Delivery>;
  /** Retires this session without creating a replacement or changing this handle's ID. */
  end(options?: SessionControlOptions & { readonly reason?: string }): Promise<Delivery>;
  /**
   * Appends a session-scoped app-defined custom data event to this session's stream. Throws
   * `SessionNotActiveError` when the session is not active.
   */
  emitData(kind: string, value: JsonValue, options?: Pick<EmitDataOptions, "id">): Promise<void>;
  /**
   * Reads a token-free snapshot of the session's active turn state without waking or mutating
   * the session.
   */
  getTurnState(): Promise<ActiveTurnSnapshot>;
  /**
   * Opens the recorded stream. Following it throws `SessionStrandedError`
   * while its owner is stranded; `follow: false` reads recorded history up to
   * the current tail without inspecting or changing the session.
   */
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
}
