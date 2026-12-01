import { resolveEveAgentBaseUrl } from "#client/agent-base-url.js";
import {
  attachSessionStore,
  detachSessionStore,
  SessionStore,
  type PrepareSend,
  type SessionStoreCallbacks,
  type SessionStoreInit,
  type SessionStoreSnapshot,
  type SessionStoreStatus,
} from "#client/session-store.js";
import type { ClientSession } from "#client/session.js";
import type {
  ClientAuth,
  ClientSessionState,
  HeadersValue,
  RespondTurnOptions,
  SendTurnOptions,
} from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";

export type { PrepareSend };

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
 * Point-in-time projected state for an eve agent session: the conversation (`messages`, `agents`,
 * `view`), the last `error`, the raw `events` stream, the `session` cursor, and `status`.
 */
export type UseEveAgentSnapshot = SessionStoreSnapshot;

/**
 * Configuration for creating or binding an eve agent session.
 *
 * Session configuration (`agent`, `baseUrl`, `auth`, `headers`, `initialEvents`,
 * `initialSession`, `optimistic`, `followAgents`, `resume`, and `session`) is read once, when the
 * binding creates its store; remount (React) or create a new binding to point at a different
 * base URL or session. To rotate credentials or headers without remounting, pass function values
 * to `auth` or `headers`; the client resolves those before each request.
 *
 * Lifecycle callbacks (`onError`, `onEvent`, `onFinish`, `onSessionChange`, `prepareSend`),
 * `followWhile`, and `prewarm` refresh on every render.
 */
export interface UseEveAgentOptions extends SessionStoreCallbacks {
  /**
   * Named agent mounted by a framework integration such as `withEve({ agents })`.
   *
   * `agent: "support"` targets same-origin routes under
   * `/eve/support/v1/...`. Do not combine with `baseUrl`.
   */
  readonly agent?: string;
  /** Authentication configuration; a function value is resolved per request. */
  readonly auth?: ClientAuth;
  /** Custom headers; a function value is resolved per request. */
  readonly headers?: HeadersValue;
  /**
   * Base URL for eve client requests. Defaults to same-origin eve routes such as
   * `/eve/v1/...`; pass a same-origin prefix such as `/api` for an app-owned proxy, or an
   * absolute origin to talk to an eve server directly. Do not combine with `agent`.
   *
   * @default ""
   */
  readonly baseUrl?: string;
  /** Ordered prefix of the session stream used to rehydrate projected state. */
  readonly initialEvents?: readonly SessionStreamEvent[];
  /** Seed session identity and stream cursor for resuming a prior conversation. */
  readonly initialSession?: ClientSessionState;
  /**
   * Project submitted user messages before eve confirms them with a `delivery.consumed` fact.
   * Such a message shows in `messages` only; `events` remains the authoritative eve stream.
   *
   * @default true
   */
  readonly optimistic?: boolean;
  /** Recursively observe recorded children, or select relationships with a predicate, within store safety limits. @default false */
  readonly followAgents?: SessionStoreInit["followAgents"];
  /** Keep following while the committed view matches; local obligations always keep the stream open. @default () => true */
  readonly followWhile?: (view: SessionStoreSnapshot["view"]) => boolean;
  /**
   * Create a session or prepare its existing idle owner when true. Changes apply on the next
   * render: turning it on prepares the current session, and `newSession()` checks the latest
   * rendered value before preparing the next one. Turning it off keeps the existing session.
   *
   * @default false
   */
  readonly prewarm?: boolean;
  /**
   * Replay the attached durable session after mount and follow its in-flight turn, if any.
   * Requires `initialSession` or `session`.
   *
   * @default false
   */
  readonly resume?: boolean;
  /**
   * Externally owned {@link ClientSession} to bind instead of creating one; `newSession()`
   * reuses it rather than constructing a new one.
   */
  readonly session?: ClientSession;
}

/**
 * Commands every framework binding exposes beside the session snapshot.
 */
