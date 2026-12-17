import type { MessageContent } from "#shared/message-content.js";
import type { Delivery } from "#shared/delivery.js";
import { commandDelivery, getAttachedCommandDelivery } from "#channel/delivery.js";

import { type ChannelAdapter, seedChannelState } from "#channel/adapter.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";
import {
  createChannelDeliveryMetadata,
  type ChannelDeliverySource,
} from "#channel/delivery-metadata.js";
import type { SendPayload } from "#channel/routes.js";
import {
  normalizeSendInput,
  prepareSessionHistory,
  serializeFilePartsInMessage,
} from "#channel/send-input.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { createSession, sessionCallbackToTurnCaller, type Session } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { describeStrandedSession, SessionStrandedError } from "#shared/session-stranded-error.js";
import type {
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCallback,
  SessionCommand,
  TurnPolicy,
} from "#channel/types.js";
import { controlCommand, DEFAULT_TURN_POLICY, storedTurnPolicy } from "#channel/types.js";
import type { SessionControlOptions } from "#channel/types.js";
import { isReservedSessionCommandToken } from "#shared/session-inbox-address.js";
import { contextStorage } from "#context/container.js";
import { createLogger } from "#context/logging.js";
import {
  originHopLimitReached,
  readSessionOrigin,
  DEFAULT_ORIGIN_MAX_HOPS,
  SessionOriginHopLimitError,
} from "#shared/session-origin.js";
import { readSessionSchedule } from "#context/session-schedule.js";

interface BaseChannelAddressCreateOptions {
  readonly auth: SessionAuthContext | null;
  readonly history?: SendPayload["history"];
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly title?: string;
}

type ChannelAddressCreateOptions<TState = undefined> = [TState] extends [undefined]
  ? BaseChannelAddressCreateOptions
  : BaseChannelAddressCreateOptions & { readonly state?: Partial<TState> };

const log = createLogger("channel.address");

export const startsNewAddress: unique symbol = Symbol("eve.channel.startsNewAddress");

export interface StartsNewAddressOption {
  readonly [startsNewAddress]?: true;
}

interface BaseChannelAddressDeliveryOptions {
  readonly idempotencyKey?: string;
  readonly auth: SessionAuthContext | null;
  readonly callback?: SessionCallback;
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly title?: string;
  readonly turnPolicy?: TurnPolicy;
}

/**
 * Result of `create()`. `created` is `false` when another session already owned the address, or
 * won it concurrently; that session is returned unchanged and any `history` was not added.
 */
export interface ChannelCreateResult {
  readonly created: boolean;
  readonly session: Session;
}

export type ChannelAddressDeliveryOptions<TState = undefined> = [TState] extends [undefined]
  ? BaseChannelAddressDeliveryOptions
  : BaseChannelAddressDeliveryOptions & { readonly state?: Partial<TState> };

interface ChannelAddress<TState = undefined> {
  readonly continuationToken: string;
  create(options: ChannelAddressCreateOptions<TState>): Promise<ChannelCreateResult>;
  deliver(
    input: SendPayload,
    options: ChannelAddressDeliveryOptions<TState> & StartsNewAddressOption,
  ): Promise<Delivery>;
  send(
    message: MessageContent,
    options: ChannelAddressDeliveryOptions<TState> & StartsNewAddressOption,
  ): Promise<Delivery>;
  respond(
    answers: SendPayload["answers"],
    options: ChannelAddressDeliveryOptions<TState>,
  ): Promise<Delivery>;
  cancel(options?: { readonly turnId?: string | null } & SessionControlOptions): Promise<Delivery>;
  compact(options?: SessionControlOptions): Promise<Delivery>;
  clear(options?: SessionControlOptions): Promise<Delivery>;
  end(options?: { readonly reason?: string } & SessionControlOptions): Promise<Delivery>;
  resolveSession(): Promise<Session | undefined>;
}

type ChannelAddressFn<TState = undefined> = (continuationToken: string) => ChannelAddress<TState>;

