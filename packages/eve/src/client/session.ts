import type { SessionHandle } from "#shared/session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { throwIfAborted } from "#client/abort-signal.js";
import { deliveryEvents } from "#client/delivery-events.js";
import {
  EVE_DELIVERY_ID_HEADER,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_START_INDEX_HEADER,
} from "#protocol/session-http.js";
import { readMessageStreamVersion } from "#client/stream-version.js";
import {
  EVE_SESSION_ROUTE_PATH,
  createEveSessionRoutePath,
  createEveSessionStreamRoutePath,
} from "#protocol/routes.js";
import { ClientAgentSession } from "#client/agent-session.js";
import { ClientError, createClientError } from "#client/client-error.js";
import { messageForRequest } from "#client/file-parts.js";
import { StreamDelivery, type ClientSendReceipt, type Delivery } from "#client/delivery.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  DEFAULT_STREAM_RECONNECT_POLICY,
  followStreamIterable,
  openStreamBody,
  sleep,
  type FollowedEvent,
  type OpenedStream,
  type PendingStream,
} from "#client/open-stream.js";
import { prewarmClientSession, sendClientControl } from "#client/session-controls.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import { serializeOutputSchema } from "#shared/schema-emission.js";
import { createClientUrl } from "#client/url.js";
import type { Answer } from "#shared/input.js";
import type {
  ClientSessionState,
  ClientRedirectPolicy,
  CreateSessionOptions,
  RespondTurnOptions,
  SendTurnInput,
  SendTurnOptions,
  SendTurnPayload,
  SessionSnapshot,
  SessionStreamOptions,
} from "#client/types.js";

const SESSION_SEND_RETRY_BASE_DELAY_MS = 250;
const SESSION_SEND_RETRY_MAX_DELAY_MS = 2_000;
const SESSION_SEND_READY_TIMEOUT_MS = 20_000;
const followSession = Symbol("followClientSession");
const sendFollowed = Symbol("sendFollowedClientSession");
const SEND_STREAM_HOLD_MS = 10_000;
const inlinePostStream = new WeakMap<ClientSessionContext, boolean>();

interface FollowSessionOptions extends SessionStreamOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly opened?: PendingStream;
  readonly onCaughtUp?: () => void;
  readonly resolveReconnectPolicy?: () => SessionStreamOptions["reconnect"];
  readonly resolveHeaders?: () => Readonly<Record<string, string>> | undefined;
}

/**
 * Internal interface that a {@link ClientSession} uses to access client-level
 * configuration without depending on the full {@link Client} class.
 */
export interface ClientSessionContext {
  readonly baseUrl: string;
  readonly redirect?: ClientRedirectPolicy;
  resolveHeaders(perRequest?: Readonly<Record<string, string>>): Promise<Headers>;
}

/** One fixed, ID-addressed conversation with an eve agent. */
export class ClientSession implements SessionHandle {
  readonly #context: ClientSessionContext;
  #state: ClientSessionState;

  /** Built by the eve client, which supplies the session's transport context. */
  constructor(context: ClientSessionContext, state: ClientSessionState) {
    this.#context = context;
    this.#state = state;
  }

