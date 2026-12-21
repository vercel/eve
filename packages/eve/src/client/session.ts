import type { SessionHandle } from "#shared/session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { throwIfAborted } from "#client/abort-signal.js";
import { deliveryEvents } from "#client/delivery-events.js";
import { EVE_DELIVERY_ID_HEADER, EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import { cancelUnlockedStream } from "#client/ndjson.js";
import {
  EVE_SESSION_ROUTE_PATH,
  createEveSessionFilesRoutePath,
  createEveSessionRoutePath,
  createEveSessionStreamRoutePath,
} from "#protocol/routes.js";
import { z } from "#compiled/zod/index.js";
import { ClientAgentSession } from "#client/agent-session.js";
import { ClientError, createClientError } from "#client/client-error.js";
import { messageForRequest } from "#client/file-parts.js";
import { StreamDelivery, type ClientSendReceipt, type Delivery } from "#client/delivery.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  DEFAULT_STREAM_RECONNECT_POLICY,
  followStreamIterable,
  openStreamBody,
  openedStreamFromResponse,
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
  ClientCredentialsPolicy,
  ClientSessionState,
  ClientRedirectPolicy,
  CreateSessionOptions,
  RespondTurnOptions,
  SendTurnInput,
  SendTurnOptions,
  SendTurnPayload,
  SessionSnapshot,
  SessionStreamOptions,
  UploadFileInput,
  UploadFileOptions,
  UploadedFile,
} from "#client/types.js";

