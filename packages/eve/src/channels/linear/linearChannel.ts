import type {
  ChannelEventContext,
  ChannelEventOf,
  CommittedLine,
} from "#definitions/authoring/channel.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { PromptQueueState } from "#channel/prompt-queue.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { ChannelInboundResult } from "#channel/inbound-result.js";
import type { TurnPolicy } from "#channel/types.js";
import type { ChannelFrom } from "#channel/channel-operations.js";
import { createLogger } from "#context/logging.js";
import {
  createLinearAgentActivity,
  createLinearAgentSessionOnComment,
  createLinearAgentSessionOnIssue,
  listLinearAgentSessionActivities,
  updateLinearAgentSession,
  type LinearAgentSessionRecord,
  type LinearApiOptions,
} from "#channels/linear/api.js";
import type { LinearChannelCredentials } from "#channels/linear/auth.js";
import { LINEAR_CHANNEL_DEFAULT_ROUTE } from "#channels/linear/constants.js";
import { createDefaultEvents, defaultOnAgentSession } from "#channels/linear/defaults.js";
import { attachLinearInboundUploads } from "#channels/linear/inbound-uploads.js";
import {
  formatLinearContextBlock,
  linearContinuationToken,
  messageFromLinearAgentSessionEvent,
  parseLinearWebhookEvent,
  type LinearAgentSessionEvent,
  type LinearAgentSessionRef,
  type LinearDataWebhookEvent,
  type LinearDelivery,
} from "#channels/linear/inbound.js";
import { verifyLinearRequest } from "#channels/linear/verify.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#definitions/authoring/channel.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

const log = createLogger("linear.channel");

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
  | {
      readonly agentSessionId: string;
      readonly initialActivity?: string;
    }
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

type LinearEventHandler<T extends SessionEvent["type"]> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<LinearEventContext>,
) => void | Promise<void>;

/** Event handlers supported by `linearChannel({ events })`. */
export interface LinearChannelEvents {
  /** Runs once per committed line; eve's default shows the request a reply answers now. */
  readonly committed?: (
    line: CommittedLine,
    ctx: ChannelEventContext<LinearEventContext>,
  ) => void | Promise<void>;
  readonly "turn.started"?: LinearEventHandler<"turn.started">;
  readonly "call.requested"?: LinearEventHandler<"call.requested">;
  readonly "call.progress"?: LinearEventHandler<"call.progress">;
  readonly "call.settled"?: LinearEventHandler<"call.settled">;
  readonly "content.completed"?: LinearEventHandler<"content.completed">;
  readonly "content.delta"?: LinearEventHandler<"content.delta">;
  readonly "interaction.opened"?: LinearEventHandler<"interaction.opened">;
  readonly "interaction.settled"?: LinearEventHandler<"interaction.settled">;
  readonly "response.admitted"?: LinearEventHandler<"response.admitted">;
  readonly "turn.settled"?: LinearEventHandler<"turn.settled">;
  readonly "session.ended"?: LinearEventHandler<"session.ended">;
  readonly "delivery.settled"?: LinearEventHandler<"delivery.settled">;
}

/**
 * Result of an inbound Linear hook. Return `null` to acknowledge without
 * dispatching; return `{ auth }` to dispatch. Optional `context` strings are
 * added as `role: "user"` messages before the dispatched turn.
 */
export type LinearInboundResult = ChannelInboundResult;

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
  const mergedEvents: LinearChannelEvents = {
    ...createDefaultEvents({ api: config.api, credentials: config.credentials }),
    ...config.events,
  };

  return defineChannel<
    LinearChannelState,
    LinearChannelContext,
    LinearReceiveTarget,
    LinearInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    state: initialLinearState(),
    metadata(state): LinearInstrumentationMetadata {
      return {
        agentSessionId: state.agentSessionId,
        commentId: state.commentId ?? null,
        issueId: state.issueId ?? null,
        issueIdentifier: state.issueIdentifier ?? null,
        organizationId: state.organizationId ?? null,
      };
    },

    context(state, session) {
      return rebuildLinearContext(state, session, config);
    },

    routes: [
      POST<LinearChannelState>(
        config.route ?? LINEAR_CHANNEL_DEFAULT_ROUTE,
        async (req, { from, waitUntil }) => {
          const body = await verifyInbound(req, config.credentials, config.maxSkewMs);
          if (body === null) return new Response("unauthorized", { status: 401 });

          let event;
          try {
            event = parseLinearWebhookEvent({ body, headers: req.headers });
          } catch (error) {
            log.warn("inbound Linear body is not valid JSON", { error });
            return jsonOk({ ignored: true, ok: true });
          }

          if (event === null) return jsonOk({ ignored: true, ok: true });

          if (event.kind === "agent_session") {
            waitUntil(dispatchAgentSession({ config, event, from, onAgentSession }));
            return jsonOk({ ok: true });
          }

          if (config.onDataWebhook !== undefined) {
            waitUntil(Promise.resolve(config.onDataWebhook(event)));
            return jsonOk({ ok: true });
          }

          return jsonOk({ ignored: true, ok: true });
        },
      ),
    ],

    async receive({ message, target, ...send }, { from }) {
      const receiveTarget = target as Record<string, unknown>;
      const session = await resolveReceiveSession(receiveTarget, config);

      const initialActivity = readNonEmptyString(receiveTarget.initialActivity);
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

    events: mergedEvents,
  });
}

