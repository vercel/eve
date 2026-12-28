import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { throwIfAborted } from "#client/abort-signal.js";
import { Client } from "#client/client.js";
import type {
  CustomDataEvent,
  ReplaceSessionOptions,
  SessionStoreCallbacks,
  SessionStoreInit,
  SessionStoreSnapshot,
} from "#client/session-store-state.js";
import { StreamDelivery, type Delivery } from "#client/delivery.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type {
  SessionEventStream,
  SessionEventStreamOptions,
} from "#client/session-event-stream.js";
import { OptimisticMessageSubmissions } from "#client/optimistic-message-submissions.js";
import { ConversationClient } from "#client/conversation-client.js";
import {
  createHandleSessionTransport,
  createHttpSessionTransport,
  type SessionStoreTransport,
} from "#client/session-store-transport.js";
import type { SessionHandle } from "#shared/session.js";
import {
  assertAnswerable,
  assertExclusiveTurnInput,
  isAbortError,
  recordedFailure,
} from "#client/session-store-helpers.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import { idle } from "#protocol/session-projection/ui-selectors.js";
import { SessionFailedError } from "#client/recorded-failure-error.js";
import type { DeliveryReceipt } from "#protocol/delivery.js";
import { toError } from "#shared/errors.js";
import { waitWithSignal } from "#shared/wait-with-signal.js";
import type { ClientSessionState, SendTurnPayload, SessionSnapshot } from "#client/types.js";

export type {
  CustomDataEvent,
  ReplaceSessionOptions,
  SessionStoreCallbacks,
  SessionStoreInit,
  SessionStoreSnapshot,
  SessionStoreStatus,
  PrepareSend,
} from "#client/session-store-state.js";

const detachStore = Symbol("detachSessionStore");
const attachStore = Symbol("attachSessionStore");
const bindHandle = Symbol("bindSessionHandle");