  /** @internal */
  static async create<TOutput = unknown>(
    context: ClientSessionContext,
    input: SendTurnInput<TOutput> & CreateSessionOptions,
  ): Promise<{ readonly delivery: Delivery<TOutput>; readonly session: ClientSession }> {
    const startedAt = Date.now();
    const response = await postTurn(
      context,
      EVE_SESSION_ROUTE_PATH,
      input,
      true,
      input.stubs,
      undefined,
      undefined,
      { startIndex: 0 },
    );
    const acceptedAt = Date.now();
    const streaming = isNdjsonStreamResponse(response);
    let sessionId: string;
    let deliveryId: string | undefined;
    let early: EarlyStream = NO_EARLY_STREAM;
    try {
      if (streaming) {
        ({ sessionId, deliveryId } = readStreamingAcceptedHeaders(response));
        if (deliveryId === undefined) {
          throw new Error("Message route did not return a delivery id.");
        }
        inlinePostStream.set(context, true);
        early = earlyStreamFromResponse(response);
      } else {
        if (inlinePostStream.get(context) === undefined) inlinePostStream.set(context, false);
        ({ sessionId, deliveryId } = await readAcceptedMessage(response));
      }
    } catch (error) {
      early.release();
      if (streaming) response.body?.cancel().catch(() => {});
      throw error;
    }
    early.releaseAfter(SEND_STREAM_HOLD_MS);
    const session = new ClientSession(context, { sessionId, streamIndex: 0 });
    const receipt = { deliveryId, startedAt, notReadyMs: 0, acceptedAt };

    return {
      delivery: session.#messageResponse<TOutput>(response, input, 0, deliveryId, receipt, early),
      session,
    };
  }

  /** @internal */
  static async prewarm(
    context: ClientSessionContext,
    options: CreateSessionOptions = {},
  ): Promise<ClientSession> {
    const response = await postCreateSession(context, options);
    const { sessionId } = await readAcceptedMessage(response);
    return new ClientSession(context, { sessionId, streamIndex: 0 });
  }

  /** The fixed session ID; reading it performs no I/O. */
  get id(): string {
    return this.#state.sessionId;
  }

  /** Current fixed session identity and durable stream cursor. */
  get state(): ClientSessionState {
    return this.#state;
  }