export function createChannelAddress<TState = undefined>(input: {
  readonly adapter: ChannelAdapter<any>;
  readonly channelName: string;
  readonly continuationToken: string;
  readonly maxOriginHops?: number;
  readonly metadata?: ChannelDeliverySource;
  readonly runtime: Runtime;
  readonly turnPolicy?: TurnPolicy;
}): ChannelAddress<TState> {
  const metadata: Partial<ChannelDeliverySource> = input.metadata ?? {};
  const maxOriginHops = input.maxOriginHops ?? DEFAULT_ORIGIN_MAX_HOPS;
  const dropExhaustedOrigin = (auth: SessionAuthContext | null | undefined): void => {
    if (!originHopLimitReached(auth, maxOriginHops)) return;
    const origin = readSessionOrigin(auth ?? null);
    log.warn("origin hop limit reached; wake dropped", {
      channelName: input.channelName,
      continuationToken: input.continuationToken,
      maxOriginHops,
      originHops: origin?.hops,
      originKind: origin?.kind,
      originPrincipal: origin?.principal,
      principalId: auth?.principalId,
    });
    throw new SessionOriginHopLimitError(maxOriginHops);
  };
  const namespacedToken = `${input.channelName}:${input.continuationToken}`;
  if (isReservedSessionCommandToken(namespacedToken)) {
    throw new Error(`Channel address "${namespacedToken}" uses eve's reserved session namespace.`);
  }

  return {
    continuationToken: input.continuationToken,
    async deliver(sendInput, options) {
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      dropExhaustedOrigin(options.auth);
      const delivery = createChannelDeliveryMetadata({
        channelKind: `channel:${input.channelName}`,
        channelName: input.channelName,
        ...metadata,
      });
      const payload = withValidatedHistory(normalizeSendInput(sendInput));
      const caller = sessionCallbackToTurnCaller(options.callback);
      const store = contextStorage.getStore();
      const schedule = store === undefined ? undefined : readSessionSchedule(store);
      const commandWithoutCaller = {
        ...(schedule !== undefined && { schedule }),
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send" as const,
        payload: {
          ...payload,
          message: serializeFilePartsInMessage(payload.message),
        },
        requestId: metadata.requestId,
        ...(payload.message === undefined
          ? { turnPolicy: undefined }
          : storedTurnPolicy(options.turnPolicy ?? input.turnPolicy ?? DEFAULT_TURN_POLICY)),
      };
      const command: Extract<SessionCommand, { readonly kind: "send" }> =
        caller === undefined ? commandWithoutCaller : { ...commandWithoutCaller, caller };
      const state = (options as { readonly state?: TState }).state;
      const adapter = {
        ...input.adapter,
        state: seedChannelState(input.adapter.state, state as Record<string, unknown> | undefined),
      };
      const runInput: RunInput = {
        idempotencyKey: options.idempotencyKey,
        adapter,
        auth: options.auth,
        capabilities: { requestInput: true },
        callback: options.callback,
        channelName: input.channelName,
        continuationConflictCommand: command,
        continuationToken: namespacedToken,
        delivery,
        initiatorAuth: options.initiatorAuth,
        input: attachInputText(
          {
            context: payload.context,
            history: payload.history,
            message: serializeFilePartsInMessage(payload.message) ?? "",
            outputSchema: payload.outputSchema,
            state: payload.state,
          },
          readInputText(payload),
        ),
        requestId: metadata.requestId,
        title: options.title,
      };
      const answering = payload.answers !== undefined && payload.answers.length > 0;
      const result =
        options[startsNewAddress] === true && !answering
          ? undefined
          : await input.runtime.dispatchContinuation({
              command,
              continuationToken: namespacedToken,
              successor: runInput,
            });
      if (result?.status === "accepted")
        return commandDelivery(input.runtime, result, delivery.deliveryId);
      if (answering) {
        throw new SessionNotActiveError();
      }
      const started = await input.runtime.createSession(runInput);
      const attached = getAttachedCommandDelivery(started);
      if (attached !== undefined) return attached;
      return commandDelivery(
        input.runtime,
        { status: "accepted", sessionId: started.sessionId },
        delivery.deliveryId,
      );
    },
    async create(options) {
      dropExhaustedOrigin(options.auth);
      const history = prepareSessionHistory(options.history);
      const toSession = (sessionId: string) =>
        createSession(sessionId, input.runtime, { ...metadata, turnPolicy: input.turnPolicy });
      let owner: { readonly sessionId: string } | undefined;
      try {
        owner = await input.runtime.resolveContinuation(namespacedToken, { runnable: true });
      } catch (error) {
        if (!SessionStrandedError.is(error)) throw error;
        throw new SessionStrandedError(
          error.owner,
          describeStrandedSession(
            error.owner,
            "Call end() on the address, then create() again to start a session from your history.",
          ),
        );
      }
      if (owner !== undefined) return { created: false, session: toSession(owner.sessionId) };
      const state = (options as { readonly state?: TState }).state;
      const started = await input.runtime.createSession({
        adapter: {
          ...input.adapter,
          state: seedChannelState(
            input.adapter.state,
            state as Record<string, unknown> | undefined,
          ),
        },
        auth: options.auth,
        capabilities: { requestInput: true },
        channelName: input.channelName,
        continuationToken: namespacedToken,
        initiatorAuth: options.initiatorAuth,
        input: history === undefined ? {} : { history },
        requestId: metadata.requestId,
        title: options.title,
      });
      return {
        created: started.claimedContinuation !== false,
        session: toSession(started.sessionId),
      };
    },
    async send(message, options) {
      return await this.deliver({ message }, options);
    },
    async respond(answers, options) {
      if (answers === undefined || answers.length === 0) {
        throw new Error("respond() requires at least one answer.");
      }
      return await this.deliver({ answers }, options);
    },
    async cancel(options) {
      const command = controlCommand({ kind: "cancel" as const, turnId: options?.turnId }, options);
      const result = await input.runtime.dispatchContinuation({
        command,
        continuationToken: namespacedToken,
      });
      return commandDelivery(input.runtime, result, command.deliveryId);
    },
    async compact(options) {
      const command = controlCommand({ kind: "compact" as const }, options);
      const result = await input.runtime.dispatchContinuation({
        command,
        continuationToken: namespacedToken,
      });
      return commandDelivery(input.runtime, result, command.deliveryId);
    },
    async clear(options) {
      const command = controlCommand({ kind: "clear" as const }, options);
      const result = await input.runtime.dispatchContinuation({
        command,
        continuationToken: namespacedToken,
      });
      return commandDelivery(input.runtime, result, command.deliveryId);
    },
    async end(options) {
      const command = controlCommand({ kind: "reset" as const, reason: options?.reason }, options);
      const result = await input.runtime.dispatchContinuation({
        command,
        continuationToken: namespacedToken,
      });
      return commandDelivery(input.runtime, result, command.deliveryId, { follow: false });
    },
    async resolveSession() {
      const owner = await input.runtime.resolveContinuation(namespacedToken);
      return owner === undefined
        ? undefined
        : createSession(owner.sessionId, input.runtime, {
            ...metadata,
            turnPolicy: input.turnPolicy,
          });
    },
  };
}

export function createChannelAddressFn<TState = undefined>(input: {
  readonly adapter: ChannelAdapter<any>;
  readonly channelName: string;
  readonly maxOriginHops?: number;
  readonly metadata?: ChannelDeliverySource;
  readonly runtime: Runtime;
  readonly turnPolicy?: TurnPolicy;
}): ChannelAddressFn<TState> {
  return (continuationToken) => createChannelAddress({ ...input, continuationToken });
}

function withValidatedHistory(payload: SendPayload): SendPayload {
  const { history, ...rest } = payload;
  const validated = prepareSessionHistory(history);
  return validated === undefined ? rest : { ...rest, history: validated };
}