const SESSION_SEND_RETRY_BASE_DELAY_MS = 250;
const SESSION_SEND_RETRY_MAX_DELAY_MS = 2_000;
const SESSION_SEND_READY_TIMEOUT_MS = 20_000;
const followSession = Symbol("followClientSession");
const sendFollowed = Symbol("sendFollowedClientSession");
const SEND_STREAM_HOLD_MS = 10_000;
const inlinePostStream = new WeakSet<ClientSessionContext>();
const SessionUploadResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().min(1),
  data: z.string().min(1),
  mediaType: z.string().min(1),
  filename: z.string().min(1).optional(),
  size: z.number().int().nonnegative(),
});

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
  readonly credentials?: ClientCredentialsPolicy;
  readonly fetch?: typeof fetch;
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
    const canStreamInline = input.signal === undefined;
    const response = await postTurn(
      context,
      EVE_SESSION_ROUTE_PATH,
      input,
      true,
      input.stubs,
      undefined,
      undefined,
      canStreamInline ? 0 : undefined,
    );
    const acceptedAt = Date.now();
    const { deliveryId, early, sessionId } = await acceptTurnResponse(context, response);
    const session = new ClientSession(context, { sessionId, streamIndex: 0 });
    const receipt = { deliveryId, startedAt, notReadyMs: 0, acceptedAt };

    return {
      delivery: session.#messageResponse<TOutput>(input, 0, deliveryId, receipt, early),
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

  /** Uploads a binary file to this active session and returns a file part for `send()`. */
  async uploadFile(file: UploadFileInput, options: UploadFileOptions = {}): Promise<UploadedFile> {
    throwIfAborted(options.signal);
    const rawFilename =
      options.filename ?? ("name" in file && typeof file.name === "string" ? file.name : undefined);
    const filename = rawFilename !== undefined && rawFilename.length > 0 ? rawFilename : undefined;
    const declaredType =
      options.mediaType ?? ("type" in file && typeof file.type === "string" ? file.type : "");
    const mediaType = declaredType.trim() || "application/octet-stream";
    const headers = await this.#context.resolveHeaders(options.headers);
    headers.set("content-type", mediaType);
    const url = createClientUrl(
      this.#context.baseUrl,
      createEveSessionFilesRoutePath(this.#state.sessionId),
      filename === undefined ? undefined : { filename },
    );
    const body: RequestInit["body"] = file instanceof Uint8Array ? new Uint8Array(file) : file;
    const fetchImpl: typeof fetch =
      this.#context.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const response = await fetchImpl(url, {
      body,
      headers,
      method: "POST",
      credentials: this.#context.credentials,
      redirect: this.#context.redirect,
      signal: options.signal ?? null,
    });
    const text = await response.text();
    if (!response.ok) throw createClientError(response.status, text, response.headers);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Upload route returned invalid JSON (${response.status}).`);
    }
    const parsed = SessionUploadResponseSchema.safeParse(payload);
    if (!parsed.success) throw new Error("Upload route returned an invalid response.");
    return {
      type: "file",
      id: parsed.data.id,
      data: parsed.data.data,
      mediaType: parsed.data.mediaType,
      ...(parsed.data.filename !== undefined && { filename: parsed.data.filename }),
      size: parsed.data.size,
    };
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
    const canStreamInline = opensStream && initialStreamIndex >= 0 && input.signal === undefined;
    const shouldOpenEarly =
      opensStream && (!canStreamInline || !inlinePostStream.has(this.#context));
    let early: EarlyStream = NO_EARLY_STREAM;
    let response: Response;
    let timing: Omit<ClientSendReceipt, "deliveryId">;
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
        canStreamInline ? initialStreamIndex : undefined,
      ));
    } catch (error) {
      early.release();
      throw error;
    }
    const accepted = await acceptTurnResponse(this.#context, response, {
      expectedSessionId: this.#state.sessionId,
      fallbackInbox: this.#state.inbox,
      priorEarly: early,
    });
    this.#state = { ...this.#state, inbox: accepted.inbox };
    return this.#messageResponse<TOutput>(
      input,
      initialStreamIndex,
      accepted.deliveryId,
      { ...timing, deliveryId: accepted.deliveryId },
      accepted.early,
    );
  }

  #openEarlyStream(startIndex: number, input: SendTurnOptions): EarlyStream {
    return earlyStream((signal) =>
      openStreamBody({
        baseUrl: this.#context.baseUrl,
        fetch: this.#context.fetch,
        path: createEveSessionStreamRoutePath(this.#state.sessionId),
        credentials: this.#context.credentials,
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
    input: SendTurnPayload,
    initialStreamIndex: number,
    deliveryId: string,
    receipt: ClientSendReceipt,
    early: EarlyStream,
  ): Delivery<TOutput> {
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
      fetch: this.#context.fetch,
      resolveHeaders: () => this.#context.resolveHeaders(input.resolveHeaders?.() ?? input.headers),
      path: createEveSessionStreamRoutePath(this.#state.sessionId),
      credentials: this.#context.credentials,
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
  streamStartIndex?: number,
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
        streamStartIndex,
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
  const fetchImpl: typeof fetch = context.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const response = await fetchImpl(createClientUrl(context.baseUrl, EVE_SESSION_ROUTE_PATH), {
    body,
    headers,
    method: "POST",
    credentials: context.credentials,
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
  streamStartIndex?: number,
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
  if (streamStartIndex !== undefined && !headers.has("accept")) {
    headers.set("accept", "application/x-ndjson, application/json");
  }
  const fetchImpl: typeof fetch = context.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const sent = fetchImpl(
    createClientUrl(
      context.baseUrl,
      path,
      streamStartIndex === undefined ? undefined : { startIndex: String(streamStartIndex) },
    ),
    {
      body: JSON.stringify(body),
      headers,
      method: "POST",
      credentials: context.credentials,
      redirect: context.redirect,
      signal: input.signal ?? null,
    },
  );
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

async function acceptTurnResponse(
  context: ClientSessionContext,
  response: Response,
  options: {
    readonly expectedSessionId?: string;
    readonly fallbackInbox?: string;
    readonly priorEarly?: EarlyStream;
  } = {},
): Promise<{
  readonly deliveryId: string;
  readonly early: EarlyStream;
  readonly inbox?: string;
  readonly sessionId: string;
}> {
  const streaming = isNdjsonStreamResponse(response);
  let early = options.priorEarly ?? NO_EARLY_STREAM;
  try {
    const accepted = streaming
      ? {
          deliveryId: response.headers.get(EVE_DELIVERY_ID_HEADER)?.trim() || undefined,
          inbox: options.fallbackInbox,
          sessionId:
            response.headers.get(EVE_SESSION_ID_HEADER)?.trim() || options.expectedSessionId,
        }
      : await readAcceptedMessage(response, options.expectedSessionId);
    if (!accepted.sessionId) {
      throw new Error("Message route did not return a session id.");
    }
    if (
      options.expectedSessionId !== undefined &&
      accepted.sessionId !== options.expectedSessionId
    ) {
      throw new Error("Message route returned a different session id.");
    }
    if (accepted.deliveryId === undefined) {
      throw new Error(
        "Message route did not return a delivery id. Update the server before sending with this client.",
      );
    }
    if (streaming) {
      const adopted = earlyStreamFromResponse(response);
      inlinePostStream.add(context);
      early.release();
      early = adopted;
    }
    early.releaseAfter(SEND_STREAM_HOLD_MS);
    return {
      deliveryId: accepted.deliveryId,
      early,
      inbox: accepted.inbox,
      sessionId: accepted.sessionId,
    };
  } catch (error) {
    early.release();
    if (streaming) cancelUnlockedStream(response.body);
    throw error;
  }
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
  if ("metadata" in input && input.metadata !== undefined) body.metadata = input.metadata;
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

function holdEarlyStream(initial: PendingStream): EarlyStream {
  let pending: PendingStream | undefined = initial;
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

function earlyStreamFromResponse(response: Response): EarlyStream {
  const opened = openedStreamFromResponse(response);
  return holdEarlyStream({
    cancel: opened.close,
    opened: Promise.resolve(opened),
  });
}

function earlyStream(open: (signal: AbortSignal) => Promise<OpenedStream>): EarlyStream {
  const controller = new AbortController();
  const opened = open(controller.signal).catch(() => undefined);
  return holdEarlyStream({
    opened,
    cancel() {
      controller.abort();
      void opened.then((unused) => unused?.close());
    },
  });
}