  /** Reads a finite prefix through the durable tail without advancing this handle. */
  async snapshot(options?: { readonly signal?: AbortSignal }): Promise<SessionSnapshot> {
    throwIfAborted(options?.signal);
    const events: SessionStreamEvent[] = [];
    let streamIndex = 0;

    for await (const { cursor, event } of this.#readStream({
      follow: false,
      signal: options?.signal,
      startIndex: 0,
    })) {
      events.push(event);
      streamIndex = cursor;
    }

    throwIfAborted(options?.signal);
    return { events, session: { ...this.#state, streamIndex } };
  }

  /** Sends a message to this exact session ID. */
  async send<TOutput = unknown>(
    message: SendTurnInput<TOutput>["message"],
    options: SendTurnOptions<TOutput> = {},
  ): Promise<Delivery<TOutput>> {
    return await this.#send({ ...options, message }, true, true);
  }

  /** Answers pending input requests on this exact session ID. */
  async respond<TOutput = unknown>(
    answers: readonly Answer[],
    options: RespondTurnOptions<TOutput> = {},
  ): Promise<Delivery<TOutput>> {
    if (answers.length === 0) {
      throw new Error("ClientSession.respond() requires at least one answer.");
    }
    return await this.#send({ ...options, answers }, false, true);
  }

  async [sendFollowed]<TOutput = unknown>(
    input: SendTurnPayload<TOutput>,
  ): Promise<Delivery<TOutput>> {
    if (input.answers !== undefined && input.answers.length === 0) {
      throw new Error("ClientSession.respond() requires at least one answer.");
    }
    return await this.#send(input, input.answers === undefined, false);
  }

  async #send<TOutput = unknown>(
    input: SendTurnPayload<TOutput>,
    retrySessionNotReady: boolean,
    opensStream: boolean,
  ): Promise<Delivery<TOutput>> {
    const initialStreamIndex = this.#state.streamIndex;
    const path = createEveSessionRoutePath(this.#state.sessionId);
    const knownInline = inlinePostStream.get(this.#context);
    const shouldOpenEarly = opensStream && knownInline !== true;
    let early: EarlyStream = NO_EARLY_STREAM;
    let response: Response | undefined;
    let timing: Omit<ClientSendReceipt, "deliveryId">;
    let deliveryId: string | undefined;
    try {
      ({ response, timing } = await postSessionSend(
        this.#context,
        path,
        input,
        retrySessionNotReady,
        this.#state.inbox,
        shouldOpenEarly
          ? () => {
              early.release();
              early = this.#openEarlyStream(initialStreamIndex, input);
            }
          : undefined,
        opensStream ? { startIndex: initialStreamIndex } : undefined,
      ));
      const streaming = isNdjsonStreamResponse(response);
      const accepted = streaming
        ? readStreamingAcceptedHeaders(response, this.#state.sessionId)
        : await readAcceptedMessage(response, this.#state.sessionId);
      if (accepted.sessionId !== this.#state.sessionId) {
        throw new Error("Message route returned a different session id.");
      }
      deliveryId = accepted.deliveryId;
      if (deliveryId === undefined) {
        throw new Error(
          "Message route did not return a delivery id. Update the server before sending with this client.",
        );
      }
      if (streaming) {
        inlinePostStream.set(this.#context, true);
        early.release();
        early = earlyStreamFromResponse(response);
      } else if (opensStream && knownInline === undefined) {
        inlinePostStream.set(this.#context, false);
      }
      this.#state = { ...this.#state, inbox: accepted.inbox };
    } catch (error) {
      early.release();
      if (response !== undefined && isNdjsonStreamResponse(response)) {
        response.body?.cancel().catch(() => {});
      }
      throw error;
    }
    early.releaseAfter(SEND_STREAM_HOLD_MS);
    return this.#messageResponse<TOutput>(
      response,
      input,
      initialStreamIndex,
      deliveryId,
      { ...timing, deliveryId },
      early,
    );
  }

  #openEarlyStream(startIndex: number, input: SendTurnOptions): EarlyStream {
    return earlyStream((signal) =>
      openStreamBody({
        baseUrl: this.#context.baseUrl,
        path: createEveSessionStreamRoutePath(this.#state.sessionId),
        redirect: this.#context.redirect,
        resolveHeaders: () => this.#context.resolveHeaders(input.headers),
        retryPolicy: { ...DEFAULT_STREAM_RECONNECT_POLICY, maxAttempts: 1 },
        signal,
        startIndex,
      }),
    );
  }

  /** Requests preparation of an existing idle session; never starts a model turn. */
  async prewarm(options?: { readonly signal?: AbortSignal }): Promise<PrewarmSessionResult> {
    return await prewarmClientSession({
      context: this.#context,
      sessionId: this.#state.sessionId,
      signal: options?.signal,
    });
  }

  /** Requests cooperative cancellation of this session's active turn. */
  async cancel(options?: {
    readonly signal?: AbortSignal;
    readonly turnId?: string | null;
  }): Promise<Delivery> {
    return this.#control("cancel", options);
  }

  /** Cancels a running turn and every working task, then removes this session's model history. */
  async clear(options?: { readonly signal?: AbortSignal }): Promise<Delivery> {
    return this.#control("clear", options);
  }

  /** Queues context compaction without sending model input. */
  async compact(options?: { readonly signal?: AbortSignal }): Promise<Delivery> {
    return this.#control("compact", options);
  }

  /** Terminally retires this exact session ID. The handle remains pinned to it. */
  async end(options?: {
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<Delivery> {
    return this.#control("end", options);
  }

  async #control(
    kind: "cancel" | "clear" | "compact" | "end",
    options?: {
      readonly signal?: AbortSignal;
      readonly turnId?: string | null;
      readonly reason?: string;
    },
  ): Promise<Delivery> {
    const startIndex = this.#state.streamIndex;
    const receipt = await sendClientControl({
      context: this.#context,
      kind,
      options,
      sessionId: this.#state.sessionId,
    });
    return new StreamDelivery({
      ...receipt,
      createStream: (read) =>
        this.#createEventStream(
          startIndex,
          { signal: read?.signal },
          receipt.deliveryId,
          kind !== "end",
        ),
    });
  }

  /** Opens this session's durable event stream from its stored cursor. */
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent> {
    return this.#streamAndAdvance(options);
  }

  /**
   * The session an agent run opened, as this session's stream linked it.
   * Pass a `child.opened` event from this session, then follow the child
   * with `stream()`; reads use this session's base URL and credentials, for local
   * and remote agents alike.
   */
  agent(opened: Extract<SessionStreamEvent, { type: "child.opened" }>): ClientAgentSession {
    return new ClientAgentSession(this.#context, this.id, opened);
  }

  [followSession](options: FollowSessionOptions): AsyncIterable<SessionStreamEvent> {
    return this.#streamAndAdvance(options);
  }

  #messageResponse<TOutput>(
    response: Response,
    input: SendTurnPayload,
    initialStreamIndex: number,
    deliveryId: string | undefined,
    receipt: ClientSendReceipt,
    early: EarlyStream,
  ): Delivery<TOutput> {
    if (!isNdjsonStreamResponse(response)) response.body?.cancel().catch(() => {});
    if (deliveryId === undefined) throw new Error("Message route did not return a delivery id.");
    return new StreamDelivery<TOutput>({
      createStream: (read) =>
        this.#createEventStream(
          initialStreamIndex,
          { ...input, signal: read?.signal },
          deliveryId,
          true,
          early.take(),
        ),
      deliveryId,
      receipt,
      sessionId: this.#state.sessionId,
    });
  }

  #createEventStream(
    initialStreamIndex: number,
    input: SendTurnOptions,
    deliveryId: string,
    follow = true,
    opened?: PendingStream,
  ): AsyncGenerator<SessionStreamEvent> {
    return deliveryEvents(
      this.#streamAndAdvance({
        follow,
        headers: input.headers,
        opened,
        signal: input.signal,
        startIndex: initialStreamIndex,
        reconnect: input.reconnect,
      }),
      deliveryId,
      input.signal,
    );
  }

  async *#streamAndAdvance(options?: FollowSessionOptions): AsyncGenerator<SessionStreamEvent> {
    const startIndex = options?.startIndex ?? this.#state.streamIndex;
    for await (const { cursor, event } of this.#readStream({
      follow: options?.follow,
      headers: options?.headers,
      opened: options?.opened,
      onCaughtUp: options?.onCaughtUp,
      resolveHeaders: options?.resolveHeaders,
      resolveReconnectPolicy: options?.resolveReconnectPolicy,
      signal: options?.signal,
      startIndex,
      reconnect: options?.reconnect,
    })) {
      this.#advanceStreamIndex(cursor);
      yield event;
    }
  }

  #advanceStreamIndex(streamIndex: number): void {
    this.#state = {
      ...this.#state,
      streamIndex: Math.max(this.#state.streamIndex, streamIndex),
    };
  }

  #readStream(input: {
    readonly onCaughtUp?: () => void;
    readonly opened?: PendingStream;
    readonly resolveReconnectPolicy?: () => SessionStreamOptions["reconnect"];
    readonly follow?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly startIndex: number;
    readonly reconnect?: SessionStreamOptions["reconnect"];
    readonly resolveHeaders?: () => Readonly<Record<string, string>> | undefined;
  }): AsyncIterable<FollowedEvent> {
    return followStreamIterable({
      onCaughtUp: input.onCaughtUp,
      opened: input.opened,
      follow: input.follow,
      baseUrl: this.#context.baseUrl,
      resolveHeaders: () => this.#context.resolveHeaders(input.resolveHeaders?.() ?? input.headers),
      path: createEveSessionStreamRoutePath(this.#state.sessionId),
      redirect: this.#context.redirect,
      signal: input.signal,
      startIndex: input.startIndex,
      reconnect: input.reconnect,
      resolveReconnectPolicy: input.resolveReconnectPolicy,
    });
  }
}

