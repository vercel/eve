import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import type { MessageContent } from "#shared/message-content.js";
import type { Delivery } from "#shared/delivery.js";

import type { ChannelAdapter } from "#channel/adapter.js";
import type { ChannelDeliverySource } from "#channel/delivery-metadata.js";
import { type ChannelCreateResult, createChannelAddressFn } from "#channel/channel-address.js";

export type { ChannelCreateResult } from "#channel/channel-address.js";
import { assertSendHasContent } from "#channel/send-input.js";
import type { SessionSendOptions, Session } from "#channel/session.js";
import type {
  Runtime,
  SessionAuthContext,
  TurnPolicy,
  SessionControlOptions,
} from "#channel/types.js";
import { type Answer, parseAnswers, type StrictAnswers } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { attachInputText } from "#shared/input-text.js";

/** Options for sending a message from a channel-local continuation address. */
export type ChannelSendOptions<TState = undefined> = SessionSendOptions & {
  /**
   * What the person typed or said, when `message` wraps it for the model, such as with a speaker
   * prefix. A pending question or approval resolves against this text instead of `message`. The
   * model still reads `message`.
   */
  readonly answerText?: string;
  readonly state?: Partial<TState>;
};

interface BaseChannelRespondOptions<TState = undefined> {
  /** Stable delivery identity, with the same scope and retention as `send()`. */
  readonly idempotencyKey?: string;
  readonly auth: SessionAuthContext | null;
  readonly outputSchema?: JsonObject;
  readonly context?: readonly string[];
  readonly state?: Partial<TState>;
}

/** Options for answering pending input requests at an existing continuation address. */
export type ChannelRespondOptions<TState = undefined> = BaseChannelRespondOptions<TState>;

/** Options for creating a session at a channel-local address without running a turn. */
export type ChannelCreateOptions<TState = undefined> = {
  readonly auth: SessionAuthContext | null;
  /** Prior conversation the session starts with; it joins history with the first message. */
  readonly history?: readonly SessionHistoryMessage[];
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly title?: string;
} & ([TState] extends [undefined] ? unknown : { readonly state: TState });

/** Dynamic handle for whichever session currently owns one channel-local address. */
export interface ChannelSource<TState = undefined> {
  /**
   * Creates a session that waits for its first message, without running a
   * turn. When another session owns the address, or claims it concurrently,
   * returns that session unchanged with `created: false`; its `history` was not
   * added. Throws `SessionStrandedError` when the owner is stranded; end the session at the
   * address, then create again.
   */
  create(options: ChannelCreateOptions<TState>): Promise<ChannelCreateResult>;
  /**
   * Starts or resumes a turn with a user message, or passes `undefined` with a non-empty
   * `options.context` array for a context-only delivery that queues behind open approvals without
   * steering them. May create a session.
   */
  send(message: MessageContent | undefined, options: ChannelSendOptions<TState>): Promise<Delivery>;
  /** Answers pending input requests. Never creates a session. */
  respond<const TResponses extends readonly Answer[]>(
    answers: StrictAnswers<TResponses>,
    options: ChannelRespondOptions<TState>,
  ): Promise<Delivery>;
  /** Cooperatively cancels the active turn without creating a session. */
  cancel(options?: { readonly turnId?: string | null } & SessionControlOptions): Promise<Delivery>;
  /** Queues context compaction without creating a session. */
  compact(options?: SessionControlOptions): Promise<Delivery>;
  /** Cancels a running turn and every working task, then clears model-message history in place. */
  clear(options?: SessionControlOptions): Promise<Delivery>;
  /** Retires the current owner without creating a replacement. */
  end(options?: { readonly reason?: string } & SessionControlOptions): Promise<Delivery>;
}

/** Binds a raw channel-local continuation address to its current-owner operations. */
export type ChannelFrom<TState = undefined> = (address: string) => ChannelSource<TState>;

/** Snapshots the session currently owning a channel-local continuation address. */
export type ChannelResolveSession = (address: string) => Promise<Session | undefined>;

/** Continuation operations passed to an authored channel's proactive `receive` hook. */
export interface ChannelReceiveContext<TState = undefined> {
  readonly from: ChannelFrom<TState>;
  readonly resolveSession: ChannelResolveSession;
}

/** Options for a message send already bound to one conversation. Omit `auth` to use the person who triggered the hook. */
export type BoundChannelSendOptions<TState = undefined> = Omit<
  ChannelSendOptions<TState>,
  "auth" | "state"
> & {
  readonly auth?: SessionAuthContext | null;
};

/** Options for an input response already bound to one conversation. Omit `auth` to use the person who triggered the hook. */
export type BoundChannelRespondOptions<TState = undefined> = Omit<
  ChannelRespondOptions<TState>,
  "auth"
> & {
  readonly auth?: SessionAuthContext | null;
};

