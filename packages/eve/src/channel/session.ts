import type { RemoteChildBinding } from "#execution/child-binding.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import type { SessionReader } from "#shared/session.js";
import type { Delivery } from "#shared/delivery.js";
import { commandDelivery } from "#channel/delivery.js";
import {
  advanceObservedStreamIndex,
  isReceiptOnly,
  observedStreamIndex,
  observeStreamEvent,
  probeStreamStartIndex,
} from "#channel/stream-cursor.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import {
  validateCustomDataPayload,
  type EmitDataOptions,
} from "#protocol/session-events/families/data.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { ContextAccessor } from "#context/key.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";
import {
  createChannelDeliveryMetadata,
  type ChannelDeliverySource,
} from "#channel/delivery-metadata.js";
import type { MessageContent } from "#shared/message-content.js";
import type {
  LineStreamOptions,
  SessionStreamOptions,
  SessionControlOptions,
  Runtime,
  SessionAuthContext,
  SessionCallback,
  TurnPolicy,
  TurnCaller,
} from "#channel/types.js";
import { controlCommand, DEFAULT_TURN_POLICY, storedTurnPolicy } from "#channel/types.js";
import { prepareSessionHistory, serializeFilePartsInMessage } from "#channel/send-input.js";
import type { SessionAuth } from "#context/keys.js";
import type { ChannelContext } from "#shared/channel-context.js";
import {
  AuthKey,
  ContinuationHookTokensKey,
  ContinuationTokenKey,
  InitiatorAuthKey,
  SessionIdKey,
  SteeredByKey,
} from "#context/keys.js";
import { type Answer, type StrictAnswers, parseAnswers } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#internal/session-history.js";
import { toChannelLocalContinuationToken } from "#channel/continuation-token.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";

/** Immutable-ID handle for one exact durable session. */
export interface Session extends SessionReader {
  send(message: MessageContent, options: SessionSendOptions): Promise<Delivery>;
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
   * Opens the recorded stream. Following it throws `SessionStrandedError`
   * while its owner is stranded; `follow: false` reads recorded history up to
   * the current tail without inspecting or changing the session.
   */
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
}

export interface InternalSession extends Session {
  getChildBinding?(childSessionId: string): Promise<RemoteChildBinding | undefined>;
  getLineStream(options?: LineStreamOptions): Promise<ReadableStream<unknown>>;
  getStreamTailIndex(): Promise<number>;
  getStreamTailInfo?(): Promise<SessionStreamTailInfo>;
  getStreamVersion?(): Promise<string | undefined>;
  hasRunnableOwner(): Promise<boolean>;
}

export function internalSession(session: Session): InternalSession {
  return session as InternalSession;
}

interface SessionDeliveryOptions {
  /** Stable delivery identity, deduplicated within this session's recent-key window. */
  readonly idempotencyKey?: string;
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly outputSchema?: JsonObject;
}

/**
 * Options every server-side message send accepts: `Session.send()`,
 * `from(address).send()`, `to(channel, target).send()`, and the input a
 * channel's `receive()` hook gets.
 */
export interface SessionSendOptions {
  /** Who the session runs as. */
  readonly auth: SessionAuthContext | null;
  /** Strings added as user messages before the message, kept in session history. */
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message and its `context`. */
  readonly history?: readonly SessionHistoryMessage[];
  /**
   * Stable delivery identity. Deduplicated within the receiving session's recent-key window, which
   * every sender to that session shares, so make it unique across senders, for example by
   * prefixing the source. A threadless Slack target also derives its session from it.
   */
  readonly idempotencyKey?: string;
  /** JSON Schema for a structured final answer. */
  readonly outputSchema?: JsonObject;
  /** Workflow run title for a session this send starts. Defaults to one derived from the message. */
  readonly title?: string;
  /**
   * How the message treats a running turn. `{ mode: "steer", principal }` also decides what it
   * does to a turn that runs as someone else. Replaces the channel's `turnPolicy` as a whole.
   */
  readonly turnPolicy?: TurnPolicy;
}