/** An observable durable session. Commands resolve on acceptance; only its stream changes its lifecycle. */
export class SessionStore<TData extends AppDataMap = AppDataMap> {
  #client: Client | undefined;
  readonly #autoPrewarm: boolean;
  readonly #followChildStreams: NonNullable<SessionStoreInit["followAgents"]>;
  readonly #followWhile: NonNullable<SessionStoreInit["followWhile"]>;
  readonly #reconnect: SessionStoreInit["reconnect"];
  #operationId: string | undefined;
  #operationIdStartedIdle = false;
  #externalSession: boolean;
  readonly #subscribers = new Set<() => void>();
  readonly #turnWaiters = new Set<() => void>();
  #conversationClient: ConversationClient;
  readonly #messageSubmissions: OptimisticMessageSubmissions;
  readonly #pending = new Set<Promise<string | undefined>>();
  readonly #accepted = new Set<string>();
  #attached = false;
  #mounted = false;
  #observers = 0;
  #replacing = false;
  #reconnecting = false;
  #streamingWhenDetached = false;
  #callbacks: SessionStoreCallbacks<TData> = {};
  #controller = new AbortController();
  #creation: Promise<Delivery | undefined> | undefined;
  #preparation: { lifetime: AbortController; promise: Promise<void> } | undefined;
  #resumePromise: Promise<void> | undefined;
  #session: SessionStoreTransport | undefined;
  #createHandle: (() => Promise<SessionHandle>) | undefined;
  #error: Error | undefined;
  #errorReported = false;
  #events: readonly SessionStreamEvent[];
  #snapshot: SessionStoreSnapshot<TData>;
  #observedSession: ClientSessionState | undefined;
  #inLine = false;
  #posting = 0;
  #finishes = 0;
  readonly #finishedTurns = new Set<string>();
  #endings: {
    event: Extract<SessionStreamEvent, { type: "turn.settled" | "session.ended" }>;
    historical: boolean;
  }[] = [];

  constructor(init: SessionStoreInit) {
    this.#autoPrewarm = init.prewarm ?? false;
    this.#followChildStreams = init.followAgents ?? false;
    this.#followWhile = init.followWhile ?? (() => true);
    this.#reconnect = init.reconnect;
    this.#operationId = init.operationId;
    this.#externalSession = init.session !== undefined;
    this.#client = this.#externalSession
      ? undefined
      : (init.client ??
        new Client({
          auth: init.auth,
          credentials: init.credentials,
          headers: init.headers,
          baseUrl: init.baseUrl ?? "",
          fetch: init.fetch,
          redirect: init.redirect,
        }));
    this.#conversationClient = new ConversationClient(() => this.#publish());
    this.#events = (init.initialEvents ?? []).filter((event) =>
      this.#conversationClient.hydrate(event),
    );
    this.#messageSubmissions = new OptimisticMessageSubmissions(
      (submissions) => this.#conversationClient.showSubmissions(submissions),
      init.optimistic ?? true,
    );
    const initialHttpSession =
      init.session ??
      (init.initialSession === undefined
        ? undefined
        : this.#client?.sessions.attach(init.initialSession.sessionId, {
            streamIndex: init.initialSession.streamIndex,
            inbox: init.initialSession.inbox,
          }));
    this.#session =
      initialHttpSession === undefined ? undefined : createHttpSessionTransport(initialHttpSession);
    this.#error = this.#recordedFailure();
    this.#snapshot = this.#createSnapshot();
  }

  get snapshot(): SessionStoreSnapshot<TData> {
    return this.#snapshot;
  }

  /** Activates observation outside a framework. Release the scope to stop reads, not execution. */
  observe(): () => void {
    this.#observers += 1;
    this.#activateObservation();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#observers -= 1;
      if (!this.#mounted && this.#observers === 0) this.#deactivateObservation();
    };
  }

  setCallbacks(callbacks: SessionStoreCallbacks<TData>): void {
    this.#callbacks = callbacks;
  }

  subscribe(callback: () => void): () => void {
    this.#subscribers.add(callback);
    return () => void this.#subscribers.delete(callback);
  }

  /**
   * Creates an idle session, sharing creation with sends already in flight, or
   * prepares an existing session's idle owner without a model turn.
   */
  async prewarm(): Promise<void> {
    if (this.#session !== undefined) return await this.#prepare(this.#session);
    const lifetime = this.#controller;
    try {
      await this.#create();
    } catch (error) {
      if (lifetime === this.#controller && !isAbortError(error) && this.#pending.size === 0)
        this.#fail(error);
      throw error;
    }
    if (
      lifetime === this.#controller &&
      this.#followWhile(this.#conversationClient.conversation.view)
    )
      this.#ensureStream();
  }

  /** Accepts a message or answers. Observe the stream for its durable result. */
  async send<TOutput = unknown>(input: SendTurnPayload<TOutput>): Promise<Delivery<TOutput>> {
    if (this.#resumePromise !== undefined) throw new Error("eve session is resuming.");
    assertExclusiveTurnInput(input);
    assertAnswerable(input, this.#conversationClient.conversation);
    const lifetime = this.#controller;
    const signal = input.signal
      ? AbortSignal.any([lifetime.signal, input.signal])
      : lifetime.signal;
    const accepted = Promise.withResolvers<string | undefined>();
    this.#pending.add(accepted.promise);
    this.#clearError();
    let submissionId = this.#messageSubmissions.submit(
      input,
      input.turnPolicy === "steer" ? activeTurn(this.#conversationClient.view)?.turnId : undefined,
    );
    let retract = this.#conversationClient.projectAnswers(input.answers);
    this.#publish();
    let posting = false;
    try {
      const prepared =
        this.#callbacks.prepareSend === undefined
          ? input
          : await waitWithSignal(Promise.resolve(this.#callbacks.prepareSend(input)), signal);
      throwIfAborted(signal);
      assertExclusiveTurnInput(prepared);
      if (prepared !== input) {
        submissionId = this.#messageSubmissions.resubmit(submissionId, prepared);
        retract = this.#conversationClient.replaceAnswers(retract, prepared);
        this.#publish();
      }
      posting = true;
      this.#posting += 1;
      const delivery = await this.#dispatch({ ...prepared, signal });
      throwIfAborted(signal);
      const deliveryId = delivery.deliveryId;
      if (deliveryId === undefined)
        throw new Error("The server did not identify the accepted delivery.");
      retract?.accept(deliveryId);
      retract = undefined;
      if (lifetime === this.#controller) {
        if (submissionId !== undefined) {
          this.#conversationClient.confirmSubmission(submissionId, deliveryId);
          this.#messageSubmissions.correlate(submissionId, deliveryId);
        }
        this.#acceptReceipt(deliveryId);
        this.#callbacks.onSessionChange?.(this.#sessionState);
      }
      accepted.resolve(deliveryId);
      return new StreamDelivery<TOutput>({
        sessionId: delivery.sessionId,
        deliveryId,
        createStream: (read) => delivery.stream(read),
      });
    } catch (error) {
      if (lifetime === this.#controller) {
        retract?.();
        this.#messageSubmissions.fail(toError(error), submissionId);
        if (!isAbortError(error)) this.#fail(error);
      }
      throw error;
    } finally {
      accepted.resolve(undefined);
      if (lifetime === this.#controller) {
        this.#pending.delete(accepted.promise);
        if (posting) this.#posting -= 1;
        this.#publish();
        this.#closeStreamWhenIdle();
      }
    }
  }

  /**
   * Follow an accepted delivery in this session until it settles or the session ends.
   * The receipt may come from another store. Repeating it is safe and retries a closed stream.
   * Pass only a receipt returned by `send`, `respond`, `clear`, `compact`, or `end`: a receipt
   * may arrive before its delivery is admitted, so an id the stream never admits keeps the store
   * busy and its stream open until the session ends or `newSession()`.
   * Catch-up updates recorded failures without replaying live completion callbacks.
   * Normal session stream authorization still applies.
   */
  follow(receipt: DeliveryReceipt): void {
    if (this.#session === undefined)
      throw new Error("An eve session is required before following.");
    if (receipt.sessionId !== this.#session.id)
      throw new Error("The delivery belongs to a different eve session.");
    const view = this.#conversationClient.view;
    const delivery = view.deliveries[receipt.deliveryId];
    if (view.session.status === "ended" || delivery?.status === "settled") return;
    this.#clearError();
    this.#acceptReceipt(receipt.deliveryId);
    if (this.#accepted.has(receipt.deliveryId)) this.#ensureStream();
    this.#publish();
  }

  /** Replays through the durable tail; subsequent following obeys `followWhile`. */
  resume(): Promise<void> {
    if (this.#resumePromise !== undefined) return this.#resumePromise;
    if (this.#session === undefined)
      return Promise.reject(new Error("An eve session is required before resuming."));
    if (this.#pending.size > 0)
      return Promise.reject(new Error("eve session has pending submissions."));
    const lifetime = this.#controller;
    this.#clearError();
    const stream = this.#ensureStream({ startIndex: this.#conversationClient.view.position });
    const promise = stream.caughtUp
      .then(() => {
        if (lifetime === this.#controller) this.#error ??= this.#recordedFailure();
      })
      .finally(() => {
        if (lifetime !== this.#controller) return;
        this.#resumePromise = undefined;
        this.#publish();
        this.#closeStreamWhenIdle();
      });
    this.#resumePromise = promise;
    this.#publish(true);
    return promise;
  }

  /** Cancels the current turn, waiting for a pending submission's turn when necessary. */
  async cancel(): Promise<Delivery> {
    const lifetime = this.#controller;
    const turnId =
      activeTurn(this.#conversationClient.view)?.turnId ??
      (await this.#submittedTurn(lifetime.signal));
    throwIfAborted(lifetime.signal);
    return this.#control((session) => session.cancel({ turnId: turnId ?? null }));
  }

  async #submittedTurn(signal: AbortSignal): Promise<string | undefined> {
    const deliveries = new Set(this.#accepted.keys());
    const pending = [...this.#pending];
    let remaining = pending.length;
    const result = Promise.withResolvers<string | undefined>();
    const check = () => {
      const view = this.#conversationClient.view;
      if (view.session.status === "ended") return result.resolve(undefined);
      for (const id of deliveries) {
        const delivery = view.deliveries[id];
        const turn = delivery?.turnId === undefined ? undefined : view.turns[delivery.turnId];
        if (turn?.status === "running") return result.resolve(turn.turnId);
        if (delivery?.status === "settled" || turn?.status === "settled") deliveries.delete(id);
      }
      if (remaining === 0 && deliveries.size === 0) result.resolve(undefined);
      else if (this.#error !== undefined) result.reject(this.#error);
    };
    this.#turnWaiters.add(check);
    for (const receipt of pending) {
      void receipt.then((id) => {
        remaining -= 1;
        if (id !== undefined) deliveries.add(id);
        check();
      });
    }
    try {
      check();
      return await waitWithSignal(result.promise, signal);
    } finally {
      this.#turnWaiters.delete(check);
    }
  }

  compact(): Promise<Delivery> {
    return this.#control((session) => session.compact());
  }
  clear(): Promise<Delivery> {
    return this.#control((session) => session.clear());
  }
  end(): Promise<Delivery> {
    return this.#control((session) => session.end());
  }

  async #control(
    dispatch: (session: SessionStoreTransport) => Promise<Delivery>,
  ): Promise<Delivery> {
    const lifetime = this.#controller;
    if (this.#session === undefined && this.#creation !== undefined) {
      await waitWithSignal(
        this.#creation.catch(() => undefined),
        lifetime.signal,
      );
    }
    throwIfAborted(lifetime.signal);
    const session = this.#session;
    if (session === undefined) throw new SessionNotActiveError();
    this.#posting += 1;
    this.#ensureStream();
    this.#publish();
    try {
      const receipt = await dispatch(session);
      throwIfAborted(lifetime.signal);
      this.#acceptReceipt(receipt.deliveryId);
      return receipt;
    } finally {
      if (lifetime === this.#controller) {
        this.#posting -= 1;
        this.#publish();
        this.#closeStreamWhenIdle();
      }
    }
  }

  [attachStore](): void {
    this.#mounted = true;
    this.#activateObservation();
  }

  #activateObservation(): void {
    if (this.#attached) return;
    this.#attached = true;
    this.#followAgents();
    const resumeFollowing =
      this.#streamingWhenDetached && this.#followWhile(this.#conversationClient.conversation.view);
    this.#streamingWhenDetached = false;
    if (this.#session !== undefined && (this.#hasLocalObligation || resumeFollowing))
      this.#ensureStream();
    if (this.#autoPrewarm && this.#session === undefined) void this.prewarm().catch(() => {});
  }

  [detachStore](): void {
    this.#mounted = false;
    if (this.#observers === 0) this.#deactivateObservation();
  }

  #deactivateObservation(): void {
    this.#attached = false;
    this.#streamingWhenDetached = this.#conversationClient.streaming;
    this.#stop();
    if (!this.#externalSession && this.#createHandle !== undefined) {
      this.#clearSessionState(true);
    }
    this.#publish();
  }

  newSession(): void {
    this.#operationId = undefined;
    this.#operationIdStartedIdle = false;
    this.#stop();
    this.#clearSessionState(!this.#externalSession);
    if (this.#attached) this.#followAgents();
    this.#callbacks.onSessionChange?.(this.#sessionState);
    this.#publish();
    if (this.#autoPrewarm && this.#attached) void this.prewarm().catch(() => {});
  }

  /**
   * Atomically replaces the bound session in place without remounting the store.
   *
   * Stops any active stream and aborts in-flight local requests without cancelling server
   * turns, hydrates `snapshot.events` and attaches `snapshot.session`, preserves subscribers
   * and callbacks, and publishes one coherent snapshot.
   */
  replaceSession(snapshot: SessionSnapshot, options?: ReplaceSessionOptions): Promise<void> {
    if (this.#externalSession || this.#client === undefined) {
      return Promise.reject(
        new Error("replaceSession() requires a store backed by an eve Client."),
      );
    }
    let stagedConversation: ConversationClient;
    let stagedEvents: SessionStreamEvent[];
    let stagedSession: SessionStoreTransport;
    try {
      stagedConversation = new ConversationClient(() => this.#publish());
      stagedEvents = snapshot.events.filter((event) => stagedConversation.hydrate(event));
      const attached = this.#client.sessions.attach(snapshot.session.sessionId, {
        streamIndex: snapshot.session.streamIndex,
        inbox: snapshot.session.inbox,
      });
      stagedSession = createHttpSessionTransport(attached);
    } catch (error) {
      return Promise.reject(toError(error));
    }
    this.#replacing = true;
    try {
      this.#operationId = undefined;
      this.#operationIdStartedIdle = false;
      this.#streamingWhenDetached = false;
      this.#stop();
      this.#clearSessionState(true);
      this.#conversationClient = stagedConversation;
      this.#events = stagedEvents;
      this.#session = stagedSession;
      this.#error = this.#recordedFailure();
      if (this.#attached && !options?.resume) this.#followAgents();
    } finally {
      this.#replacing = false;
    }
    const lifetime = this.#controller;
    if (options?.resume) {
      this.#callbacks.onSessionChange?.(this.#sessionState);
      if (lifetime !== this.#controller) return Promise.resolve();
      return this.resume();
    }
    this.#callbacks.onSessionChange?.(this.#sessionState);
    if (lifetime !== this.#controller) return Promise.resolve();
    this.#publish();
    return Promise.resolve();
  }

  #clearSessionState(disposePrevious: boolean): void {
    if (disposePrevious) {
      const previous = this.#session;
      this.#session = undefined;
      void previous?.dispose?.().catch(() => undefined);
    }
    this.#accepted.clear();
    this.#finishedTurns.clear();
    this.#events = [];
    this.#conversationClient.reset();
    this.#messageSubmissions.reset();
    this.#clearError();
  }

  #stop(): void {
    this.#conversationClient.stop();
    this.#controller.abort();
    this.#controller = new AbortController();
    this.#creation = undefined;
    this.#resumePromise = undefined;
    this.#pending.clear();
    this.#posting = 0;
    this.#finishes = 0;
    this.#messageSubmissions.discardUnconfirmed();
    this.#conversationClient.discardUnacceptedAnswers();
    this.#abandonLine();
    this.#setReconnecting(false);
  }

  #setReconnecting(reconnecting: boolean): void {
    if (this.#reconnecting === reconnecting) return;
    this.#reconnecting = reconnecting;
    this.#callbacks.onReconnectChange?.(reconnecting);
  }

  #abandonLine(): void {
    this.#conversationClient.closeStream();
    let end = this.#events.length;
    while (end > 0 && this.#events[end - 1]!.meta.endOfLine === false) end -= 1;
    if (end < this.#events.length) this.#events = this.#events.slice(0, end);
    this.#endings = [];
    this.#inLine = false;
  }

  #create(input?: SendTurnPayload): Promise<Delivery | undefined> {
    if (this.#creation !== undefined) return this.#creation;
    const client = this.#client;
    const createHandle = this.#createHandle;
    if (client === undefined && createHandle === undefined)
      return Promise.reject(new Error("This store cannot create a session."));
    const lifetime = this.#controller;
    const signal = input?.signal ?? lifetime.signal;
    const promise = (async (): Promise<Delivery | undefined> => {
      const activate = (session: SessionStoreTransport) => {
        this.#operationId = undefined;
        this.#operationIdStartedIdle = false;
        this.#session = session;
        this.#clearError();
        this.#callbacks.onSessionChange?.(this.#sessionState);
        this.#followAgents();
        this.#publish();
      };
      if (createHandle !== undefined) {
        const session = createHandleSessionTransport(await createHandle());
        if (lifetime.signal.aborted || signal?.aborted === true) {
          void session.dispose?.().catch(() => undefined);
          throwIfAborted(lifetime.signal);
          if (signal !== undefined) throwIfAborted(signal);
        }
        activate(session);
        if (input?.message !== undefined) {
          this.#ensureStream(input);
          return await session.sendTurn(input);
        }
        return undefined;
      }
      if (input?.message === undefined) {
        const operationId = this.#operationId;
        if (operationId !== undefined) this.#operationIdStartedIdle = true;
        const { session } = await client!.sessions.create({
          ...(operationId !== undefined && { operationId }),
          signal,
        });
        throwIfAborted(lifetime.signal);
        activate(createHttpSessionTransport(session));
        return undefined;
      }
      if (this.#operationId !== undefined && this.#operationIdStartedIdle) {
        const { session } = await client!.sessions.create({
          operationId: this.#operationId,
          signal,
        });
        throwIfAborted(lifetime.signal);
        const transport = createHttpSessionTransport(session);
        activate(transport);
        this.#ensureStream(input);
        return await transport.sendTurn(input);
      }
      const { session, delivery } = await client!.sessions.create({
        ...input,
        message: input.message,
        ...(this.#operationId !== undefined && { operationId: this.#operationId }),
        signal,
      });
      throwIfAborted(lifetime.signal);
      activate(createHttpSessionTransport(session));
      return delivery;
    })();
    this.#creation = promise;
    const clear = () => {
      if (this.#creation === promise) this.#creation = undefined;
    };
    void promise.then(clear, clear);
    return promise;
  }

  #prepare(session: SessionStoreTransport): Promise<void> {
    if (session.prepare === undefined) return Promise.resolve();
    const lifetime = this.#controller;
    if (this.#preparation?.lifetime === lifetime) return this.#preparation.promise;
    const promise = session.prepare(lifetime.signal);
    const preparation = { lifetime, promise };
    this.#preparation = preparation;
    const clear = () => {
      if (this.#preparation === preparation) this.#preparation = undefined;
    };
    void promise.then(clear, clear);
    return promise;
  }

  async #dispatch(input: SendTurnPayload): Promise<Delivery> {
    if (this.#creation !== undefined) {
      await waitWithSignal(
        this.#creation.catch(() => undefined),
        input.signal,
      );
    }
    throwIfAborted(input.signal);
    if (this.#session === undefined) {
      if (input.message === undefined) throw new Error("Cannot answer before the session starts.");
      const delivery = await this.#create(input);
      this.#ensureStream(input);
      if (delivery === undefined)
        throw new Error("The session was created without accepting a message.");
      return delivery;
    }
    this.#ensureStream(input);
    return await this.#session.sendTurn(input);
  }

  #ensureStream(
    options: Omit<SessionEventStreamOptions, "onEvent" | "onError" | "onPosition"> = {},
  ): SessionEventStream {
    if (this.#session === undefined)
      throw new Error("A session is required before opening its stream.");
    this.#followAgents();
    const lifetime = this.#controller;
    const opening = !this.#conversationClient.streaming;
    const stream = this.#conversationClient.stream(this.#session, {
      ...(this.#reconnect !== undefined && { reconnect: this.#reconnect }),
      startIndex: this.#conversationClient.view.position,
      ...options,
      onEvent: (event, historical) => {
        if (lifetime === this.#controller) this.#acceptServerEvent(event, historical);
      },
      onPosition: (position) => {
        if (lifetime === this.#controller) this.#acceptPosition(position);
      },
      onReconnectChange: (reconnecting) => {
        if (lifetime === this.#controller) this.#setReconnecting(reconnecting);
      },
      onError: (error) => {
        if (lifetime !== this.#controller) return;
        this.#setReconnecting(false);
        this.#abandonLine();
        this.#fail(error);
      },
    });
    if (opening) {
      const publishCaughtUp = () => {
        if (lifetime !== this.#controller) return;
        this.#publish();
        if (lifetime === this.#controller) this.#conversationClient.reconcileFollowing();
      };
      void stream.caughtUp.then(publishCaughtUp, publishCaughtUp);
    }
    return stream;
  }

  #acceptPosition(position: number): void {
    const before = this.#conversationClient.view.position;
    this.#conversationClient.advancePosition(position);
    if (this.#conversationClient.view.position === before) return;
    this.#callbacks.onSessionChange?.(this.#sessionState);
    if (!this.#inLine) this.#publish();
  }

  #followAgents(): void {
    if (this.#followChildStreams && this.#session)
      this.#conversationClient.follow(this.#session, this.#followChildStreams);
  }

  #acceptServerEvent(event: SessionStreamEvent, historical: boolean): void {
    const lifetime = this.#controller;
    this.#inLine = event.meta.endOfLine === false;
    if (!this.#conversationClient.observe(event, { notify: false })) return;
    this.#events = [...this.#events, event];
    this.#callbacks.onEvent?.(event);
    if (lifetime !== this.#controller) return;
    if (!historical && event.type === "data.emitted") {
      this.#callbacks.onData?.(
        narrowDataEvent<TData>({
          ...(event.data.id !== undefined && { id: event.data.id }),
          kind: event.data.kind,
          ...(event.scope !== undefined && { scope: event.scope }),
          value: event.data.value,
        }),
      );
      if (lifetime !== this.#controller) return;
    }
    if (event.type === "turn.started" && !historical) this.#clearError();
    if (event.type === "turn.settled" || event.type === "session.ended")
      this.#endings.push({ event, historical });
    if (this.#inLine) return;
    const view = this.#conversationClient.view;
    const relevantTurns = new Set(
      [...this.#accepted].map((id) => view.deliveries[id]?.turnId).filter((id) => id !== undefined),
    );
    this.#reconcile();
    for (const ending of this.#endings.splice(0)) {
      if (ending.event.type === "turn.settled") {
        if (!ending.historical) this.#finishTurn(ending.event.data.turnId);
        else if (relevantTurns.has(ending.event.data.turnId) && this.#pending.size === 0)
          this.#error ??= this.#recordedFailure(ending.event.data.turnId);
      } else if (ending.event.data.outcome === "failed") {
        const error = new SessionFailedError(
          ending.event.data.error ?? { code: "SESSION_FAILED", message: "The session failed." },
        );
        if (!ending.historical) this.#fail(error);
        else if (this.#pending.size === 0) this.#error ??= error;
      }
      if (lifetime !== this.#controller) return;
    }
    for (const check of this.#turnWaiters) check();
    this.#callbacks.onSessionChange?.(this.#sessionState);
    if (lifetime !== this.#controller) return;
    if (!historical) {
      this.#publish();
      if (lifetime !== this.#controller) return;
      this.#conversationClient.reconcileFollowing();
      if (lifetime !== this.#controller) return;
    }
    this.#closeStreamWhenIdle();
  }

  #acceptReceipt(deliveryId: string): void {
    this.#accepted.add(deliveryId);
    this.#reconcile();
    const view = this.#conversationClient.view;
    const turnId = view.deliveries[deliveryId]?.turnId;
    if (turnId !== undefined && view.turns[turnId]?.status === "settled")
      this.#error ??= this.#recordedFailure(turnId);
    if (view.session.status === "ended") this.#error ??= this.#recordedFailure();
  }

  #reconcile(): void {
    const view = this.#conversationClient.view;
    if (view.session.status === "ended") this.#accepted.clear();
    this.#messageSubmissions.reconcile(view);
    for (const id of this.#accepted) {
      const delivery = view.deliveries[id];
      if (delivery?.status === "settled") this.#accepted.delete(id);
    }
  }

  get #hasLocalObligation(): boolean {
    return (
      this.#resumePromise !== undefined ||
      this.#posting > 0 ||
      this.#pending.size > 0 ||
      this.#accepted.size > 0
    );
  }

  #closeStreamWhenIdle(): void {
    if (
      this.#inLine ||
      this.#hasLocalObligation ||
      this.#followWhile(this.#conversationClient.conversation.view)
    )
      return;
    this.#conversationClient.closeStream();
    this.#setReconnecting(false);
  }

  #finishTurn(turnId: string): void {
    if (this.#finishedTurns.has(turnId)) return;
    const row = this.#conversationClient.view.turns[turnId];
    if (row?.status !== "settled") return;
    this.#finishedTurns.add(turnId);
    this.#finishes += 1;
    const error = recordedFailure(this.#conversationClient.view, turnId);
    if (error !== undefined) this.#fail(error);
  }

  #recordedFailure(turnId = this.#conversationClient.view.session.latestTurnId): Error | undefined {
    return recordedFailure(this.#conversationClient.view, turnId);
  }

  #clearError(): void {
    this.#error = undefined;
    this.#errorReported = false;
  }

  #fail(error: unknown): void {
    const reported = this.#errorReported;
    if (!(SessionNotActiveError.is(this.#error) && this.#error.code === "session_not_active")) {
      this.#error = toError(error);
    }
    this.#errorReported = true;
    for (const check of this.#turnWaiters) check();
    if (!reported) this.#callbacks.onError?.(this.#error!);
    this.#publish();
  }

  get #sessionState(): ClientSessionState | undefined {
    if (this.#session === undefined) return (this.#observedSession = undefined);
    const sessionId = this.#session.id;
    const streamIndex = this.#conversationClient.view.position;
    const inbox = this.#session.readInbox?.();
    if (
      this.#observedSession?.sessionId !== sessionId ||
      this.#observedSession.streamIndex !== streamIndex ||
      this.#observedSession.inbox !== inbox
    ) {
      this.#observedSession = { sessionId, streamIndex, inbox };
    }
    return this.#observedSession;
  }

  #createSnapshot(): SessionStoreSnapshot<TData> {
    this.#conversationClient.holdUnconfirmedMessages(
      this.#posting > 0 && this.#messageSubmissions.awaitingReceipt,
    );
    const data = this.#conversationClient.conversation;
    const { view } = data;
    return narrowSnapshot<TData>({
      ...data,
      view,
      error: this.#error,
      events: this.#events,
      session: this.#sessionState,
      status:
        this.#resumePromise !== undefined
          ? "resuming"
          : this.#hasLocalObligation || !idle(this.#conversationClient.view)
            ? "busy"
            : "idle",
    });
  }

  #publish(force = false): void {
    if (this.#replacing) return;
    if (this.#resumePromise !== undefined && !force) return;
    if (this.#inLine) {
      if (this.#error === undefined && !this.#hasLocalObligation) return;
      this.#snapshot = {
        ...this.#snapshot,
        error: this.#error,
        status:
          this.#resumePromise !== undefined
            ? "resuming"
            : this.#hasLocalObligation
              ? "busy"
              : this.#snapshot.status,
      };
      for (const subscriber of this.#subscribers) subscriber();
      return;
    }
    this.#snapshot = this.#createSnapshot();
    const finishes = this.#finishes;
    const lifetime = this.#controller;
    this.#finishes = 0;
    for (const subscriber of this.#subscribers) subscriber();
    for (let index = 0; index < finishes && lifetime === this.#controller; index += 1)
      this.#callbacks.onFinish?.(this.#snapshot);
  }

  [bindHandle](options: {
    readonly createSession?: () => Promise<SessionHandle>;
    readonly session?: SessionHandle;
  }): void {
    this.#client = undefined;
    this.#session =
      options.session === undefined ? undefined : createHandleSessionTransport(options.session);
    this.#createHandle = options.createSession;
    this.#externalSession = options.session !== undefined && options.createSession === undefined;
    this.#snapshot = this.#createSnapshot();
  }
}

function narrowDataEvent<TData extends AppDataMap>(
  event: Readonly<Record<string, unknown>>,
): CustomDataEvent<TData> {
  return event as CustomDataEvent<TData>;
}

function narrowSnapshot<TData extends AppDataMap>(
  snapshot: Omit<SessionStoreSnapshot, "messages"> & { readonly messages: readonly object[] },
): SessionStoreSnapshot<TData> {
  return snapshot as SessionStoreSnapshot<TData>;
}

/** @internal */
export function detachSessionStore<TData extends AppDataMap = AppDataMap>(
  store: SessionStore<TData>,
): void {
  store[detachStore]();
}

/** @internal */
export function attachSessionStore<TData extends AppDataMap = AppDataMap>(
  store: SessionStore<TData>,
): void {
  store[attachStore]();
}

export function createSessionHandleStore(options: {
  readonly createSession?: () => Promise<SessionHandle>;
  readonly followAgents?: SessionStoreInit["followAgents"];
  readonly optimistic?: boolean;
  readonly prewarm?: boolean;
  readonly session?: SessionHandle;
}): SessionStore {
  const store = new SessionStore({
    followAgents: options.followAgents,
    optimistic: options.optimistic,
    prewarm: options.prewarm,
  });
  store[bindHandle]({ createSession: options.createSession, session: options.session });
  return store;
}
