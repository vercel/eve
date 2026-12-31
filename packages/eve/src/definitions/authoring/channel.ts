import {
  authoringEventTypes,
  type AuthoringEventType,
} from "#protocol/session-events/authoring.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type {
  ChannelAdapter,
  ChannelInstrumentationMetadata,
  CommittedLine,
} from "#channel/adapter.js";
export type { CommittedLine } from "#channel/adapter.js";
import type { ChannelAudienceProjector } from "#channel/audience.js";
import type { ChannelSpaceProjector } from "#channel/space.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
export type { ChannelDelivery } from "#shared/channel-delivery.js";
import { defaultDeliverResult } from "#channel/adapter.js";
import { createBackgroundWork } from "#channel/background-work.js";
import { FORWARDED_BY_ATTRIBUTE } from "#channel/forwarded-principal.js";
import { mergeUploadPolicy } from "#channel/upload-policy.js";
import {
  CHANNEL_SENTINEL,
  type ChannelReference,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { normalizeChannelCors, type ChannelCorsOptions } from "#channel/cors.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import type {
  ChannelCreateOptions,
  ChannelCreateResult,
  ChannelFrom,
  ChannelReceiveContext,
  ChannelResolveSession,
  ChannelRespondOptions,
  ChannelSendOptions,
  ChannelSource,
} from "#channel/channel-operations.js";
import type { RouteDefinition } from "#channel/routes.js";
import type { ChannelContext, ChannelContinuationOps } from "#shared/channel-context.js";
export type { ChannelContext, ChannelContinuationOps } from "#shared/channel-context.js";
import type { Delivery } from "#shared/delivery.js";
export type { Delivery, DeliveryResult } from "#shared/delivery.js";
export { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { DeliverPayload, TurnPolicy } from "#channel/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import type { SessionContext } from "#definitions/authoring/callback-context.js";
import type { FactPosition } from "#protocol/session-events/envelope.js";
import { snapshotOf, type SessionView } from "#protocol/session-projection/session-view.js";
import { currentView } from "#harness/session-machine/current.js";
import { assertKnownEventKey } from "#definitions/authoring/removed-event-keys.js";
import type { GenericChannelDefinition, GenericReceiveInput } from "#shared/channel-definition.js";

declare const CHANNEL_METADATA_TYPE: unique symbol;

export type {
  CancelTurnResult,
  ClearSessionResult,
  CompactSessionResult,
  EndSessionResult,
  PrincipalPolicy,
  SessionCallback,
  TurnMode,
  TurnPolicy,
} from "#channel/types.js";
export { SessionStrandedError } from "#shared/session-stranded-error.js";
export type { Session } from "#channel/session.js";
export type {
  ActiveTurnSnapshot,
  ActiveTurnTaskSummary,
  ActiveTurnWaitKind,
} from "#shared/active-turn.js";
export type { ChannelAudience } from "#shared/channel-audience.js";
export type {
  AudienceCaller,
  AudienceContext,
  ConversationContext,
  ConversationEnvironment,
  ConversationSpace,
  ConversationSpaceContext,
  ConversationSpaceType,
  ConversationSpaceVisibility,
} from "#context/conversation-context.js";
export type {
  SessionReplyOptions,
  SessionRespondOptions,
  SessionSendOptions,
} from "#channel/session.js";
export type {
  ChannelCreateOptions,
  ChannelCreateResult,
  ChannelFrom,
  ChannelReceiveContext,
  ChannelResolveSession,
  ChannelRespondOptions,
  ChannelSendOptions,
  ChannelSource,
};
export type { ChannelCors, ChannelCorsOptions } from "#channel/cors.js";
export type {
  AgentDescription,
  AgentSkillDescription,
  AgentSkillFileDescription,
  AgentToolDescription,
} from "#channel/agent-description.js";
export type { InvokeToolFn, InvokeToolOptions, InvokeToolResult } from "#channel/invoke-tool.js";
export { DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, WS } from "#channel/routes.js";
export type {
  AttachSessionFn,
  HttpRouteDefinition,
  RouteDefinition,
  RouteHandlerArgs,
  WebSocketMessage,
  WebSocketPeer,
  WebSocketRouteDefinition,
  WebSocketRouteHandler,
  WebSocketRouteHooks,
  WebSocketUpgradeRequest,
  WebSocketUpgradeResult,
} from "#channel/routes.js";

export type { ChannelMethod, ChannelRouteMethod } from "#shared/channel-route-method.js";

export interface RouteContext {
  readonly waitUntil: (task: Promise<unknown>) => void;
  readonly params: Readonly<Record<string, string>>;
  readonly requestIp: string | null;
}

/**
 * Cross-instance brand on a {@link DisabledRouteSentinel}. `Symbol.for` lets the compiler's module
 * copy and the author's import share the key; keeping it unexported makes the sentinel opaque, so
 * only {@link disableRoute} produces one.
 */
const DISABLED_ROUTE: unique symbol = Symbol.for("eve.disabled-route");

/**
 * Opaque value returned from {@link disableRoute}. Export this as the
 * default export of a file in `agent/channels/` to remove the framework
 * default route whose logical name matches the file's slug path.
 */
export interface DisabledRouteSentinel {
  readonly [DISABLED_ROUTE]: true;
}

/**
 * Returns a sentinel that disables the framework route whose logical name
 * matches the containing file's slug path.
 *
 * Export it as the default export of a file in `agent/channels/`.
 */
export function disableRoute(): DisabledRouteSentinel {
  return { [DISABLED_ROUTE]: true };
}

export function isDisabledRouteSentinel(value: unknown): value is DisabledRouteSentinel {
  return typeof value === "object" && value !== null && Reflect.get(value, DISABLED_ROUTE) === true;
}

/** The session event a handler keyed `T` observes. */
export type ChannelEventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

/** Continuation routing on the `ctx.channel` of every channel event handler. */

/**
 * What a channel event handler knows beyond the event it observes: the channel's own context,
 * where the event sits on the stream, and the session's tables. Observer-only, so tools never see
 * it.
 */
export interface ChannelEventContext<TChannel = ChannelContinuationOps> extends SessionContext {
  /** The channel's context, as its `context()` built it, with continuation routing. */
  readonly channel: TChannel;
  /** The position of the event's line, and its index in that line. */
  readonly position: FactPosition;
  /** Immutable observation snapshot of the whole commit the event is in. */
  readonly view: SessionView;
  /**
   * Lets the turn go on while `task` settles, instead of waiting for the handler. Use it for a
   * platform call the turn doesn't depend on, such as a typing or status update.
   *
   * eve waits for the task before the step that ran the handler ends (inside a model call, before
   * that call ends), so the work never outlives the sandbox or session it uses, and changes it
   * makes to `ctx.channel.state` are saved with the step. `session.ended` is the exception: the
   * session is over, so nothing is saved after it.
   *
   * - A rejection is logged, not thrown.
   * - eve stops waiting after 30 seconds and logs a warning, and the step goes on without the
   *   task. Don't count on changes it makes after that: a later save in the same step may keep
   *   them, or they may be lost.
   * - Later handlers, hooks, and the model don't wait for the task, so work that must happen in
   *   order with them belongs in the handler itself.
   * - Call it while the handler runs. A call after the step ended is logged, and eve doesn't wait
   *   for that task.
   */
  readonly waitUntil: (task: Promise<unknown>) => void;
}

/**
 * Handles one session event: the fact or progress record, with its `type`, `data`, and `scope`,
 * and the {@link ChannelEventContext}. Hooks receive the same event.
 */
export type ChannelEventHandler<T extends SessionEvent["type"], TCtx = void> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<TCtx & ChannelContinuationOps>,
) => void | Promise<void>;

