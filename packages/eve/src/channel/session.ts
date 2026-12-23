import type { RemoteChildBinding } from "#execution/child-binding.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { createChildSessionReader } from "#channel/child-session-reader.js";
import type { Session, SessionReplyOptions, SessionRespondOptions } from "#shared/session.js";
export type { Session, SessionReplyOptions, SessionRespondOptions };
import { commandDelivery } from "#channel/delivery.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { isProgressType } from "#protocol/session-events/catalog.js";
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
  Runtime,
  SessionCallback,
  TurnPolicy,
  TurnCaller,
} from "#channel/types.js";
import { controlCommand, DEFAULT_TURN_POLICY, storedTurnPolicy } from "#channel/types.js";
import {
  assertSendHasContent,
  prepareSessionHistory,
  serializeFilePartsInMessage,
} from "#channel/send-input.js";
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
import { type Answer, parseAnswers } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionSendOptions } from "#shared/session-types.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { toChannelLocalContinuationToken } from "#channel/continuation-token.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { IDLE_ACTIVE_TURN } from "#shared/active-turn.js";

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

export type { SessionSendOptions };

const SESSION_SEND_OPTION_FIELDS: Record<keyof SessionSendOptions, true> = {
  auth: true,
  context: true,
  history: true,
  idempotencyKey: true,
  metadata: true,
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

interface InternalSessionDeliveryOptions extends SessionRespondOptions {
  readonly inbox?: string;
  readonly callback?: SessionCallback;
  readonly deliveryId?: string;
}

export function createSession(
  id: string,
  runtime: Runtime,
  metadata: Partial<ChannelDeliverySource> & {
    readonly preserveAuthAttributes?: readonly string[];
    readonly turnPolicy?: TurnPolicy;
  } = {},
): InternalSession {
  let observedStreamIndex = 0;
  const observeEvent = (event: SessionStreamEvent): void => {
    if (event.meta?.endOfLine !== true || isProgressType(event.type)) return;
    const nextIndex = event.meta.position.line + 1;
    if (nextIndex > observedStreamIndex) observedStreamIndex = nextIndex;
  };
  const deliveryOptions = (
    canSkipPrefix: boolean,
    extra: { readonly follow?: boolean } = {},
  ): {
    readonly follow?: boolean;
    readonly onEvent: (event: SessionStreamEvent) => void;
    readonly startIndex?: number;
  } => ({
    ...extra,
    onEvent: observeEvent,
    ...(canSkipPrefix && observedStreamIndex > 0 && { startIndex: observedStreamIndex }),
  });

  const preserveAuth = metadata.preserveAuthAttributes?.length
    ? { preserveAuthAttributes: metadata.preserveAuthAttributes }
    : undefined;

  const openSessionStream = (
    targetSessionId: string,
    options?: SessionStreamOptions,
    onEvent?: (event: SessionStreamEvent) => void,
  ): AsyncIterable<SessionStreamEvent> => ({
    [Symbol.asyncIterator]() {
      let reader: Promise<ReadableStreamDefaultReader<SessionStreamEvent>> | undefined;
      return {
        async next() {
          reader ??= runtime
            .getEventStream(targetSessionId, options)
            .then((stream) => stream.getReader());
          const result = await (await reader).read();
          if (result.done) return { done: true, value: undefined };
          onEvent?.(result.value);
          return result;
        },
        async return() {
          await (await reader?.catch(() => undefined))?.cancel();
          return { done: true, value: undefined };
        },
      };
    },
  });

  const agent = createChildSessionReader(
    (targetSessionId, streamOptions) => openSessionStream(targetSessionId, streamOptions),
    {
      parentSessionId: id,
      readChildBinding: runtime.readChildBinding
        ? (parentId, childId) => runtime.readChildBinding!(parentId, childId)
        : undefined,
    },
  );

  return {
    agent,
    id,
    async send(message, options) {
      assertSendHasContent(message, options.context);
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      const internalOptions = options as InternalSessionDeliveryOptions;
      const canSkipPrefix =
        options.idempotencyKey === undefined && internalOptions.deliveryId === undefined;
      const startOptions = deliveryOptions(canSkipPrefix);
      const delivery = createDelivery(metadata, internalOptions.deliveryId);
      const caller = sessionCallbackToTurnCaller(internalOptions.callback);
      const history = prepareSessionHistory(options.history);
      const payload = attachClientContext<{
        context?: readonly string[];
        history?: readonly SessionHistoryMessage[];
        message: MessageContent | undefined;
        metadata?: JsonObject;
        outputSchema?: JsonObject;
      }>({ message: serializeFilePartsInMessage(message) }, readClientContext(options));
      if (options.context !== undefined) payload.context = options.context;
      if (history !== undefined) payload.history = history;
      if (options.metadata !== undefined) payload.metadata = options.metadata;
      if (options.outputSchema !== undefined) payload.outputSchema = options.outputSchema;
      const commandWithoutCaller = {
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send" as const,
        payload,
        ...preserveAuth,
        requestId: metadata.requestId,
        ...(message === undefined
          ? { turnPolicy: undefined }
          : storedTurnPolicy(options.turnPolicy ?? metadata.turnPolicy ?? DEFAULT_TURN_POLICY)),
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
      const startOptions = deliveryOptions(options.idempotencyKey === undefined);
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
      const startOptions = deliveryOptions(canSkipPrefix);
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
        ...preserveAuth,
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
      const startOptions = deliveryOptions(true);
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
      const startOptions = deliveryOptions(true);
      const command = controlCommand({ kind: "compact" as const }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    async clear(options) {
      const startOptions = deliveryOptions(true);
      const command = controlCommand({ kind: "clear" as const }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    async end(options) {
      const startOptions = deliveryOptions(true, { follow: false });
      const command = controlCommand({ kind: "reset" as const, reason: options?.reason }, options);
      const result = await runtime.dispatchSession({ command, sessionId: id });
      return commandDelivery(runtime, result, command.deliveryId, startOptions);
    },
    emitData(kind: string, value: JsonValue, options?: Pick<EmitDataOptions, "id">) {
      return emitSessionData(runtime, id, kind, value, options);
    },
    async getTurnState() {
      if (runtime.getTurnState !== undefined) {
        return await runtime.getTurnState(id);
      }
      return IDLE_ACTIVE_TURN;
    },
    stream(options?: SessionStreamOptions) {
      return openSessionStream(id, options, observeEvent);
    },
    async getLineStream(options?: LineStreamOptions) {
      return runtime.getLineStream(id, options);
    },
    async getStreamTailIndex() {
      return runtime.getStreamTailIndex(id);
    },
    ...(runtime.getStreamTailInfo !== undefined && {
      getStreamTailInfo: () => runtime.getStreamTailInfo!(id),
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
    readonly preserveAuthAttributes?: readonly string[];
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