export function sendFollowedClientSession<TOutput = unknown>(
  session: ClientSession,
  input: SendTurnPayload<TOutput>,
): Promise<Delivery<TOutput>> {
  return session[sendFollowed](input);
}

/** @internal */
export function followClientSession(
  session: ClientSession,
  options: FollowSessionOptions,
): AsyncIterable<SessionStreamEvent> {
  return session[followSession](options);
}

async function postSessionSend(
  context: ClientSessionContext,
  path: string,
  input: SendTurnPayload,
  retrySessionNotReady: boolean,
  inbox?: string,
  onSent?: () => void,
  stream?: { readonly startIndex?: number },
): Promise<{
  readonly response: Response;
  readonly timing: Omit<ClientSendReceipt, "deliveryId">;
}> {
  const startedAt = Date.now();
  const readyDeadline = startedAt + SESSION_SEND_READY_TIMEOUT_MS;
  let retryDelayMs = SESSION_SEND_RETRY_BASE_DELAY_MS;
  for (;;) {
    const attemptAt = Date.now();
    try {
      const response = await postTurn(
        context,
        path,
        input,
        false,
        undefined,
        inbox,
        onSent,
        stream,
      );
      onSent = undefined;
      const timing = { startedAt, notReadyMs: attemptAt - startedAt, acceptedAt: Date.now() };
      return { response, timing };
    } catch (error) {
      if (!retrySessionNotReady || !isSessionNotReady(error)) throw error;
      const remainingMs = readyDeadline - Date.now();
      if (remainingMs <= 0) throw error;
      await sleep(Math.min(retryDelayMs, remainingMs), input.signal);
    }

    throwIfAborted(input.signal);
    retryDelayMs = Math.min(retryDelayMs * 2, SESSION_SEND_RETRY_MAX_DELAY_MS);
  }
}