function rebuildLinearContext(
  state: LinearChannelState,
  _session: ChannelContext,
  config: LinearChannelConfig,
): LinearChannelContext {
  return {
    linear: buildLinearHandle({ agentSessionId: state.agentSessionId ?? "", config }),
    state,
  };
}

function buildLinearHandle(input: {
  readonly agentSessionId: string;
  readonly config: LinearChannelConfig;
}): LinearHandle {
  return {
    agentSessionId: input.agentSessionId,
    createActivity(content, options) {
      return createLinearAgentActivity({
        api: input.config.api,
        credentials: input.config.credentials,
        activity: {
          agentSessionId: input.agentSessionId,
          content,
          ephemeral: options?.ephemeral,
          signal: options?.signal,
          signalMetadata: options?.signalMetadata,
        },
      });
    },
    listActivities(options) {
      return listLinearAgentSessionActivities({
        api: input.config.api,
        credentials: input.config.credentials,
        agentSessionId: input.agentSessionId,
        last: options?.last,
      });
    },
    updateSession(update) {
      return updateLinearAgentSession({
        api: input.config.api,
        credentials: input.config.credentials,
        id: input.agentSessionId,
        update,
      });
    },
  };
}

const MAX_LINEAR_PREVIOUS_COMMENTS = 20;
const MAX_LINEAR_PREVIOUS_COMMENT_CHARS = 4_000;
const MAX_LINEAR_PREVIOUS_COMMENTS_TOTAL_CHARS = 32_000;

function boundLinearPreviousComments(comments: readonly string[]): readonly string[] {
  if (comments.length === 0) return [];
  const start = Math.max(0, comments.length - MAX_LINEAR_PREVIOUS_COMMENTS);
  const selected = comments.slice(start);
  let truncated = start > 0;
  let remaining = MAX_LINEAR_PREVIOUS_COMMENTS_TOTAL_CHARS;
  const bounded: string[] = [];

  for (const comment of selected) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const cap = Math.min(MAX_LINEAR_PREVIOUS_COMMENT_CHARS, remaining);
    if (comment.length > cap) {
      bounded.push(`${comment.slice(0, cap)}\n[truncated]`);
      remaining -= cap;
      truncated = true;
    } else {
      bounded.push(comment);
      remaining -= comment.length;
    }
  }

  if (truncated) {
    bounded.push(
      `previous_comments_truncated: true (showing ${bounded.length} of ${comments.length})`,
    );
  }
  return bounded;
}

async function dispatchAgentSession(input: {
  readonly from: ChannelFrom<LinearChannelState>;
  readonly config: LinearChannelConfig;
  readonly event: LinearAgentSessionEvent;
  readonly onAgentSession: NonNullable<LinearChannelConfig["onAgentSession"]>;
}): Promise<void> {
  const { event } = input;
  const context: LinearSessionContext = {
    delivery: event.delivery,
    linear: buildLinearHandle({ agentSessionId: event.agentSession.id, config: input.config }),
    session: event.agentSession,
  };
  const result = await input.onAgentSession(context, event);
  if (result === null) return;

  const message = await attachLinearInboundUploads({
    content: messageFromLinearAgentSessionEvent(event),
    credentials: input.config.credentials,
    fetch: input.config.api?.fetch,
  });

  await input
    .from(linearContinuationToken({ agentSessionId: event.agentSession.id }))
    .send(message, {
      auth: result.auth,
      context: [
        formatLinearContextBlock(event),
        ...boundLinearPreviousComments(event.previousComments),
        ...(result.context ?? []),
      ],
      history: result.history,
      state: stateFromAgentSession(event.agentSession),
      title: result.title,
      ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
    });
}

async function resolveReceiveSession(
  target: Record<string, unknown>,
  config: LinearChannelConfig,
): Promise<LinearAgentSessionRecord> {
  if (hasString(target, "agentSessionId")) {
    return { id: target.agentSessionId };
  }
  if (hasString(target, "issueId")) {
    return createLinearAgentSessionOnIssue({
      api: config.api,
      credentials: config.credentials,
      externalLink: readNonEmptyString(target.externalLink),
      externalUrls: readExternalUrls(target.externalUrls),
      issueId: target.issueId,
    });
  }
  if (hasString(target, "commentId")) {
    return createLinearAgentSessionOnComment({
      api: config.api,
      credentials: config.credentials,
      commentId: target.commentId,
      externalLink: readNonEmptyString(target.externalLink),
      externalUrls: readExternalUrls(target.externalUrls),
    });
  }
  throw new Error("linearChannel().receive requires target.agentSessionId, issueId, or commentId.");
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

function initialLinearState(): LinearChannelState {
  return {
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
  };
}

async function verifyInbound(
  req: Request,
  credentials: LinearChannelCredentials | undefined,
  maxSkewMs: number | undefined,
): Promise<string | null> {
  try {
    return await verifyLinearRequest(req, {
      maxSkewMs,
      webhookSecret: credentials?.webhookSecret,
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    log.warn("linear inbound verification failed", { error });
    return null;
  }
}

function hasString<T extends string>(
  value: Record<string, unknown>,
  key: T,
): value is Record<string, unknown> & Record<T, string> {
  return typeof value[key] === "string" && value[key].length > 0;
}

function readExternalUrls(
  value: unknown,
): readonly { readonly label: string; readonly url: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const urls = value.filter(
    (entry): entry is { readonly label: string; readonly url: string } =>
      isObject(entry) && typeof entry.label === "string" && typeof entry.url === "string",
  );
  return urls.length > 0 ? urls : undefined;
}

function jsonOk(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8" },
    status: 200,
  });
}