const SESSION_SEND_OPTION_FIELDS: Record<keyof SessionSendOptions, true> = {
  auth: true,
  context: true,
  history: true,
  idempotencyKey: true,
  outputSchema: true,
  title: true,
  turnPolicy: true,
};

const SESSION_SEND_OPTION_KEYS = Object.keys(
  SESSION_SEND_OPTION_FIELDS,
) as readonly (keyof SessionSendOptions)[];

export function toSessionSendOptions(options: SessionSendOptions): SessionSendOptions {
  validateDeliveryIdempotencyKey(options.idempotencyKey);
  const picked: Partial<Record<keyof SessionSendOptions, unknown>> = {};
  for (const key of SESSION_SEND_OPTION_KEYS) {
    if (options[key] !== undefined) picked[key] = options[key];
  }
  return picked as SessionSendOptions;
}

/** Options for answering pending input requests through a fixed session handle. */
export type SessionRespondOptions = SessionDeliveryOptions;

/** Options for `Session.reply()`: who sent the reply, and its delivery identity. */
export type SessionReplyOptions = Pick<SessionSendOptions, "auth" | "idempotencyKey">;

interface InternalSessionDeliveryOptions extends SessionDeliveryOptions {
  readonly inbox?: string;
  readonly callback?: SessionCallback;
  readonly deliveryId?: string;
}