async function postCreateSession(
  context: ClientSessionContext,
  options: CreateSessionOptions,
): Promise<Response> {
  const headers = await context.resolveHeaders(options.headers);
  const body = options.stubs === undefined ? undefined : JSON.stringify({ stubs: options.stubs });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(createClientUrl(context.baseUrl, EVE_SESSION_ROUTE_PATH), {
    body,
    headers,
    method: "POST",
    redirect: context.redirect,
    signal: options.signal ?? null,
  });
  if (!response.ok) {
    const responseBody = await response.text();
    throw new ClientError(response.status, responseBody, response.headers);
  }
  return response;
}

function isSessionNotReady(error: unknown): boolean {
  return SessionNotActiveError.is(error) && error.retryable;
}

async function postTurn(
  context: ClientSessionContext,
  path: string,
  input: SendTurnPayload,
  requireMessage: boolean,
  stubs?: CreateSessionOptions["stubs"],
  inbox?: string,
  onSent?: () => void,
  stream?: { readonly startIndex?: number },
): Promise<Response> {
  const body = createMessageBody(input, requireMessage);
  if (body === null) {
    throw new Error(
      requireMessage
        ? "Creating a session requires a non-empty message."
        : "A session turn requires a non-empty message or answers.",
    );
  }
  if (stubs !== undefined) body.stubs = stubs;
  if (inbox !== undefined) body.inbox = inbox;

  const headers = await context.resolveHeaders(input.headers);
  headers.set("content-type", "application/json");
  if (stream !== undefined) {
    if (!headers.has("accept")) {
      headers.set("accept", "application/x-ndjson, application/json");
    }
    if (stream.startIndex !== undefined) {
      headers.set(EVE_STREAM_START_INDEX_HEADER, String(stream.startIndex));
    }
  }
  const sent = fetch(createClientUrl(context.baseUrl, path), {
    body: JSON.stringify(body),
    headers,
    method: "POST",
    redirect: context.redirect,
    signal: input.signal ?? null,
  });
  onSent?.();
  const response = await sent;
  if (!response.ok) {
    const responseBody = await response.text();
    throw createClientError(response.status, responseBody, response.headers);
  }
  return response;
}

function isNdjsonStreamResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("application/x-ndjson");
}

function readStreamingAcceptedHeaders(
  response: Response,
  expected?: string,
): {
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly inbox?: string;
} {
  const sessionId = response.headers.get(EVE_SESSION_ID_HEADER)?.trim() || expected;
  if (!sessionId) throw new Error("Message route did not return a session id.");
  const deliveryId = response.headers.get(EVE_DELIVERY_ID_HEADER)?.trim() || undefined;
  return { deliveryId, sessionId };
}

async function readAcceptedMessage(
  response: Response,
  expected?: string,
): Promise<{
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly inbox?: string;
}> {
  const payload = (await response.json()) as Record<string, unknown>;
  const sessionId =
    (typeof payload.sessionId === "string" ? payload.sessionId : undefined) ??
    response.headers.get(EVE_SESSION_ID_HEADER)?.trim() ??
    expected;
  if (!sessionId) throw new Error("Message route did not return a session id.");
  return {
    sessionId,
    inbox: typeof payload.inbox === "string" ? payload.inbox : undefined,
    deliveryId:
      typeof payload.deliveryId === "string" && payload.deliveryId.length > 0
        ? payload.deliveryId
        : undefined,
  };
}

function createMessageBody(
  input: SendTurnPayload,
  requireMessage: boolean,
): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  if (input.message !== undefined) body.message = messageForRequest(input.message);
  if (input.answers !== undefined && input.answers.length > 0) {
    body.answers = input.answers;
  }
  if (!requireMessage && input.message !== undefined && input.turnPolicy !== undefined) {
    body.turnPolicy = input.turnPolicy;
  }
  if (input.clientContext !== undefined) body.clientContext = input.clientContext;
  const outputSchema = serializeOutputSchema(input.outputSchema);
  if (outputSchema !== undefined) body.outputSchema = outputSchema;

  if (requireMessage && body.message === undefined) return null;
  if (body.message === undefined && body.answers === undefined) return null;
  return body;
}

interface EarlyStream {
  take(): PendingStream | undefined;
  release(): void;
  releaseAfter(ms: number): void;
}

const NO_EARLY_STREAM: EarlyStream = { take: () => undefined, release() {}, releaseAfter() {} };

function earlyStreamFromResponse(response: Response): EarlyStream {
  if (!response.body) {
    throw new ClientError(response.status, "Response body is null.", response.headers);
  }
  readMessageStreamVersion(response.headers);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    response.body?.cancel().catch(() => {});
  };
  const opened: OpenedStream = {
    body: response.body,
    close,
    headers: response.headers,
    tailIndex: undefined,
  };
  let pending: PendingStream | undefined = {
    cancel: close,
    opened: Promise.resolve(opened),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const take = () => {
    const taken = pending;
    pending = undefined;
    clearTimeout(timer);
    return taken;
  };
  const release = () => take()?.cancel();
  return {
    take,
    release,
    releaseAfter(ms) {
      if (pending === undefined) return;
      timer = setTimeout(release, ms);
      (timer as { unref?: () => void }).unref?.();
    },
  };
}

function earlyStream(open: (signal: AbortSignal) => Promise<OpenedStream>): EarlyStream {
  const controller = new AbortController();
  const opened = open(controller.signal).catch(() => undefined);
  let pending: PendingStream | undefined = {
    opened,
    cancel() {
      controller.abort();
      void opened.then((unused) => unused?.close());
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const take = () => {
    const taken = pending;
    pending = undefined;
    clearTimeout(timer);
    return taken;
  };
  const release = () => take()?.cancel();
  return {
    take,
    release,
    releaseAfter(ms) {
      if (pending === undefined) return;
      timer = setTimeout(release, ms);
      (timer as { unref?: () => void }).unref?.();
    },
  };
}
