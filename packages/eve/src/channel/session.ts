import { StreamDelivery } from "#client/delivery.js";
import { deliveryEvents } from "#client/delivery-events.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type { RemoteChildBinding } from "#execution/child-binding.js";
import type { SessionStreamTailInfo } from "#execution/session-line-store.js";
import type { SessionReader } from "#shared/session.js";
import type { Delivery } from "#shared/delivery.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { ContextAccessor } from "#context/key.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";
import {
  createChannelDeliveryMetadata,
  type ChannelDeliverySource,
} from "#channel/delivery-metadata.js";
import type { MessageContent } from "#shared/message-content.js";
import {
  controlCommand,
  DEFAULT_TURN_POLICY,
  storedTurnPolicy,
  type LineStreamOptions,
  type Runtime,
  type SessionAuthContext,
  type SessionCallback,
  type SessionCommand,
  type SessionCommandResult,
  type SessionControlOptions,
  type SessionStreamOptions,
  type TurnCaller,
  type TurnPolicy,
} from "#channel/types.js";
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
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { toChannelLocalContinuationToken } from "#shared/continuation-token.js";
import { attachClientContext, readClientContext } from "#internal/client-context.js";

/** Immutable-ID handle for one exact durable session. */
export interface Session extends SessionReader {
  send(message: MessageContent, options: SessionSendOptions): Promise<Delivery>;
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
  /** Opens the recorded stream. */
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

export const internalSession = (session: Session): InternalSession => session as InternalSession;

interface SessionDeliveryOptions {
  /** Stable delivery identity, deduplicated within this session's recent-key window. */
  readonly idempotencyKey?: string;
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly outputSchema?: JsonObject;
}

/** Options every server-side message send accepts. */
export interface SessionSendOptions {
  /** Who the session runs as. */
  readonly auth: SessionAuthContext | null;
  /** Strings added as user messages before the message, kept in session history. */
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message and its `context`. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Stable delivery identity deduplicated within the receiving session's recent-key window. */
  readonly idempotencyKey?: string;
  /** JSON Schema for a structured final answer. */
  readonly outputSchema?: JsonObject;
  /** Workflow run title for a session this send starts. */
  readonly title?: string;
  /** How the message treats a running turn, replacing the channel's `turnPolicy`. */
  readonly turnPolicy?: TurnPolicy;
}

const SESSION_SEND_OPTION_KEYS = Object.keys({
  auth: true,
  context: true,
  history: true,
  idempotencyKey: true,
  outputSchema: true,
  title: true,
  turnPolicy: true,
} satisfies Record<keyof SessionSendOptions, true>) as readonly (keyof SessionSendOptions)[];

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

interface InternalSessionDeliveryOptions extends SessionDeliveryOptions {
  readonly inbox?: string;
  readonly callback?: SessionCallback;
  readonly deliveryId?: string;
}

export function commandDelivery(
  runtime: Runtime,
  result: SessionCommandResult<Exclude<SessionCommand, { readonly kind: "prewarm" }>>,
  deliveryId: string,
  options: { readonly follow?: boolean } = {},
): Delivery {
  if (result.status !== "accepted" && result.status !== "reset") throw new SessionNotActiveError();
  const sessionId = result.status === "reset" ? result.previousSessionId : result.sessionId;
  return new StreamDelivery({
    inbox: "inbox" in result ? result.inbox : undefined,
    sessionId,
    deliveryId,
    createStream: async function* (read) {
      yield* deliveryEvents(
        await runtime.getEventStream(sessionId, { ...options, signal: read?.signal }),
        deliveryId,
        read?.signal,
      );
    },
  });
}

export function createSession(
  id: string,
  runtime: Runtime,
  metadata: Partial<ChannelDeliverySource> & { readonly turnPolicy?: TurnPolicy } = {},
): InternalSession {
  const dispatchSend = async (
    basePayload: Record<string, unknown>,
    options: SessionDeliveryOptions & { readonly title?: string; readonly turnPolicy?: TurnPolicy },
    includeTurnPolicy: boolean,
  ): Promise<Delivery> => {
    validateDeliveryIdempotencyKey(options.idempotencyKey);
    const internalOpts = options as InternalSessionDeliveryOptions;
    const baseDelivery = createChannelDeliveryMetadata({
      channelKind: "http",
      channelName: "http",
      ...metadata,
    });
    const delivery = internalOpts.deliveryId
      ? { ...baseDelivery, deliveryId: internalOpts.deliveryId }
      : baseDelivery;
    const caller = sessionCallbackToTurnCaller(internalOpts.callback);
    const payload = attachClientContext(
      {
        ...basePayload,
        ...(options.context !== undefined && { context: options.context }),
        ...(options.outputSchema !== undefined && { outputSchema: options.outputSchema }),
      },
      readClientContext(options),
    );
    const result = await runtime.dispatchSession({
      command: {
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send",
        payload,
        requestId: metadata.requestId,
        ...(includeTurnPolicy && {
          ...storedTurnPolicy(options.turnPolicy ?? metadata.turnPolicy ?? DEFAULT_TURN_POLICY),
          title: options.title,
        }),
        ...(caller !== undefined && { caller }),
      },
      sessionId: id,
      inbox: internalOpts.inbox,
    });
    return commandDelivery(runtime, result, delivery.deliveryId);
  };

  const dispatchControl = async <
    TCommand extends { readonly kind: "cancel" | "clear" | "compact" | "reset" },
  >(
    spec: TCommand,
    options?: SessionControlOptions,
    deliveryOpts?: { readonly follow?: boolean },
  ): Promise<Delivery> => {
    const command = controlCommand(spec, options);
    return commandDelivery(
      runtime,
      await runtime.dispatchSession({ command, sessionId: id }),
      command.deliveryId,
      deliveryOpts,
    );
  };

  return {
    id,
    async send(message, options) {
      const history = prepareSessionHistory(options.history);
      return await dispatchSend(
        {
          message: serializeFilePartsInMessage(message),
          ...(history !== undefined && { history }),
        },
        options,
        true,
      );
    },
    async respond(answers, options) {
      if (answers.length === 0) throw new Error("respond() requires at least one answer.");
      return await dispatchSend({ answers: parseAnswers(answers) }, options, false);
    },
    cancel: (options) => dispatchControl({ kind: "cancel", turnId: options?.turnId }, options),
    prewarm: () =>
      runtime.dispatchSession({
        command: { kind: "prewarm", targetDeploymentId: metadata.acceptedDeploymentId },
        sessionId: id,
      }),
    compact: (options) => dispatchControl({ kind: "compact" }, options),
    clear: (options) => dispatchControl({ kind: "clear" }, options),
    end: (options) =>
      dispatchControl({ kind: "reset", reason: options?.reason }, options, { follow: false }),
    stream(options?: SessionStreamOptions) {
      return {
        [Symbol.asyncIterator]() {
          let reader: Promise<ReadableStreamDefaultReader<SessionStreamEvent>> | undefined;
          return {
            async next() {
              reader ??= runtime.getEventStream(id, options).then((s) => s.getReader());
              const r = await (await reader).read();
              return r.done ? { done: true, value: undefined } : r;
            },
            async return() {
              await (await reader?.catch(() => undefined))?.cancel();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
    getLineStream: (options?: LineStreamOptions) => runtime.getLineStream(id, options),
    getStreamTailIndex: () => runtime.getStreamTailIndex(id),
    ...(runtime.getStreamTailInfo !== undefined && {
      getStreamTailInfo: () => runtime.getStreamTailInfo!(id),
    }),
    getStreamVersion: async () => await runtime.getStreamVersion?.(id),
    hasRunnableOwner: async () => (await runtime.hasRunnableOwner?.(id)) ?? true,
    getChildBinding: async (childSessionId: string) =>
      await runtime.readChildBinding?.(id, childSessionId),
  };
}

export const createAttachSessionFn =
  (
    runtime: Runtime,
    metadata: Partial<ChannelDeliverySource> & { readonly turnPolicy?: TurnPolicy } = {},
  ): ((sessionId: string) => Session) =>
  (sessionId) =>
    createSession(sessionId, runtime, metadata);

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
          ...(steeredBy?.length && { steeredBy }),
        };
      },
    },
    get continuation() {
      const currentToken = accessor.get(ContinuationTokenKey);
      if (!currentToken) return undefined;
      return {
        token: toChannelLocalContinuationToken(currentToken),
        alias(rawToken: string): void {
          if (!rawToken) throw new Error("A session alias requires a nonempty token.");
          const sep = currentToken.indexOf(":");
          if (sep <= 0) {
            throw new Error(
              "Cannot set session continuation token without an existing namespaced continuation token. Start the session with a placeholder continuationToken.",
            );
          }
          const token = `${currentToken.slice(0, sep + 1)}${rawToken}`;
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

/** @internal */
export const sessionCallbackToTurnCaller = (
  callback: SessionCallback | undefined,
): TurnCaller | undefined =>
  callback === undefined
    ? undefined
    : {
        callId: callback.callId,
        replyTo: { kind: "callback", token: callback.token, url: callback.url },
        subagentName: callback.subagentName,
      };