export function createSession(
  id: string,
  runtime: Runtime,
  metadata: Partial<ChannelDeliverySource> & {
    readonly turnPolicy?: TurnPolicy;
  } = {},
): InternalSession {
  const observeEvent = (event: SessionStreamEvent): void => {
    observeStreamEvent(runtime, id, event);
  };
  const deliveryOptions = async (
    canSkipPrefix: boolean,
    receiptOnly: boolean,
    extra: { readonly follow?: boolean } = {},
  ): Promise<{
    readonly follow?: boolean;
    readonly onEvent: (event: SessionStreamEvent) => void;
    readonly startIndex?: number;
  }> => {
    if (!canSkipPrefix) return { ...extra, onEvent: observeEvent };
    const cached = observedStreamIndex(runtime, id);
    if (cached !== undefined) {
      return { ...extra, onEvent: observeEvent, ...(cached > 0 && { startIndex: cached }) };
    }
    if (receiptOnly) return { ...extra, onEvent: observeEvent };
    const probed = await probeStreamStartIndex(runtime, id);
    return {
      ...extra,
      onEvent: observeEvent,
      ...(probed !== undefined && { startIndex: probed }),
    };
  };

  return {
    id,
    async send(message, options) {
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      const internalOptions = options as InternalSessionDeliveryOptions;
      const canSkipPrefix =
        options.idempotencyKey === undefined && internalOptions.deliveryId === undefined;
      const startOptions = await deliveryOptions(canSkipPrefix, isReceiptOnly(options));
      const delivery = createDelivery(metadata, internalOptions.deliveryId);
      const caller = sessionCallbackToTurnCaller(internalOptions.callback);
      const history = prepareSessionHistory(options.history);
      const payload = attachClientContext<{
        context?: readonly string[];
        history?: readonly SessionHistoryMessage[];
        message: MessageContent | undefined;
        outputSchema?: JsonObject;
      }>({ message: serializeFilePartsInMessage(message) }, readClientContext(options));
      if (options.context !== undefined) payload.context = options.context;
      if (history !== undefined) payload.history = history;
      if (options.outputSchema !== undefined) payload.outputSchema = options.outputSchema;
      const commandWithoutCaller = {
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send" as const,
        payload,
        requestId: metadata.requestId,
        ...storedTurnPolicy(options.turnPolicy ?? metadata.turnPolicy ?? DEFAULT_TURN_POLICY),
        title: options.title,
      };
      const result = await runtime.dispatchSession({
        command: caller === undefined ? commandWithoutCaller : { ...commandWithoutCaller, caller },
        sessionId: id,
        inbox: internalOptions.inbox,
      });
      return commandDelivery(runtime, result, delivery.deliveryId, startOptions);
    },
    async reply(text, options) {
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      if (typeof text !== "string" || text.trim().length === 0) {
        throw new Error("reply() requires nonempty text.");
      }
      const startOptions = await deliveryOptions(
        options.idempotencyKey === undefined,
        isReceiptOnly(options),
      );
      const delivery = createDelivery(metadata);
      const result = await runtime.dispatchSession({
        command: {
          idempotencyKey: options.idempotencyKey,
          auth: options.auth,
          delivery,
          kind: "send",
          payload: { message: text },
          reply: true,
          requestId: metadata.requestId,
          turnPolicy: "queue",
        },
        sessionId: id,
      });
      return commandDelivery(runtime, result, delivery.deliveryId, startOptions);
    },
    async respond(answers, options) {
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      if (answers.length === 0) {
        throw new Error("respond() requires at least one answer.");
      }
      const validatedAnswers = parseAnswers(answers);
      const internalOptions = options as InternalSessionDeliveryOptions;
      const canSkipPrefix =
        options.idempotencyKey === undefined && internalOptions.deliveryId === undefined;
      const startOptions = await deliveryOptions(canSkipPrefix, isReceiptOnly(options));
      const caller = sessionCallbackToTurnCaller(internalOptions.callback);
      const delivery = createDelivery(metadata, internalOptions.deliveryId);
      const payload = attachClientContext<{
        context?: readonly string[];
        answers: readonly Answer[];
        outputSchema?: JsonObject;
      }>({ answers: validatedAnswers }, readClientContext(options));
      if (options.context !== undefined) payload.context = options.context;
      if (options.outputSchema !== undefined) payload.outputSchema = options.outputSchema;
      const commandWithoutCaller = {
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send" as const,
        payload,
        requestId: metadata.requestId,
      };
      const result = await runtime.dispatchSession({
        command: caller === undefined ? commandWithoutCaller : { ...commandWithoutCaller, caller },
        sessionId: id,
        inbox: internalOptions.inbox,
      });
      return commandDelivery(runtime, result, delivery.deliveryId, startOptions);
    },
    async cancel(options) {
      const startOptions = await deliveryOptions(true, isReceiptOnly(options));
      const command = controlCommand({ kind: "cancel" as const, turnId: options?.turnId }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    async prewarm() {
      return await runtime.dispatchSession({
        command: { kind: "prewarm", targetDeploymentId: metadata.acceptedDeploymentId },
        sessionId: id,
      });
    },
    async compact(options) {
      const startOptions = await deliveryOptions(true, isReceiptOnly(options));
      const command = controlCommand({ kind: "compact" as const }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    async clear(options) {
      const startOptions = await deliveryOptions(true, isReceiptOnly(options));
      const command = controlCommand({ kind: "clear" as const }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    async end(options) {
      const startOptions = await deliveryOptions(true, isReceiptOnly(options), { follow: false });
      const command = controlCommand({ kind: "reset" as const, reason: options?.reason }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    emitData(kind: string, value: JsonValue, options?: Pick<EmitDataOptions, "id">) {
      return emitSessionData(runtime, id, kind, value, options);
    },
    stream(options?: SessionStreamOptions) {
      return {
        [Symbol.asyncIterator]() {
          let reader: Promise<ReadableStreamDefaultReader<SessionStreamEvent>> | undefined;
          return {
            async next() {
              reader ??= runtime.getEventStream(id, options).then((stream) => stream.getReader());
              const result = await (await reader).read();
              if (result.done) return { done: true, value: undefined };
              observeEvent(result.value);
              return result;
            },
            async return() {
              await (await reader?.catch(() => undefined))?.cancel();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
    async getLineStream(options?: LineStreamOptions) {
      return runtime.getLineStream(id, options);
    },
    async getStreamTailIndex() {
      const tailIndex = await runtime.getStreamTailIndex(id);
      if (typeof tailIndex === "number" && tailIndex >= 0) {
        advanceObservedStreamIndex(runtime, id, tailIndex + 1);
      }
      return tailIndex;
    },
    ...(runtime.getStreamTailInfo !== undefined && {
      getStreamTailInfo: async () => {
        const info = await runtime.getStreamTailInfo!(id);
        if (typeof info.tailIndex === "number" && info.tailIndex >= 0) {
          advanceObservedStreamIndex(runtime, id, info.tailIndex + 1);
        }
        return info;
      },
    }),
    async getStreamVersion() {
      return await runtime.getStreamVersion?.(id);
    },
    async hasRunnableOwner() {
      return (await runtime.hasRunnableOwner?.(id)) ?? true;
    },
    async getChildBinding(childSessionId: string) {
      return await runtime.readChildBinding?.(id, childSessionId);
    },
  };
}

export function createAttachSessionFn(
  runtime: Runtime,
  metadata: Partial<ChannelDeliverySource> & {
    readonly turnPolicy?: TurnPolicy;
  } = {},
): (sessionId: string) => Session {
  return (sessionId) => createSession(sessionId, runtime, metadata);
}

function createDelivery(metadata: Partial<ChannelDeliverySource>, deliveryId?: string) {
  const delivery = createChannelDeliveryMetadata({
    channelKind: "http",
    channelName: "http",
    ...metadata,
  });
  return deliveryId === undefined ? delivery : { ...delivery, deliveryId };
}

export function buildChannelContext(accessor: ContextAccessor): ChannelContext {
  return {
    session: {
      get id() {
        return accessor.get(SessionIdKey) ?? "";
      },
      get auth(): SessionAuth {
        const steeredBy = accessor.get(SteeredByKey);
        return {
          current: accessor.get(AuthKey) ?? null,
          initiator: accessor.get(InitiatorAuthKey) ?? null,
          ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
        };
      },
    },
    get continuation() {
      const currentToken = accessor.get(ContinuationTokenKey);
      if (currentToken === undefined || currentToken.length === 0) return undefined;
      return {
        token: toChannelLocalContinuationToken(currentToken),
        alias(rawToken: string): void {
          if (rawToken.length === 0) throw new Error("A session alias requires a nonempty token.");
          const token = namespaceContinuationToken(currentToken, rawToken);
          if (currentToken === token) return;
          accessor.set(ContinuationHookTokensKey, (claimed) => {
            const tokens = claimed ?? [currentToken];
            return tokens.includes(token) ? tokens : [...tokens, token];
          });
          accessor.set(ContinuationTokenKey, token);
        },
      };
    },
  };
}

function namespaceContinuationToken(currentToken: string, rawToken: string): string {
  const separatorIndex = currentToken.indexOf(":");
  if (separatorIndex <= 0) {
    throw new Error(
      "Cannot set session continuation token without an existing namespaced " +
        "continuation token. Start the session with a placeholder continuationToken.",
    );
  }
  return `${currentToken.slice(0, separatorIndex + 1)}${rawToken}`;
}

/** @internal */
export function sessionCallbackToTurnCaller(
  callback: SessionCallback | undefined,
): TurnCaller | undefined {
  return callback === undefined
    ? undefined
    : {
        callId: callback.callId,
        replyTo: { kind: "callback", token: callback.token, url: callback.url },
        subagentName: callback.subagentName,
      };
}

export async function emitSessionData(
  runtime: Pick<Runtime, "dispatchSession">,
  sessionId: string,
  kind: string,
  value: JsonValue,
  options?: Pick<EmitDataOptions, "id">,
): Promise<void> {
  const data = validateCustomDataPayload(kind, value, options);
  const result = await runtime.dispatchSession({
    command: { kind: "emit-data", data },
    sessionId,
  });
  if (result.status !== "accepted") {
    throw new SessionNotActiveError();
  }
}