/**
 * Handles one committed line, once its events' handlers ran: the facts the channel heard, and the
 * {@link ChannelEventContext} with the session's tables as of the line. For what a channel keeps
 * in step with the tables, such as a status, a card, or the prompts still open, so it renders
 * once per change rather than once per event.
 */
export type ChannelCommitHandler<TCtx = void> = (
  line: CommittedLine,
  ctx: ChannelEventContext<TCtx & ChannelContinuationOps>,
) => void | Promise<void>;

/**
 * Optional handlers keyed by session event type: the session's facts and the progress records a
 * channel streams (`content.delta`, `call.input`, `call.progress`). Each handler receives the
 * event and a {@link ChannelEventContext} whose `channel` is the channel's own context. Handlers
 * run after the event is written, so they observe it and never shape it. `committed` runs once
 * per committed line, after them. The turn waits for each handler; a handler hands work the turn
 * doesn't depend on to {@link ChannelEventContext.waitUntil}.
 */
export type ChannelEvents<TCtx = void> = {
  readonly [T in AuthoringEventType]?: ChannelEventHandler<T, TCtx>;
} & { readonly committed?: ChannelCommitHandler<TCtx> };

/**
 * Input passed to a channel's `receive` callback when another channel or
 * schedule proactively routes a message to it.
 */
export type ReceiveInput<TReceiveTarget = Record<string, unknown>> =
  GenericReceiveInput<TReceiveTarget>;

