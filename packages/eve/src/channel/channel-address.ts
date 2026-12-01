import type { MessageContent } from "#shared/message-content.js";
import type { Delivery } from "#shared/delivery.js";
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
import { attachInputText, readInputText } from "#internal/input-text.js";
import {
  commandDelivery,
  createSession,
  sessionCallbackToTurnCaller,
  type Session,
} from "#channel/session.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import { describeStrandedSession, SessionStrandedError } from "#channel/session-stranded-error.js";
import {
  controlCommand,
  DEFAULT_TURN_POLICY,
  storedTurnPolicy,
  type RunInput,
  type Runtime,
  type SessionAuthContext,
  type SessionCallback,
  type SessionCommand,
  type SessionControlOptions,
  type TurnPolicy,
} from "#channel/types.js";
import { isReservedSessionCommandToken } from "#execution/session-inbox/address.js";
import { contextStorage } from "#context/container.js";
import { readSessionSchedule } from "#context/session-schedule.js";

export const startsNewAddress: unique symbol = Symbol("eve.channel.startsNewAddress");

export interface StartsNewAddressOption {
  readonly [startsNewAddress]?: true;
}

/** Result of `create()`: `created` is `false` when a session already owned the address. */
export interface ChannelCreateResult {
  readonly created: boolean;
  readonly session: Session;
}

type WithOptionalState<TBase, TState> = [TState] extends [undefined]
  ? TBase
  : TBase & { readonly state?: Partial<TState> };

type ChannelAddressCreateOptions<TState = undefined> = WithOptionalState<
  {
    readonly auth: SessionAuthContext | null;
    readonly history?: SendPayload["history"];
    readonly initiatorAuth?: SessionAuthContext | null;
    readonly title?: string;
  },
  TState
>;

export type ChannelAddressDeliveryOptions<TState = undefined> = WithOptionalState<
  {
    readonly idempotencyKey?: string;
    readonly auth: SessionAuthContext | null;
    readonly callback?: SessionCallback;
    readonly initiatorAuth?: SessionAuthContext | null;
    readonly title?: string;
    readonly turnPolicy?: TurnPolicy;
  },
  TState
>;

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