/** Operations on whichever session currently owns one conversation, already bound to its address. */
export interface BoundChannelSessionOperations<TState = undefined> {
  /**
   * Starts or resumes a turn with a user message, or passes `undefined` with a non-empty
   * `options.context` array for a context-only delivery that queues behind open approvals without
   * steering them. Creates a session when none owns the conversation.
   */
  send(
    message: MessageContent | undefined,
    options?: BoundChannelSendOptions<TState>,
  ): Promise<Delivery>;
  /** Answers pending input requests. Never creates a session. */
  respond<const TResponses extends readonly Answer[]>(
    answers: StrictAnswers<TResponses>,
    options?: BoundChannelRespondOptions<TState>,
  ): Promise<Delivery>;
  /** Cooperatively cancels the active turn, or only `turnId` when given, without creating a session. */
  cancel(options?: { readonly turnId?: string }): Promise<Delivery>;
  /** Queues context compaction without creating a session. */
  compact(): Promise<Delivery>;
  /** Cancels a running turn and every working task, then clears model-message history in place. */
  clear(): Promise<Delivery>;
  /** Retires the current session without creating a replacement. The next message starts a new one. */
  end(options?: { readonly reason?: string }): Promise<Delivery>;
  /** Snapshots the session that currently owns the conversation, or `undefined` when none does. */
  resolveSession(): Promise<Session | undefined>;
  /**
   * Reads a token-free snapshot of the conversation's active turn without creating or waking a
   * session, or returns `undefined` when no session owns the conversation.
   */
  activeTurn(): Promise<ActiveTurnSnapshot | undefined>;
}

export function bindChannelSessionOperations<TState>(input: {
  readonly address: string | (() => Promise<string> | string);
  readonly defaultAuth: SessionAuthContext | null;
  readonly from: ChannelFrom<TState>;
  readonly resolveSession: ChannelResolveSession;
  readonly respondState?: (
    state: Partial<TState> | undefined,
    auth: SessionAuthContext | null,
  ) => Partial<TState> | undefined;
  readonly state: TState;
}): BoundChannelSessionOperations<TState> {
  const resolveAddress =
    typeof input.address === "string"
      ? async () => input.address as string
      : async () => await (input.address as () => Promise<string> | string)();
  const source = async () => input.from(await resolveAddress());
  const auth = (value: SessionAuthContext | null | undefined) =>
    value === undefined ? input.defaultAuth : value;

  return {
    async send(message, options = {}) {
      return await (
        await source()
      ).send(message, {
        ...options,
        auth: auth(options.auth),
        state: input.state,
      });
    },
    async respond(answers, options = {}) {
      const responder = auth(options.auth);
      return await (
        await source()
      ).respond(answers, {
        ...options,
        auth: responder,
        state: input.respondState?.(options.state, responder) ?? options.state,
      });
    },
    async cancel(options) {
      return await (await source()).cancel(options);
    },
    async compact() {
      return await (await source()).compact();
    },
    async clear() {
      return await (await source()).clear();
    },
    async end(options) {
      return await (await source()).end(options);
    },
    async resolveSession() {
      return await input.resolveSession(await resolveAddress());
    },
    async activeTurn() {
      const session = await input.resolveSession(await resolveAddress());
      if (session === undefined) return undefined;
      return await session.getTurnState();
    },
  };
}

export function createChannelOperations<TState = undefined>(input: {
  readonly adapter: ChannelAdapter<any>;
  readonly channelName: string;
  readonly metadata?: ChannelDeliverySource;
  readonly runtime: Runtime;
  readonly turnPolicy?: TurnPolicy;
}): ChannelReceiveContext<TState> {
  const channelAddress = createChannelAddressFn<TState>(input);

  return {
    from(address) {
      const bound = channelAddress(address);
      const source: ChannelSource<TState> = {
        async send(message, options) {
          assertSendHasContent(message, options.context);
          return await bound.deliver(
            attachInputText(
              {
                context: options.context,
                history: options.history,
                message,
                ...(options.metadata !== undefined && { metadata: options.metadata }),
                outputSchema: options.outputSchema,
                state: (options as { readonly state?: TState }).state,
              },
              options.answerText,
            ),
            options,
          );
        },
        async create(options) {
          return await bound.create(options);
        },
        async respond(answers, options) {
          if (answers.length === 0) {
            throw new Error("respond() requires at least one answer.");
          }
          const validatedAnswers = parseAnswers(answers);
          return await bound.deliver(
            {
              context: options.context,
              outputSchema: options.outputSchema,
              answers: validatedAnswers,
              state: options.state,
            },
            options,
          );
        },
        async cancel(options) {
          return await bound.cancel(options);
        },
        async compact(options) {
          return await bound.compact(options);
        },
        async clear(options) {
          return await bound.clear(options);
        },
        async end(options) {
          return await bound.end(options);
        },
      };
      return source;
    },
    async resolveSession(address) {
      return await channelAddress(address).resolveSession();
    },
  };
}