/**
 * The object passed to {@link defineChannel}. `routes` is required; `state`
 * seeds durable adapter state, `context` builds the per-step channel context
 * for `events` (as `ctx.channel`) and `deliver`, `events` handle session lifecycle, `receive`
 * accepts cross-channel handoffs, `fetchFile` stages remote file URLs, and
 * `metadata` projects observability data.
 *
 * Generics: `TState` (adapter state), `TCtx` (context factory return type),
 * `TReceiveTarget` (cross-channel target shape), `TMetadata` (instrumentation
 * projection).
 */
export type ChannelDefinition<
  TState = undefined,
  TCtx = void,
  TReceiveTarget = Record<string, unknown>,
  TMetadata extends Record<string, unknown> = Record<string, unknown>,
> = GenericChannelDefinition<ChannelEvents<TCtx>, TState, TCtx, TReceiveTarget, TMetadata>;

/**
 * Opaque channel value produced by {@link defineChannel} and exported from
 * `agent/channels/<name>.ts`. Exposes the channel's routes, an optional
 * `receive` hook, and (via a phantom property) its metadata shape. Unlike
 * {@link ChannelDefinition} it has no `TCtx` parameter: the context type is
 * internal to the definition.
 */
export interface Channel<
  TState = undefined,
  TReceiveTarget = Record<string, unknown>,
  TMetadata extends Record<string, unknown> = Record<string, unknown>,
> extends ChannelReference<TReceiveTarget> {
  readonly [CHANNEL_METADATA_TYPE]?: TMetadata;
  readonly routes: readonly RouteDefinition<TState>[];
  readonly cors?: ChannelCorsOptions;
  readonly receive?: (
    input: ReceiveInput<TReceiveTarget>,
    ctx: ChannelReceiveContext<TState>,
  ) => Promise<Delivery>;
  readonly turnPolicy?: TurnPolicy;
}

/**
 * Extracts the metadata projection type (`TMetadata`) from a {@link Channel}.
 * Resolves to `Record<string, unknown>` when the value is not a Channel.
 */
export type InferChannelMetadata<TChannel> =
  TChannel extends Channel<any, any, infer TMetadata> ? TMetadata : Record<string, unknown>;

/**
 * Builds a {@link Channel} from a {@link ChannelDefinition}. Returns a value
 * placed at `agent/channels/<name>.ts`; the file path supplies the channel name
 * (do not add a `name` field). `TCtx` (the context factory's return type) is
 * internal to the definition and is not part of the returned Channel signature.
 */
export function defineChannel<
  TState = undefined,
  TCtx = void,
  TReceiveTarget = Record<string, unknown>,
  TMetadata extends Record<string, unknown> = Record<string, unknown>,
>(
  definition: ChannelDefinition<TState, TCtx, TReceiveTarget, TMetadata>,
): Channel<TState, TReceiveTarget, TMetadata> {
  const adapter = buildAdapter(definition);
  const cors = normalizeChannelCors(definition.cors);
  const subscriptions = definition.experimental?.subscriptions;
  if (
    subscriptions !== undefined &&
    typeof subscriptions.catalog !== "function" &&
    !Array.isArray(subscriptions.catalog)
  )
    throw new Error(
      "experimental.subscriptions requires `catalog`, a list of the events the channel emits or a function that returns it.",
    );

  const compiled: CompiledChannel<TState, TReceiveTarget, TMetadata> = {
    __kind: CHANNEL_SENTINEL,
    routes: definition.routes,
    adapter,
    cors,
    receive: definition.receive,
    turnPolicy: definition.turnPolicy,
    onEvent: definition.experimental?.subscriptions?.onEvent,
    onSubscribe: definition.experimental?.subscriptions?.onSubscribe,
    catalog: definition.experimental?.subscriptions?.catalog,
  };

  return compiled;
}

const eventTypes = [...authoringEventTypes, "committed"] as const;
const CHANNEL_EVENT_KEYS: ReadonlySet<string> = new Set(eventTypes);

function normalizePreserveAuthAttributes(
  keys: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!keys?.length) return undefined;
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new Error("defineChannel(): preserveAuthAttributes entries must be nonempty strings.");
    }
    if (key === "__proto__" || key === FORWARDED_BY_ATTRIBUTE) {
      throw new Error(`defineChannel(): preserveAuthAttributes cannot include "${key}".`);
    }
    seen.add(key);
  }
  return [...seen];
}