export function createChannelAddress<TState = undefined>(input: {
  readonly adapter: ChannelAdapter<any>;
  readonly channelName: string;
  readonly continuationToken: string;
  readonly metadata?: ChannelDeliverySource;
  readonly runtime: Runtime;
  readonly turnPolicy?: TurnPolicy;
}): ChannelAddress<TState> {
  const metadata: Partial<ChannelDeliverySource> = input.metadata ?? {};
  const namespacedToken = `${input.channelName}:${input.continuationToken}`;
  if (isReservedSessionCommandToken(namespacedToken)) {
    throw new Error(`Channel address "${namespacedToken}" uses eve's reserved session namespace.`);
  }
  const toSession = (sessionId: string) =>
    createSession(sessionId, input.runtime, { ...metadata, turnPolicy: input.turnPolicy });
  const seededAdapter = (options: unknown) => ({
    ...input.adapter,
    state: seedChannelState(
      input.adapter.state,
      (options as { readonly state?: Record<string, unknown> }).state,
    ),
  });
  const dispatchControl = async <
    TCommand extends { readonly kind: "cancel" | "clear" | "compact" | "reset" },
  >(
    spec: TCommand,
    options?: SessionControlOptions,
    deliveryOpts?: { readonly follow?: boolean },
  ): Promise<Delivery> => {
    const command = controlCommand(spec, options);
    const result = await input.runtime.dispatchContinuation({
      command,
      continuationToken: namespacedToken,
    });
    return commandDelivery(input.runtime, result, command.deliveryId, deliveryOpts);
  };

  return {
    continuationToken: input.continuationToken,
    async deliver(sendInput, options) {
      validateDeliveryIdempotencyKey(options.idempotencyKey);
      const delivery = createChannelDeliveryMetadata({
        channelKind: `channel:${input.channelName}`,
        channelName: input.channelName,
        ...metadata,
      });
      const { history: rawHistory, ...rest } = normalizeSendInput(sendInput);
      const validatedHistory = prepareSessionHistory(rawHistory);
      const payload: SendPayload = validatedHistory ? { ...rest, history: validatedHistory } : rest;
      const caller = sessionCallbackToTurnCaller(options.callback);
      const store = contextStorage.getStore();
      const schedule = store ? readSessionSchedule(store) : undefined;
      const serializedMessage = serializeFilePartsInMessage(payload.message);
      const turnFields =
        payload.message === undefined
          ? { turnPolicy: undefined }
          : storedTurnPolicy(options.turnPolicy ?? input.turnPolicy ?? DEFAULT_TURN_POLICY);
      const command: Extract<SessionCommand, { readonly kind: "send" }> = {
        ...(schedule !== undefined && { schedule }),
        idempotencyKey: options.idempotencyKey,
        auth: options.auth,
        delivery,
        kind: "send",
        payload: { ...payload, message: serializedMessage },
        requestId: metadata.requestId,
        ...turnFields,
        ...(caller !== undefined && { caller }),
      };
      const runInput: RunInput = {
        idempotencyKey: options.idempotencyKey,
        adapter: seededAdapter(options),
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
            message: serializedMessage ?? "",
            outputSchema: payload.outputSchema,
            state: payload.state,
          },
          readInputText(payload),
        ),
        requestId: metadata.requestId,
        title: options.title,
      };
      const answering = Boolean(payload.answers?.length);
      const result =
        options[startsNewAddress] === true && !answering
          ? undefined
          : await input.runtime.dispatchContinuation({
              command,
              continuationToken: namespacedToken,
              successor: runInput,
            });
      if (result?.status === "accepted") {
        return commandDelivery(input.runtime, result, delivery.deliveryId);
      }
      if (answering) throw new SessionNotActiveError();
      const started = await input.runtime.createSession(runInput);
      return commandDelivery(
        input.runtime,
        { status: "accepted", sessionId: started.sessionId },
        delivery.deliveryId,
      );
    },
    async create(options) {
      const history = prepareSessionHistory(options.history);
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
      if (owner) return { created: false, session: toSession(owner.sessionId) };
      const started = await input.runtime.createSession({
        adapter: seededAdapter(options),
        auth: options.auth,
        capabilities: { requestInput: true },
        channelName: input.channelName,
        continuationToken: namespacedToken,
        initiatorAuth: options.initiatorAuth,
        input: history ? { history } : {},
        requestId: metadata.requestId,
        title: options.title,
      });
      return {
        created: started.claimedContinuation !== false,
        session: toSession(started.sessionId),
      };
    },
    send(message, options) {
      return this.deliver({ message }, options);
    },
    async respond(answers, options) {
      if (!answers?.length) throw new Error("respond() requires at least one answer.");
      return await this.deliver({ answers }, options);
    },
    cancel: (options) => dispatchControl({ kind: "cancel", turnId: options?.turnId }, options),
    compact: (options) => dispatchControl({ kind: "compact" }, options),
    clear: (options) => dispatchControl({ kind: "clear" }, options),
    end: (options) =>
      dispatchControl({ kind: "reset", reason: options?.reason }, options, { follow: false }),
    async resolveSession() {
      const owner = await input.runtime.resolveContinuation(namespacedToken);
      return owner ? toSession(owner.sessionId) : undefined;
    },
  };
}

export function createChannelAddressFn<TState = undefined>(input: {
  readonly adapter: ChannelAdapter<any>;
  readonly channelName: string;
  readonly metadata?: ChannelDeliverySource;
  readonly runtime: Runtime;
  readonly turnPolicy?: TurnPolicy;
}): (continuationToken: string) => ChannelAddress<TState> {
  return (continuationToken) => createChannelAddress({ ...input, continuationToken });
}
