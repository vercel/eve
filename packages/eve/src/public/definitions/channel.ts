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
import { attachClientContext, readClientContext } from "#internal/client-context.js";
import { attachInputText, readInputText } from "#internal/input-text.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
export type { ChannelDelivery } from "#shared/channel-delivery.js";
import { defaultDeliverResult } from "#channel/adapter.js";
import { createBackgroundWork } from "#channel/background-work.js";
import { mergeUploadPolicy } from "#public/channels/upload-policy.js";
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
import type {
  ChannelRouteInput,
  HttpRouteDefinition,
  RouteDefinition,
  WebhookRouteDefinition,
} from "#channel/routes.js";
import {
  readRouteChannelName,
  readRouteWebhookContext,
} from "#internal/nitro/routes/channel-route-context.js";
import { handleWebhookIngress } from "#runtime/webhooks/ingress.js";
import { joinEveRoutePath } from "#shared/eve-route-path.js";
import {
  EVE_PUBLIC_ROUTE_PREFIX_ENV,
  normalizePublicRoutePrefix,
} from "#shared/public-route-prefix.js";
import type { WebhookHandleFn } from "#shared/webhook-events.js";
import type { ChannelContext, ChannelContinuationOps } from "#shared/channel-context.js";
export type { ChannelContext, ChannelContinuationOps } from "#shared/channel-context.js";
import type { Delivery } from "#shared/delivery.js";
export type { Delivery, DeliveryResult } from "#shared/delivery.js";
export { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type { DeliverPayload, TurnPolicy } from "#channel/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import type { SessionContext } from "#public/definitions/callback-context.js";
import type { FactPosition } from "#protocol/session-events/envelope.js";
import { snapshotOf, type SessionView } from "#protocol/session-projection/session-view.js";
import { currentView } from "#harness/session-machine/current.js";
import { removedEventKeyMessage } from "#public/definitions/removed-event-keys.js";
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
export { SessionStrandedError } from "#channel/session-stranded-error.js";
export type { Session } from "#channel/session.js";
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
} from "#shared/conversation-context.js";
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

/**
 * HTTP method a route handles. Defaults to `"POST"` — almost every route
 * is a webhook. Override only when authoring a non-webhook route such as a
 * long-poll endpoint or an event-stream reader.
 */
export type ChannelMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export type ChannelRouteMethod = ChannelMethod | "WEBSOCKET";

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

  const { expandedRoutes, webhookHandlers } = expandWebhookRoutes(definition.routes);

  const compiled: CompiledChannel<TState, TReceiveTarget, TMetadata> = {
    __kind: CHANNEL_SENTINEL,
    routes: expandedRoutes,
    adapter,
    cors,
    receive: definition.receive,
    turnPolicy: definition.turnPolicy,
    onEvent: definition.experimental?.subscriptions?.onEvent,
    onSubscribe: definition.experimental?.subscriptions?.onSubscribe,
    catalog: definition.experimental?.subscriptions?.catalog,
    webhookHandlers: webhookHandlers.size > 0 ? webhookHandlers : undefined,
  };

  return compiled;
}

function expandWebhookRoutes<TState>(routes: readonly ChannelRouteInput<TState>[]): {
  readonly expandedRoutes: readonly RouteDefinition<TState>[];
  readonly webhookHandlers: ReadonlyMap<string, WebhookHandleFn>;
} {
  const expandedRoutes: RouteDefinition<TState>[] = [];
  const webhookHandlers = new Map<string, WebhookHandleFn>();
  for (const route of routes) {
    if (route.transport !== "webhook") {
      expandedRoutes.push(route);
      continue;
    }
    if (webhookHandlers.has(route.path)) {
      throw new Error(`Channel declares duplicate WEBHOOK() route for path "${route.path}".`);
    }
    webhookHandlers.set(route.path, route.handle);
    expandedRoutes.push(...compileWebhookHttpRoutes<TState>(route));
  }
  return { expandedRoutes, webhookHandlers };
}

function compileWebhookHttpRoutes<TState>(
  route: WebhookRouteDefinition,
): readonly HttpRouteDefinition<TState>[] {
  return route.methods.map((method): HttpRouteDefinition<TState> => ({
    transport: "http",
    method,
    path: route.path,
    handler: async (request, args) => {
      const channelName = readRouteChannelName(args) ?? "unknown";
      const webhookContext = readRouteWebhookContext(args);
      if (webhookContext === undefined) {
        throw new Error(
          `WEBHOOK("${route.path}") on channel "${channelName}" requires runtime route context.`,
        );
      }
      const path = joinEveRoutePath(
        normalizePublicRoutePrefix(process.env[EVE_PUBLIC_ROUTE_PREFIX_ENV]) ?? "",
        route.path,
      );
      return await handleWebhookIngress({
        request,
        source: { kind: "channel", name: channelName, routePath: route.path },
        path,
        methods: route.methods,
        verify: route.verify,
        requestIp: args.requestIp,
        compiledArtifactsSource: webhookContext.compiledArtifactsSource(),
        bundle: webhookContext.inProcessBundle?.(),
      });
    },
  }));
}

