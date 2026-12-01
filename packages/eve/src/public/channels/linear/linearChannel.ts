import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { ChannelEventContext, CommittedLine } from "#public/definitions/channel.js";
import type { PromptQueueState } from "#channel/prompt-queue.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { createLogger } from "#internal/logging.js";
import {
  createLinearAgentActivity,
  createLinearAgentSessionOnTarget,
  listLinearAgentSessionActivities,
  updateLinearAgentSession,
  type LinearAgentSessionRecord,
  type LinearApiOptions,
  type LinearChannelCredentials,
} from "#public/channels/linear/api.js";
import { createDefaultEvents, defaultOnAgentSession } from "#public/channels/linear/defaults.js";
import { attachLinearInboundUploads } from "#public/channels/linear/inbound-uploads.js";
import {
  formatLinearContextBlock,
  linearContinuationToken,
  messageFromLinearAgentSessionEvent,
  parseLinearWebhookEvent,
  type LinearAgentSessionEvent,
  type LinearAgentSessionRef,
  type LinearDataWebhookEvent,
  type LinearDelivery,
} from "#public/channels/linear/inbound.js";
import { verifyLinearRequest } from "#public/channels/linear/verify.js";
import type { StandardChannelEvents } from "#public/channels/shared/platform.js";
import { jsonResponse, verifyOrUnauthorized } from "#public/channels/shared/webhook.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

const log = createLogger("linear.channel");
const LINEAR_CHANNEL_DEFAULT_ROUTE = "/eve/v1/linear";

/** JSON-serializable state for one Linear Agent Session conversation. */
export interface LinearChannelState extends PromptQueueState {
  readonly agentSessionId: string | null;
  readonly agentSessionUrl?: string | null;
  readonly commentId?: string | null;
  readonly issueId?: string | null;
  readonly issueIdentifier?: string | null;
  readonly issueTitle?: string | null;
  readonly issueUrl?: string | null;
  readonly organizationId?: string | null;
  /**
   * Buffered narration from a `content.completed` event (`phase: "narration"`). The default `call.requested` handler uses this
   * as the next ephemeral progress activity, matching Slack's typing status.
   * @internal
   */
  pendingToolCallMessage?: string | null;
  readonly sourceCommentId?: string | null;
}

/** Per-session instrumentation snapshot for Linear runtime telemetry. */
export interface LinearInstrumentationMetadata extends Record<string, unknown> {
  readonly agentSessionId: string | null;
  readonly commentId: string | null;
  readonly issueId: string | null;
  readonly issueIdentifier: string | null;
  readonly organizationId: string | null;
}

/** Target accepted by `receive(linear, { target })` for proactive Linear sessions. */
export type LinearReceiveTarget =
  | { readonly agentSessionId: string; readonly initialActivity?: string }
  | {
      readonly externalLink?: string;
      readonly externalUrls?: readonly { readonly label: string; readonly url: string }[];
      readonly initialActivity?: string;
      readonly issueId: string;
    }
  | {
      readonly commentId: string;
      readonly externalLink?: string;
      readonly externalUrls?: readonly { readonly label: string; readonly url: string }[];
      readonly initialActivity?: string;
    };

/** Pre-dispatch Linear context passed to inbound hooks. */
export interface LinearSessionContext {
  readonly delivery: LinearDelivery;
  readonly linear: LinearHandle;
  readonly session: LinearAgentSessionRef;
}

/** Channel-owned Linear context rebuilt from persisted channel state. */
export interface LinearChannelContext {
  readonly linear: LinearHandle;
  state: LinearChannelState;
}

/** Event-handler Linear context, including continuation routing. */
export interface LinearEventContext extends LinearChannelContext, ChannelContinuationOps {}

/** Low-level Linear handle exposed to hooks and event handlers. */
export interface LinearHandle {
  readonly agentSessionId: string;
  createActivity(
    content: Parameters<typeof createLinearAgentActivity>[0]["activity"]["content"],
    options?: {
      readonly ephemeral?: boolean;
      readonly signal?: Parameters<typeof createLinearAgentActivity>[0]["activity"]["signal"];
      readonly signalMetadata?: JsonObject;
    },
  ): Promise<{ readonly id: string; readonly success: boolean }>;
  listActivities(options?: {
    readonly last?: number;
  }): Promise<Awaited<ReturnType<typeof listLinearAgentSessionActivities>>>;
  updateSession(
    update: Parameters<typeof updateLinearAgentSession>[0]["update"],
  ): Promise<{ readonly success: boolean }>;
}