function buildAdapter<TState, TCtx, TReceiveTarget, TMetadata extends Record<string, unknown>>(
  definition: ChannelDefinition<TState, TCtx, TReceiveTarget, TMetadata>,
): ChannelAdapter<any> {
  const { audience, context, deliver, events, fetchFile, metadata, space, state } = definition;
  const preserveAuthAttributes = normalizePreserveAuthAttributes(definition.preserveAuthAttributes);
  const uploadPolicy =
    definition.uploadPolicy === undefined ? undefined : mergeUploadPolicy(definition.uploadPolicy);

  for (const key of Object.keys(events ?? {})) {
    assertKnownEventKey(key, CHANNEL_EVENT_KEYS, "A channel");
  }
  const eventHandlers: Record<string, unknown> = {};
  for (const eventType of eventTypes) {
    const userHandler = events?.[eventType];
    if (!userHandler) continue;
    eventHandlers[eventType] = (event: SessionEvent, adapterCtx: any) => {
      const {
        session: _session,
        continuation: _continuation,
        position,
        scope: _scope,
        view,
        waitUntil: queue,
        ...platformContext
      } = adapterCtx;
      const channel = {
        ...platformContext,
        get continuation() {
          return adapterCtx.continuation;
        },
      };
      const inline = queue === undefined ? createBackgroundWork() : undefined;
      const ctx: ChannelEventContext<typeof channel> = {
        ...buildCallbackContext(),
        channel,
        position: position ?? { index: 0, line: 0 },
        view: snapshotOf(view ?? currentView()),
        waitUntil: queue ?? inline!.waitUntilFor(event.type),
      };
      const handled = (
        userHandler as (
          event: SessionEvent,
          ctx: ChannelEventContext<typeof channel>,
        ) => void | Promise<void>
      )(event, ctx);
      if (inline === undefined) return handled;
      return (async () => {
        try {
          await handled;
        } finally {
          await inline.settle();
          inline.close();
        }
      })();
    };
  }

  const projectors: { audience?: ChannelAudienceProjector; space?: ChannelSpaceProjector } = {
    ...(audience !== undefined && { audience: audience as ChannelAudienceProjector }),
    ...(space !== undefined && { space: space as ChannelSpaceProjector }),
  };
  const hasProjectors = audience !== undefined || space !== undefined;

  if (
    state == null &&
    context == null &&
    metadata === undefined &&
    preserveAuthAttributes === undefined &&
    uploadPolicy === undefined &&
    deliver === undefined &&
    fetchFile === undefined &&
    Object.keys(eventHandlers).length === 0
  ) {
    return {
      kind: HTTP_ADAPTER_KIND,
      ...(hasProjectors && { instrumentation: projectors }),
    } as ChannelAdapter<any>;
  }

  return {
    kind: "defineChannel",
    state: state != null ? { ...(state as Record<string, unknown>) } : {},
    fetchFile,
    ...(preserveAuthAttributes !== undefined && { preserveAuthAttributes }),
    uploadPolicy,
    instrumentation:
      metadata === undefined && !hasProjectors
        ? undefined
        : {
            ...projectors,
            ...(metadata !== undefined && {
              metadata(s: unknown): ChannelInstrumentationMetadata {
                const { audience: _ignoredAudience, ...customMetadata } = metadata(
                  s as NonNullable<TState>,
                ) as Record<string, unknown>;
                return customMetadata;
              },
            }),
          },
    createAdapterContext(base): any {
      const channel: ChannelContext = {
        session: base.session,
        get continuation() {
          return base.continuation;
        },
      };
      const channelCtx =
        context != null
          ? (context as (s: any, ch: ChannelContext) => any)(base.state, channel)
          : {};
      return {
        ...channelCtx,
        state: base.state,
        ctx: base.ctx,
        session: channel.session,
        get continuation() {
          return channel.continuation;
        },
      };
    },
    async deliver(payload: DeliverPayload, adapterCtx) {
      const answerText = readInputText(payload);
      const replacement = await deliver?.(
        (answerText === undefined
          ? payload
          : { ...payload, answerText }) as ChannelDelivery<TState>,
        adapterCtx as TCtx & ChannelContext,
      );
      const delivered = defaultDeliverResult(
        replacement === undefined
          ? payload
          : {
              ...replacement,
              metadata:
                (replacement as { readonly metadata?: JsonObject }).metadata ??
                (payload.metadata as JsonObject | undefined),
            },
      );
      if (delivered === undefined) return undefined;
      return attachClientContext(
        attachInputText(delivered, replacement?.answerText ?? answerText),
        readClientContext(payload),
      );
    },
    ...eventHandlers,
  } as ChannelAdapter<any>;
}