const eventTypes = [...authoringEventTypes, "committed"] as const;

function buildAdapter<TState, TCtx, TReceiveTarget, TMetadata extends Record<string, unknown>>(
  definition: ChannelDefinition<TState, TCtx, TReceiveTarget, TMetadata>,
): ChannelAdapter<any> {
  const hasState = definition.state != null;
  const hasContext = definition.context != null;
  const hasFetchFile = definition.fetchFile !== undefined;
  const metadata = definition.metadata;
  const hasMetadata = metadata !== undefined;
  const audience = definition.audience;
  const space = definition.space;
  const uploadPolicy =
    definition.uploadPolicy === undefined ? undefined : mergeUploadPolicy(definition.uploadPolicy);
  const hasBehavior =
    hasState ||
    hasContext ||
    hasMetadata ||
    uploadPolicy !== undefined ||
    definition.deliver !== undefined;

  const eventHandlers: Record<string, unknown> = {};
  let hasEventHandlers = false;

  const events = definition.events;
  for (const key of Object.keys(events ?? {})) {
    const removed = removedEventKeyMessage(key);
    if (removed !== undefined) throw new Error(`A channel handles ${removed}`);
  }
  for (const eventType of eventTypes) {
    const userHandler = events?.[eventType];
    if (userHandler) {
      hasEventHandlers = true;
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
        const inline = createBackgroundWork();
        const ctx: ChannelEventContext<typeof channel> = {
          ...buildCallbackContext(),
          channel,
          position: position ?? { index: 0, line: 0 },
          view: snapshotOf(view ?? currentView()),
          waitUntil: queue ?? inline.waitUntilFor(event.type),
        };
        const handled = (
          userHandler as (
            event: SessionEvent,
            ctx: ChannelEventContext<typeof channel>,
          ) => void | Promise<void>
        )(event, ctx);
        if (queue !== undefined) return handled;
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
  }

  const projectors: { audience?: ChannelAudienceProjector; space?: ChannelSpaceProjector } = {};
  if (audience !== undefined) projectors.audience = audience as ChannelAudienceProjector;
  if (space !== undefined) projectors.space = space as ChannelSpaceProjector;
  const hasProjectors = audience !== undefined || space !== undefined;

  if (!hasBehavior && !hasEventHandlers && !hasFetchFile) {
    return {
      kind: HTTP_ADAPTER_KIND,
      ...(hasProjectors && { instrumentation: projectors }),
    } as ChannelAdapter<any>;
  }

  const adapter: ChannelAdapter<any> = {
    kind: "defineChannel",
    state: hasState ? { ...(definition.state as Record<string, unknown>) } : {},
    fetchFile: definition.fetchFile,
    uploadPolicy,
    instrumentation:
      metadata === undefined && !hasProjectors
        ? undefined
        : {
            ...projectors,
            ...(metadata !== undefined && {
              metadata(state: unknown): ChannelInstrumentationMetadata {
                const projected = metadata(state as NonNullable<TState>) as Record<string, unknown>;
                const { audience: _ignoredAudience, ...customMetadata } = projected;
                return customMetadata;
              },
            }),
          },

    createAdapterContext(base): any {
      const state = base.state;
      const channel: ChannelContext = {
        session: base.session,
        get continuation() {
          return base.continuation;
        },
      };
      const channelCtx = hasContext
        ? (definition.context as (s: any, channel: ChannelContext) => any)(state, channel)
        : {};

      return {
        ...channelCtx,
        state,
        ctx: base.ctx,
        session: channel.session,
        get continuation() {
          return channel.continuation;
        },
      };
    },

    async deliver(payload: DeliverPayload, adapterCtx) {
      const answerText = readInputText(payload);
      const replacement = await definition.deliver?.(
        (answerText === undefined
          ? payload
          : { ...payload, answerText }) as ChannelDelivery<TState>,
        adapterCtx as TCtx & ChannelContext,
      );
      const delivered = defaultDeliverResult(replacement ?? payload);
      if (delivered === undefined) return undefined;
      return attachClientContext(
        attachInputText(delivered, replacement?.answerText ?? answerText),
        readClientContext(payload),
      );
    },

    ...eventHandlers,
  } as ChannelAdapter<any>;

  return adapter;
}