export interface EveAgentCommands {
  /**
   * Requests durable cancellation of the active turn while continuing to receive its events.
   * Offer it while `activeTurn(view)` returns a turn, including one waiting on a person.
   */
  readonly cancel: () => Promise<Delivery>;
  readonly clear: () => Promise<Delivery>;
  readonly compact: () => Promise<Delivery>;
  /** Retires the server-side session; call newSession() to prepare a fresh conversation. */
  readonly end: () => Promise<Delivery>;
  /** Follow a same-session delivery receipt from this or another store until settlement. */
  readonly follow: (receipt: Pick<Delivery, "sessionId" | "deliveryId">) => void;
  /** Resets the session: detaches any local stream and clears events and projected data. */
  readonly newSession: () => void;
  /** Creates the session without starting its first turn. */
  readonly prewarm: () => Promise<void>;
  /** Submits answers to open interactions and resolves on acceptance, not execution. */
  readonly respond: <TOutput = unknown>(
    answers: Parameters<ClientSession["respond"]>[0],
    options?: RespondTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
  /** Resolves at the durable tail; subsequent following obeys `followWhile`. */
  readonly resume: () => Promise<void>;
  /** Resolves on acceptance. Use `turnPolicy` to steer or queue during a running turn. */
  readonly send: <TOutput = unknown>(
    message: MessageContent,
    options?: SendTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
}

export interface EveAgentBindingHooks {
  readonly autoPrewarm?: boolean;
  readonly onNewSession?: () => void;
}

export interface SessionStoreBinding {
  readonly store: SessionStore;
  readonly commands: EveAgentCommands;
  snapshot: () => SessionStoreSnapshot;
  subscribe: (onChange: (snapshot: SessionStoreSnapshot) => void) => () => void;
  sync(options: UseEveAgentOptions): void;
  attach(): void;
  detach(): void;
  mount(options?: { readonly defer?: boolean }): () => void;
  prewarmOnMount(options: { readonly defer: boolean }): () => void;
}

export function createSessionStoreBinding(
  options: UseEveAgentOptions,
  hooks: EveAgentBindingHooks = {},
): SessionStoreBinding {
  return new EveAgentBinding(options, hooks);
}

class EveAgentBinding implements SessionStoreBinding {
  readonly store: SessionStore;
  readonly commands: EveAgentCommands;
  readonly #listeners = new Set<() => void>();
  #options: UseEveAgentOptions;
  #mounted = false;
  #resuming: boolean;
  #resumingSnapshot?: { source: SessionStoreSnapshot; value: SessionStoreSnapshot };
  #attachTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: UseEveAgentOptions, hooks: EveAgentBindingHooks) {
    if (
      options.resume === true &&
      options.initialSession === undefined &&
      options.session === undefined
    ) {
      throw new Error("useEveAgent({ resume: true }) requires initialSession or session.");
    }
    this.#options = options;
    this.#resuming = options.resume === true;
    this.store = new SessionStore({
      auth: options.auth,
      baseUrl: resolveEveAgentBaseUrl({ agent: options.agent, baseUrl: options.baseUrl }),
      followAgents: options.followAgents,
      followWhile: (view) => this.#options.followWhile?.(view) ?? true,
      headers: options.headers,
      initialEvents: options.initialEvents,
      initialSession: options.initialSession,
      optimistic: options.optimistic,
      prewarm: (hooks.autoPrewarm ?? true) ? options.prewarm : undefined,
      session: options.session,
    });
    this.sync(options);
    this.commands = {
      cancel: () => this.store.cancel(),
      clear: () => this.store.clear(),
      compact: () => this.store.compact(),
      end: () => this.store.end(),
      follow: (receipt) => this.store.follow(receipt),
      newSession: () => {
        this.store.newSession();
        hooks.onNewSession?.();
      },
      prewarm: () => this.store.prewarm(),
      respond: <TOutput = unknown>(
        answers: Parameters<ClientSession["respond"]>[0],
        options?: RespondTurnOptions<TOutput>,
      ) => this.store.send({ ...options, answers }),
      resume: () => this.store.resume(),
      send: <TOutput = unknown>(message: MessageContent, options?: SendTurnOptions<TOutput>) =>
        this.store.send({ ...options, message }),
    };
  }

  snapshot = (): SessionStoreSnapshot => {
    const snapshot = this.store.snapshot;
    if (!this.#resuming || snapshot.status !== "idle") return snapshot;
    let cached = this.#resumingSnapshot;
    if (cached?.source !== snapshot) {
      cached = { source: snapshot, value: { ...snapshot, status: "resuming" } };
      this.#resumingSnapshot = cached;
    }
    return cached.value;
  };

  subscribe = (onChange: (snapshot: SessionStoreSnapshot) => void): (() => void) => {
    const notify = () => onChange(this.snapshot());
    this.#listeners.add(notify);
    const unsubscribe = this.store.subscribe(notify);
    return () => {
      this.#listeners.delete(notify);
      unsubscribe();
    };
  };

  sync(options: UseEveAgentOptions): void {
    this.#options = options;
    this.store.setCallbacks({
      onError: options.onError,
      onEvent: options.onEvent,
      onFinish: options.onFinish,
      onSessionChange: options.onSessionChange,
      prepareSend: options.prepareSend,
    });
  }

  attach(): void {
    attachSessionStore(this.store);
  }

  detach(): void {
    detachSessionStore(this.store);
  }

  mount({ defer = false }: { readonly defer?: boolean } = {}): () => void {
    let active = true;
    this.#mounted = true;
    if (defer) this.#attachTimer = setTimeout(() => this.attach(), 0);
    else this.attach();
    if (!defer) this.#resumeWhileMounted(() => active);
    const resumeTimer =
      defer && this.#options.resume === true
        ? setTimeout(() => this.#resumeWhileMounted(() => active), 0)
        : undefined;
    return () => {
      active = false;
      this.#mounted = false;
      if (this.#attachTimer !== undefined) {
        clearTimeout(this.#attachTimer);
        this.#attachTimer = undefined;
      }
      if (resumeTimer !== undefined) clearTimeout(resumeTimer);
      if (!defer) {
        this.detach();
        return;
      }
      queueMicrotask(() => {
        if (!this.#mounted) this.detach();
      });
    };
  }

  prewarmOnMount({ defer }: { readonly defer: boolean }): () => void {
    if (this.#options.prewarm !== true) return () => {};
    const run = () => void this.store.prewarm().catch(() => {});
    if (!defer) {
      run();
      return () => {};
    }
    const timer = setTimeout(run, 0);
    return () => clearTimeout(timer);
  }

  #resumeWhileMounted(isActive: () => boolean): void {
    if (this.#options.resume !== true) return;
    const settle = (): void => {
      if (!isActive() || !this.#resuming) return;
      this.#resuming = false;
      for (const notify of this.#listeners) notify();
    };
    void this.store.resume().then(
      () => settle(),
      () => settle(),
    );
  }
}
