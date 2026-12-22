import type { Delivery } from "#shared/delivery.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import { onMount } from "svelte";
import { createSubscriber } from "svelte/reactivity";
import type { MessageContent } from "#shared/message-content.js";

import {
  attachSessionStore,
  detachSessionStore,
  SessionStore,
  type ReplaceSessionOptions,
  type SessionStoreCallbacks,
  type SessionStoreInit,
  type SessionStoreSnapshot,
  type SessionStoreStatus,
  type PrepareSend,
} from "#client/session-store.js";
import { resolveEveAgentBaseUrl } from "#client/agent-base-url.js";
import type { ClientSession } from "#client/session.js";
import type {
  ClientAuth,
  ClientCredentialsPolicy,
  ClientRedirectPolicy,
  HeadersValue,
  RespondTurnOptions,
  SendTurnOptions,
  SessionSnapshot,
  ClientSessionState,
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
export type UseEveAgentStatus = SessionStoreStatus;

/**
 * Immutable point-in-time view of an eve agent session: the conversation (`messages`,
 * `agents`, `view`), the last `error`, the raw `events` stream, the
 * `session` cursor, and `status`.
 * `useEveAgent` passes this snapshot to the `onFinish` callback.
 */
export type UseEveAgentSnapshot<TData extends AppDataMap = AppDataMap> =
  SessionStoreSnapshot<TData>;

/**
 * Reactive return value from `useEveAgent`.
 *
 * The state properties are Svelte 5 rune-friendly getters. Read them from a
 * template, `$derived`, or `$effect` and Svelte will update when eve streams
 * new events.
 */
export interface UseEveAgentReturn<TData extends AppDataMap = AppDataMap> {
  /**
   * Request durable cancellation of the active turn while continuing to receive its events.
   * Offer it while `activeTurn(view)` returns a turn, including one waiting on a person.
   */
  readonly cancel: () => Promise<Delivery>;
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: SessionStoreSnapshot<TData>["messages"];
  readonly agents: SessionStoreSnapshot["agents"];
  /** Last transport-level error, or `undefined` when healthy. */
  readonly error: Error | undefined;
  readonly view: SessionStoreSnapshot["view"];
  /** Raw server events received during this session (authoritative stream). */
  readonly events: readonly SessionStreamEvent[];
  /** Follow a same-session delivery receipt until settlement. */
  readonly follow: (receipt: Pick<Delivery, "sessionId" | "deliveryId">) => void;
  /** Resolves at the durable tail; subsequent following obeys `followWhile`. */
  readonly resume: () => Promise<void>;
  /** Create the session without starting its first turn. */
  readonly prewarm: () => Promise<void>;
  /** Clear all state and start a new session. */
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
  /** Submits answers and resolves on acceptance, not execution. */
  readonly respond: <TOutput = unknown>(
    answers: Parameters<ClientSession["respond"]>[0],
    options?: RespondTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
  /** Current session identity and stream cursor. */
  readonly session: ClientSessionState | undefined;
  /**
   * Outstanding work: `"idle"`, `"resuming"` (catching up on an attached session), or `"busy"`.
   * Read `activeTurn(view)` for turn openness. Failures are reported separately in `error`.
   */
  readonly status: UseEveAgentStatus;
}

/**
 * Configuration for a Svelte eve agent session.
 *
 * Read once when `useEveAgent` creates its store; create a new binding to
 * change base URL or session. To rotate credentials or headers without
 * recreating the binding, pass function values to `auth` or `headers`, which
 * the client resolves before each HTTP request.
 */
export interface UseEveAgentOptions<
  TData extends AppDataMap = AppDataMap,
> extends SessionStoreCallbacks<TData> {
  /**
   * Selects a named route on the current origin. The host must mount it,
   * for example from an `agents/` workspace.
   * `agent: "support"` targets `/eve/support/v1/...`. Do not combine with `baseUrl`.
   */
  readonly agent?: string;
  /**
   * Credentials for the auto-created session. Pass function values to refresh
   * per request. Ignored when `session` is supplied.
   */
  readonly auth?: ClientAuth;
  /**
   * Custom headers for the auto-created session. Pass a function to resolve
   * fresh values per request. Ignored when `session` is supplied.
   */
  readonly headers?: HeadersValue;
  /** Fetch credentials mode for agent requests, including stream reconnects. */
  readonly credentials?: ClientCredentialsPolicy;
  /** Redirect policy for agent requests, including stream reconnects. Defaults to `"error"`. */
  readonly redirect?: ClientRedirectPolicy;
  /** Stable operation identifier for idempotent session creation on authenticated requests. */
  readonly operationId?: string;
  /**
   * Base URL for eve client requests. Do not combine with `agent`. Empty targets same-origin eve routes
   * such as `/eve/v1/...`; a same-origin prefix like `/api` routes through an
   * app-owned proxy; an absolute origin hits an eve server directly.
   *
   * @default ""
   */
  readonly baseUrl?: string;
  /**
   * Custom fetch implementation for HTTP requests and streams. Defaults to
   * `globalThis.fetch`. Ignored when `session` is supplied.
   */
  readonly fetch?: typeof fetch;
  /** Ordered prefix of the session stream used to rehydrate projected state. */
  readonly initialEvents?: readonly SessionStreamEvent[];
  /** Seed session identity and stream cursor for resuming a prior conversation. */
  readonly initialSession?: ClientSessionState;
  /**
   * Project submitted user messages before eve confirms them with a
   * `delivery.consumed` fact. Such a message shows in `messages` only;
   * `events` stays the authoritative eve stream.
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
  /** Replay the attached durable session after mount. Requires `initialSession` or `session`. */
  readonly resume?: boolean;
  /**
   * Pre-built client session to bind to. When omitted, the binding creates its
   * own session from `auth`, `headers`, and `baseUrl`.
   */
  readonly session?: ClientSession;
}

class SvelteEveAgent<TData extends AppDataMap = AppDataMap> implements UseEveAgentReturn<TData> {
  #snapshot: SessionStoreSnapshot<TData>;
  readonly #store: SessionStore<TData>;
  readonly #onCancelMountResume: () => void;
  readonly #subscribe: () => void;

  constructor(store: SessionStore<TData>, onCancelMountResume: () => void) {
    this.#store = store;
    this.#onCancelMountResume = onCancelMountResume;
    this.#snapshot = store.snapshot;
    this.#subscribe = createSubscriber((update) => {
      if (!("window" in globalThis)) return;

      const unsubscribe = store.subscribe(() => {
        this.#snapshot = store.snapshot;
        update();
      });

      return () => {
        unsubscribe();
      };
    });
  }

  get messages(): SessionStoreSnapshot<TData>["messages"] {
    this.#subscribe();
    return this.#snapshot.messages;
  }
  get agents(): SessionStoreSnapshot["agents"] {
    this.#subscribe();
    return this.#snapshot.agents;
  }

  get view(): SessionStoreSnapshot["view"] {
    this.#subscribe();
    return this.#snapshot.view;
  }

  get error(): Error | undefined {
    this.#subscribe();
    return this.#snapshot.error;
  }

  get events(): readonly SessionStreamEvent[] {
    this.#subscribe();
    return this.#snapshot.events;
  }

  get session(): ClientSessionState | undefined {
    this.#subscribe();
    return this.#snapshot.session;
  }

  get status(): UseEveAgentStatus {
    this.#subscribe();
    return this.#snapshot.status;
  }

  follow = (receipt: Pick<Delivery, "sessionId" | "deliveryId">): void => {
    this.#store.follow(receipt);
  };

  cancel = (): Promise<Delivery> => {
    return this.#store.cancel();
  };

  newSession = (): void => {
    this.#onCancelMountResume();
    this.#store.newSession();
  };
  replaceSession = (snapshot: SessionSnapshot, options?: ReplaceSessionOptions): Promise<void> => {
    const previous = this.#store.snapshot;
    const result = this.#store.replaceSession(snapshot, options);
    if (this.#store.snapshot !== previous) this.#onCancelMountResume();
    return result;
  };
  end = (): Promise<Delivery> => this.#store.end();
  clear = (): Promise<Delivery> => this.#store.clear();
  compact = (): Promise<Delivery> => this.#store.compact();

  prewarm = (): Promise<void> => {
    return this.#store.prewarm();
  };

  resume = (): Promise<void> => {
    return this.#store.resume();
  };

  respond = <TOutput = unknown>(
    answers: Parameters<ClientSession["respond"]>[0],
    options?: RespondTurnOptions<TOutput>,
  ): Promise<Delivery<TOutput>> => {
    return this.#store.send({ ...options, answers });
  };

  send = <TOutput = unknown>(
    message: MessageContent,
    options?: SendTurnOptions<TOutput>,
  ): Promise<Delivery<TOutput>> => {
    return this.#store.send({ ...options, message });
  };
}

/**
 * Svelte 5 binding that drives an eve session and projects its events into
 * rune-friendly reactive data.
 *
 * The conversation's `messages`, `agents`, and `view` are exposed
 * directly; derive anything else from `events`.
 * Configuration is read once; create a new binding to change base URL or session.
 */
export function useEveAgent<TData extends AppDataMap = AppDataMap>(
  options: UseEveAgentOptions<TData> = {},
): UseEveAgentReturn<TData> {
  if (options.resume && options.initialSession === undefined && options.session === undefined) {
    throw new Error("useEveAgent({ resume: true }) requires initialSession or session.");
  }
  const store = new SessionStore<TData>({
    auth: options.auth,
    credentials: options.credentials,
    headers: options.headers,
    redirect: options.redirect,
    operationId: options.operationId,
    baseUrl: resolveEveAgentBaseUrl({ agent: options.agent, baseUrl: options.baseUrl }),
    fetch: options.fetch,
    initialEvents: options.initialEvents,
    initialSession: options.initialSession,
    optimistic: options.optimistic,
    followAgents: options.followAgents,
    followWhile: (view) => options.followWhile?.(view) ?? true,
    prewarm: options.prewarm,
    session: options.session,
  });

  store.setCallbacks({
    onData: options.onData,
    onError: options.onError,
    onEvent: options.onEvent,
    onFinish: options.onFinish,
    onSessionChange: options.onSessionChange,
    prepareSend: options.prepareSend,
  });
  let mountResumeCancelled = false;
  if ("window" in globalThis)
    onMount(() => {
      attachSessionStore(store);
      if (options.resume && !mountResumeCancelled) void store.resume().catch(() => {});
      return () => detachSessionStore(store);
    });

  return new SvelteEveAgent<TData>(store, () => {
    mountResumeCancelled = true;
  });
}