/** Event handlers supported by `linearChannel({ events })`. */
export interface LinearChannelEvents extends StandardChannelEvents<LinearEventContext> {
  /** Runs once per committed line; eve's default shows the request a reply answers now. */
  readonly committed?: (
    line: CommittedLine,
    ctx: ChannelEventContext<LinearEventContext>,
  ) => void | Promise<void>;
}

/**
 * Result of an inbound Linear hook. Return `null` to acknowledge without
 * dispatching; return `{ auth }` to dispatch. Optional `context` strings are
 * added as `role: "user"` messages before the dispatched turn.
 */
export type LinearInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Overrides the workflow run title without changing the message sent to the model. */
  readonly title?: string;
  /** How this one prompt treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Configuration for {@link linearChannel}. */
export interface LinearChannelConfig {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly events?: LinearChannelEvents;
  /** Max allowed webhook timestamp skew in milliseconds. Defaults to 60 seconds. */
  readonly maxSkewMs?: number;
  readonly route?: string;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Inbound Agent Session hook. Defaults to dispatching `created` and `prompted` events. */
  onAgentSession?(
    ctx: LinearSessionContext,
    event: LinearAgentSessionEvent,
  ): LinearInboundResult | Promise<LinearInboundResult>;
  /** Optional hook for generic Linear data webhooks sent to the same route. */
  onDataWebhook?(event: LinearDataWebhookEvent): void | Promise<void>;
}

/** Concrete return type of {@link linearChannel}. */
export interface LinearChannel extends Channel<
  LinearChannelState,
  LinearReceiveTarget,
  LinearInstrumentationMetadata
> {}

