import type { Delivery } from "#shared/delivery.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import type { MessageContent } from "#shared/message-content.js";
import type {
  PrepareSend,
  ReplaceSessionOptions,
  SessionStoreCallbacks,
  SessionStoreInit,
  SessionStoreSnapshot,
  SessionStoreStatus,
} from "#client/session-store.js";
import type { ClientSession } from "#client/session.js";
import type {
  ClientAuth,
  ClientCredentialsPolicy,
  ClientRedirectPolicy,
  ClientSessionState,
  HeadersValue,
  RespondTurnOptions,
  SendTurnOptions,
  SessionSnapshot,
} from "#client/types.js";

export type { PrepareSend, ReplaceSessionOptions, SessionSnapshot };

/**
 * Outstanding work this binding has observed or still owes. Failures are reported separately in
 * `error`.
 *
 * - `"idle"`: no command, answer, or followed receipt is pending, and the last observed view is
 *   idle. A turn waiting only on a person can still be open; read `activeTurn(view)`.
 * - `"resuming"`: catching up on an attached session; submission is disabled.
 * - `"busy"`: a send, answer, or control command is pending, a followed receipt has not settled,
 *   or the session has running or queued work.
 *
 * After `followWhile` closes the stream, `status` reflects the last observed view, not the
 * current server state.
 */
export type EveAgentStatus = SessionStoreStatus;

/**
 * Point-in-time projected state for an eve agent session: the conversation (`messages`,
 * `agents`, `view`), `error`, `events`, `session`, and `status`.
 */
export type EveAgentSnapshot<TData extends AppDataMap = AppDataMap> = SessionStoreSnapshot<TData>;

/**
 * Options shared by every eve framework binding.
 */
export interface EveAgentBindingOptions<
  TData extends AppDataMap = AppDataMap,
> extends SessionStoreCallbacks<TData> {
  /**
   * Selects a named route on the current origin. The host must mount it, for
   * example with `withEve({ agents })` or from an `agents/` workspace.
   * `agent: "support"` targets `/eve/support/v1/...`. Do not combine with `baseUrl`.
   */
  readonly agent?: string;
  /** Authentication configuration; a function value is resolved per request. */
  readonly auth?: ClientAuth;
  /** Custom headers; a function value is resolved per request. */
  readonly headers?: HeadersValue;
  /** Fetch credentials mode for agent requests, including stream reconnects. */
  readonly credentials?: ClientCredentialsPolicy;
  /** Redirect policy for agent requests, including stream reconnects. Defaults to `"error"`. */
  readonly redirect?: ClientRedirectPolicy;
  /** Stable operation identifier for idempotent session creation on authenticated requests. */
  readonly operationId?: string;
  /**
   * Base URL for eve client requests. Do not combine with `agent`.
   * Defaults to same-origin eve routes such as `/eve/v1/...`.
   *
   * @default ""
   */
  readonly baseUrl?: string;
  /** Custom fetch implementation for HTTP requests and streams. Defaults to `globalThis.fetch`. */
  readonly fetch?: typeof fetch;
  /** Ordered prefix of the session stream used to rehydrate projected state. */
  readonly initialEvents?: readonly SessionStreamEvent[];
  /** Seed session identity and stream cursor for resuming a prior conversation. */
  readonly initialSession?: ClientSessionState;
  /**
   * Project submitted user messages before eve confirms them with a
   * `delivery.consumed` fact. Such a message shows in `messages` only;
   * `events` remains the authoritative eve stream.
   *
   * @default true
   */
  readonly optimistic?: boolean;
  /** Recursively observe recorded children, or select relationships with a predicate, within store safety limits. @default false */
  readonly followAgents?: SessionStoreInit["followAgents"];
  /** Keep following while the committed view matches; local obligations take priority. @default () => true */
  readonly followWhile?: (view: SessionStoreSnapshot["view"]) => boolean;
  /** Create a session or prepare its existing idle owner on mount and after `newSession()`. @default false */
  readonly prewarm?: boolean;
  /** Replay the attached durable session after mount. Requires `initialSession` or `session`. @default false */
  readonly resume?: boolean;
  /** Externally owned {@link ClientSession} to bind instead of creating one. */
  readonly session?: ClientSession;
}

/**
 * Commands exposed by every eve framework binding.
 */
export interface EveAgentCommands {
  /**
   * Requests durable cancellation of the active turn while continuing to receive its events.
   * Offer it while `activeTurn(view)` returns a turn, including one waiting on a person.
   */
  readonly cancel: () => Promise<Delivery>;
  /** Follow a same-session delivery receipt from this or another store until settlement. */
  readonly follow: (receipt: Pick<Delivery, "sessionId" | "deliveryId">) => void;
  /** Resolves at the durable tail; subsequent following obeys `followWhile`. */
  readonly resume: () => Promise<void>;
  /** Creates the session without starting its first turn. */
  readonly prewarm: () => Promise<void>;
  /** Clears local state and starts a new session. */
  readonly newSession: () => void;
  /**
   * Atomically replaces the bound session in place without remounting the component.
   * Stops any local stream, hydrates `snapshot`, and optionally resumes from its cursor.
   */
  readonly replaceSession: (
    snapshot: SessionSnapshot,
    options?: ReplaceSessionOptions,
  ) => Promise<void>;
  /** Retires the server-side session; call newSession() to prepare a fresh conversation. */
  readonly end: () => Promise<Delivery>;
  readonly clear: () => Promise<Delivery>;
  readonly compact: () => Promise<Delivery>;
  /** Submits a message and resolves on acceptance, not execution. */
  readonly send: <TOutput = unknown>(
    message: MessageContent,
    options?: SendTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
  /** Submits answers to open interactions and resolves on acceptance, not execution. */
  readonly respond: <TOutput = unknown>(
    answers: Parameters<ClientSession["respond"]>[0],
    options?: RespondTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
}