/** Linear channel factory for Linear Agent Session webhooks and Agent Activities. */
export function linearChannel(config: LinearChannelConfig = {}): LinearChannel {
  const onAgentSession = config.onAgentSession ?? defaultOnAgentSession;
  const buildHandle = (agentSessionId: string): LinearHandle => ({
    agentSessionId,
    createActivity: (content, options) =>
      createLinearAgentActivity({
        api: config.api,
        credentials: config.credentials,
        activity: { agentSessionId, content, ...options },
      }),
    listActivities: (options) =>
      listLinearAgentSessionActivities({
        api: config.api,
        credentials: config.credentials,
        agentSessionId,
        last: options?.last,
      }),
    updateSession: (update) =>
      updateLinearAgentSession({
        api: config.api,
        credentials: config.credentials,
        id: agentSessionId,
        update,
      }),
  });

  return defineChannel<
    LinearChannelState,
    LinearChannelContext,
    LinearReceiveTarget,
    LinearInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    state: {
      agentSessionId: null,
      agentSessionUrl: null,
      commentId: null,
      issueId: null,
      issueIdentifier: null,
      issueTitle: null,
      issueUrl: null,
      organizationId: null,
      pendingToolCallMessage: null,
      sourceCommentId: null,
    },
    metadata: (state) => ({
      agentSessionId: state.agentSessionId,
      commentId: state.commentId ?? null,
      issueId: state.issueId ?? null,
      issueIdentifier: state.issueIdentifier ?? null,
      organizationId: state.organizationId ?? null,
    }),
    context: (state) => ({ linear: buildHandle(state.agentSessionId ?? ""), state }),
    routes: [
      POST<LinearChannelState>(
        config.route ?? LINEAR_CHANNEL_DEFAULT_ROUTE,
        async (req, { from, waitUntil }) => {
          const body = await verifyOrUnauthorized(
            () =>
              verifyLinearRequest(req, {
                maxSkewMs: config.maxSkewMs,
                webhookSecret: config.credentials?.webhookSecret,
                webhookVerifier: config.credentials?.webhookVerifier,
              }),
            (error) => log.warn("linear inbound verification failed", { error }),
          );
          if (body instanceof Response) return body;

          let event;
          try {
            event = parseLinearWebhookEvent({ body, headers: req.headers });
          } catch (error) {
            log.warn("inbound Linear body is not valid JSON", { error });
            return jsonResponse({ ignored: true, ok: true });
          }
          if (!event) return jsonResponse({ ignored: true, ok: true });

          if (event.kind === "agent_session") {
            waitUntil(
              (async () => {
                const result = await onAgentSession(
                  {
                    delivery: event.delivery,
                    linear: buildHandle(event.agentSession.id),
                    session: event.agentSession,
                  },
                  event,
                );
                if (result === null) return;
                const message = await attachLinearInboundUploads({
                  content: messageFromLinearAgentSessionEvent(event),
                  credentials: config.credentials,
                  fetch: config.api?.fetch,
                });
                await from(linearContinuationToken({ agentSessionId: event.agentSession.id })).send(
                  message,
                  {
                    auth: result.auth,
                    context: [
                      formatLinearContextBlock(event),
                      ...event.previousComments,
                      ...(result.context ?? []),
                    ],
                    history: result.history,
                    state: stateFromAgentSession(event.agentSession),
                    title: result.title,
                    ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
                  },
                );
              })(),
            );
            return jsonResponse({ ok: true });
          }

          if (config.onDataWebhook) {
            waitUntil(Promise.resolve(config.onDataWebhook(event)));
            return jsonResponse({ ok: true });
          }
          return jsonResponse({ ignored: true, ok: true });
        },
      ),
    ],
    async receive({ message, target, ...send }, { from }) {
      const t = target as Record<string, unknown>;
      const externalUrls = Array.isArray(t.externalUrls)
        ? t.externalUrls.filter(
            (e): e is { readonly label: string; readonly url: string } =>
              isObject(e) && typeof e.label === "string" && typeof e.url === "string",
          )
        : undefined;
      const session: LinearAgentSessionRecord = readNonEmptyString(t.agentSessionId)
        ? { id: t.agentSessionId as string }
        : readNonEmptyString(t.issueId)
          ? await createLinearAgentSessionOnTarget({
              api: config.api,
              credentials: config.credentials,
              externalLink: readNonEmptyString(t.externalLink),
              externalUrls: externalUrls?.length ? externalUrls : undefined,
              field: "issueId",
              id: t.issueId as string,
            })
          : readNonEmptyString(t.commentId)
            ? await createLinearAgentSessionOnTarget({
                api: config.api,
                credentials: config.credentials,
                externalLink: readNonEmptyString(t.externalLink),
                externalUrls: externalUrls?.length ? externalUrls : undefined,
                field: "commentId",
                id: t.commentId as string,
              })
            : (() => {
                throw new Error(
                  "linearChannel().receive requires target.agentSessionId, issueId, or commentId.",
                );
              })();

      const initialActivity = readNonEmptyString(t.initialActivity);
      if (initialActivity !== undefined) {
        await createLinearAgentActivity({
          api: config.api,
          credentials: config.credentials,
          activity: {
            agentSessionId: session.id,
            content: { body: initialActivity, type: "thought" },
          },
        });
      }
      return from(linearContinuationToken({ agentSessionId: session.id })).send(message, {
        ...send,
        state: stateFromAgentSession(session),
      });
    },
    events: {
      ...createDefaultEvents({ api: config.api, credentials: config.credentials }),
      ...config.events,
    },
  });
}

function stateFromAgentSession(
  session: LinearAgentSessionRef | LinearAgentSessionRecord,
): LinearChannelState {
  return {
    agentSessionId: session.id,
    agentSessionUrl: session.url ?? null,
    commentId: session.commentId ?? null,
    issueId: session.issueId ?? session.issue?.id ?? null,
    issueIdentifier: session.issue?.identifier ?? null,
    issueTitle: session.issue?.title ?? null,
    issueUrl: session.issue?.url ?? null,
    organizationId: "organizationId" in session ? (session.organizationId ?? null) : null,
    pendingToolCallMessage: null,
    sourceCommentId: session.sourceCommentId ?? null,
  };
}
