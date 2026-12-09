import type { ChannelEventContext, ChannelEventOf } from "#public/definitions/channel.js";
import type { ChannelOnEvent, ChannelOnSubscribe } from "#shared/channel-subscriptions.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { ChannelContinuationOps } from "#public/definitions/channel.js";

import { createLogger, logError } from "#internal/logging.js";
import {
  emitGitHubWebhook,
  githubEventDefinitions,
  requireAppReceivesWebhook,
} from "#public/channels/github/subscriptions.js";
import {
  buildGitHubBinding,
  type GitHubHandle,
  type GitHubThread,
} from "#public/channels/github/binding.js";
import {
  dispatchGitHubEvent,
  sendToGitHubTarget,
  type GitHubInboundEventContext,
} from "#public/channels/github/event-context.js";
import type { GitHubApiOptions } from "#public/channels/github/api.js";
import {
  createGitHubBotNameResolver,
  createGitHubAppSlugResolver,
  type GitHubBotNameResolver,
  type GitHubBotName,
  type GitHubChannelCredentials,
} from "#public/channels/github/auth.js";
import { GITHUB_CHANNEL_DEFAULT_ROUTE } from "#public/channels/github/constants.js";
import type { GitHubWebhookEventName } from "#public/channels/github/webhook-scopes.js";
import { createDefaultEvents, defaultOnComment } from "#public/channels/github/defaults.js";
import {
  isInferredGitHubDeliveryId,
  parseGitHubInboundEvent,
  parseGitHubWebhookEnvelope,
  type GitHubCheckRunEvent,
  type GitHubCheckSuiteEvent,
  type GitHubComment,
  type GitHubCommitStatusEvent,
  type GitHubConversationRef,
  type GitHubDelivery,
  type GitHubInboundEvent,
  type GitHubIssueEvent,
  type GitHubPullRequestEvent,
  type GitHubRepositoryRef,
  type GitHubUser,
  type GitHubWebhookEnvelope,
  type GitHubWebhookEvent,
  type GitHubWorkflowRunEvent,
} from "#public/channels/github/inbound.js";
import {
  dispatchCheckRun,
  dispatchCheckSuite,
  dispatchCommitStatus,
  dispatchIssue,
  dispatchIssueComment,
  dispatchPullRequest,
  dispatchPullRequestReviewComment,
  dispatchWorkflowRun,
} from "#public/channels/github/dispatch.js";
import {
  applyDeliveredGitHubState,
  conversationFromState,
  initialGitHubState,
  type GitHubChannelState,
} from "#public/channels/github/state.js";
import type { GitHubPullRequestContextConfig } from "#public/channels/github/pr-context.js";
import { verifyGitHubRequest } from "#public/channels/github/verify.js";
import { defineChannel, POST, type Channel } from "#public/definitions/channel.js";
import { markEventHandled } from "#channel/handled-events.js";
import type { ChannelFrom } from "#channel/channel-operations.js";

const log = createLogger("github.channel");

/**
 * Target accepted by `receive(github, { target })` for proactive sessions.
 * Requires `owner`, `repo`, and exactly one of `issueNumber` or
 * `pullRequestNumber`; supplying both numbers or neither throws.
 */
export interface GitHubReceiveTarget {
  readonly initialMessage?: string;
  readonly installationId?: number;
  readonly issueNumber?: number;
  readonly owner: string;
  readonly pullRequestNumber?: number;
  /** Optional shortcut that avoids a repository metadata API call. */
  readonly repositoryId?: number;
  readonly repo: string;
}

/** Optional acknowledgement progress surfaces for GitHub conversations. */
export interface GitHubProgressConfig {
  readonly reactions?: boolean;
}

/** Pre-dispatch GitHub context passed to inbound hooks. */
export interface GitHubInboundContext {
  readonly conversation: GitHubConversationRef;
  readonly delivery: GitHubDelivery;
  readonly github: GitHubHandle;
  readonly repository: GitHubRepositoryRef;
  readonly sender: GitHubUser;
  readonly thread: GitHubThread;
}

/** Channel-owned GitHub context rebuilt from persisted channel state. */
export interface GitHubChannelContext {
  readonly conversation: GitHubConversationRef;
  readonly github: GitHubHandle;
  readonly repository: GitHubRepositoryRef;
  readonly thread: GitHubThread;
  state: GitHubChannelState;
}

/** Event-handler GitHub context, including continuation routing. */
export interface GitHubEventContext extends GitHubChannelContext, ChannelContinuationOps {}

/**
 * Result of a GitHub inbound hook. Return `null` to acknowledge without
 * dispatching; return `{ auth }` to dispatch. Optional `context` strings are
 * added as `role: "user"` messages before the dispatched turn.
 */
export type GitHubInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Overrides the workflow run title without changing the message sent to the model. */
  readonly title?: string;
  /** How this one message treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;

/**
 * Return type of GitHub inbound hooks: a {@link GitHubInboundResult} or a
 * promise for one.
 */

type GitHubEventHandler<T extends SessionEvent["type"]> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<GitHubEventContext>,
) => void | Promise<void>;

/**
 * Event handlers for `githubChannel({ events })`. The channel installs built-in
 * handlers for `turn.started` (eyes reaction plus repo checkout),
 * `content.completed` (posts the reply), `interaction.opened` and `interaction.settled`
 * (post each prompt in turn), and `session.ended`/`turn.settled` (posts an error comment). A handler supplied
 * here replaces the built-in for that key rather than running alongside it.
 */
export interface GitHubChannelEvents {
  readonly "call.progress"?: GitHubEventHandler<"call.progress">;
  readonly "call.settled"?: GitHubEventHandler<"call.settled">;
  readonly "call.requested"?: GitHubEventHandler<"call.requested">;
  readonly "interaction.opened"?: GitHubEventHandler<"interaction.opened">;
  readonly "interaction.settled"?: GitHubEventHandler<"interaction.settled">;
  readonly "response.admitted"?: GitHubEventHandler<"response.admitted">;
  readonly "content.delta"?: GitHubEventHandler<"content.delta">;
  readonly "content.completed"?: GitHubEventHandler<"content.completed">;
  readonly "session.ended"?: GitHubEventHandler<"session.ended">;
  readonly "delivery.settled"?: GitHubEventHandler<"delivery.settled">;
  readonly "turn.settled"?: GitHubEventHandler<"turn.settled">;
  readonly "turn.started"?: GitHubEventHandler<"turn.started">;
}

/** Configuration for {@link githubChannel}. */
export interface GitHubChannelConfig {
  readonly api?: GitHubApiOptions;
  /**
   * The name the channel answers to in `@mentions`, supplied directly or
   * resolved lazily on first use inside request handling. Falls back to the
   * credentials' `appSlug`, then `GITHUB_APP_SLUG`.
   */
  readonly botName?: GitHubBotName;
  readonly credentials?: GitHubChannelCredentials;
  readonly events?: GitHubChannelEvents;
  readonly progress?: GitHubProgressConfig;
  readonly pullRequestContext?: GitHubPullRequestContextConfig;
  readonly route?: string;
  /** Experimental. These fields can change in a minor release. */
  readonly experimental?: {
    readonly subscriptions?: {
      /**
       * Makes GitHub webhook events subscribable with the `eve__subscribe` tool, and runs for each
       * subscription and each event it receives, as the subscribed session. Return the message to
       * send (`describeGitHubEvent(event)` formats the payload) or `null` to drop the event.
       * Filter on `event.name` (`check_suite.completed`) and on `subscription.input`, and check
       * `auth` against the repository: without `onSubscribe`, any session of the
       * agent can subscribe to any repository the GitHub App is installed on. Nothing is
       * subscribable without `onEvent`.
       */
      readonly onEvent: ChannelOnEvent;
      /**
       * Decides whether a session may subscribe, when it calls `eve__subscribe`. Check `auth`
       * against `subscription.input.owner` and `.repo` (absent for an event of the whole
       * account), and throw to deny: any session of the agent can otherwise subscribe to any
       * repository the GitHub App is installed on. Return `{ input }` to narrow the scope, for
       * example to drop `number`.
       */
      readonly onSubscribe?: ChannelOnSubscribe;
      /**
       * Narrows the events a session can subscribe to, for `eve__search` and for `eve__subscribe`.
       * Each entry is an event such as `check_suite`, or an event and action such as
       * `check_suite.completed`. Defaults to every GitHub webhook event.
       */
      readonly events?: readonly GitHubWebhookEventName[];
    };
  };
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;

  /**
   * Invoked for every `@mention` of the bot in an issue/PR timeline comment or
   * an inline review comment; `ctx.conversation.kind` distinguishes the surface.
   * Return `{ auth }` to dispatch or `null` to ignore. Replaces the default
   * mention gate.
   */
  onComment?(
    ctx: GitHubInboundContext,
    comment: GitHubComment,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `check_suite` webhook events. There is no default
   * dispatch. A dispatched turn is anchored to the first associated pull
   * request.
   */
  onCheckSuite?(
    ctx: GitHubInboundContext,
    checkSuite: GitHubCheckSuiteEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `check_run` webhook events. There is no default
   * dispatch. A dispatched turn is anchored to the first associated pull
   * request.
   */
  onCheckRun?(
    ctx: GitHubInboundContext,
    checkRun: GitHubCheckRunEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `status` webhook events (commit statuses). There is no
   * default dispatch. GitHub sends no pull request list with a commit status,
   * so eve looks up the commit's pull requests before calling the hook, and
   * only when this hook is set. A dispatched turn is anchored to the first
   * associated pull request.
   */
  onStatus?(
    ctx: GitHubInboundContext,
    status: GitHubCommitStatusEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `issues` webhook events. There is no default dispatch;
   * define this to act on issues (e.g. `issue.action === "opened"`).
   */
  onIssue?(
    ctx: GitHubInboundContext,
    issue: GitHubIssueEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `pull_request` webhook events. There is no default
   * dispatch; define this to act on PRs (e.g. `pullRequest.action === "opened"`).
   */
  onPullRequest?(
    ctx: GitHubInboundContext,
    pullRequest: GitHubPullRequestEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for `workflow_run` webhook events. There is no default
   * dispatch. A dispatched turn is anchored to the first associated pull
   * request.
   */
  onWorkflowRun?(
    ctx: GitHubInboundContext,
    workflowRun: GitHubWorkflowRunEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;

  /**
   * Opt-in handler for every signed webhook that no other hook claims, such as
   * `merge_group`, `deployment_status`, `push`, edited comments, or an `issues`
   * event when `onIssue` is unset. It runs after the webhook is acknowledged
   * and dispatches nothing itself: call `ctx.send` to start a turn. Created
   * comments always belong to `onComment` (or its default), and `ping` never
   * reaches this hook. A redelivery of the same `x-github-delivery` runs the
   * handler once per channel instance.
   */
  onEvent?(ctx: GitHubInboundEventContext, event: GitHubWebhookEvent): void | Promise<void>;
}

/** Concrete return type of {@link githubChannel}. */
export interface GitHubChannel extends Channel<GitHubChannelState, GitHubReceiveTarget> {}

/** GitHub channel factory for GitHub App webhooks and proactive comments. */
export function githubChannel(config: GitHubChannelConfig = {}): GitHubChannel {
  const botName = createGitHubBotNameResolver({
    botName: config.botName,
    credentials: config.credentials,
  });
  const appSlug = createGitHubAppSlugResolver({ credentials: config.credentials });
  const subscriptionsOnEvent = config.experimental?.subscriptions?.onEvent;
  const subscriptionEvents =
    subscriptionsOnEvent === undefined
      ? undefined
      : githubEventDefinitions(config.experimental?.subscriptions?.events);
  const dispatchOptions = { botName };
  const handledDeliveries = new Set<string>();
  const mergedEvents: GitHubChannelEvents = {
    ...createDefaultEvents({
      api: config.api,
      botName,
      credentials: config.credentials,
      progress: config.progress,
    }),
    ...config.events,
  };

  const channel = defineChannel<GitHubChannelState, GitHubChannelContext, GitHubReceiveTarget>({
    turnPolicy: config.turnPolicy,
    state: initialGitHubState(),
    experimental: subscriptionsOnEvent &&
      subscriptionEvents && {
        subscriptions: {
          onEvent: subscriptionsOnEvent,
          onSubscribe: async (subscriber) => {
            const grant = await config.experimental?.subscriptions?.onSubscribe?.(subscriber);
            await requireAppReceivesWebhook({
              api: config.api,
              appSlug,
              credentials: config.credentials,
              event: subscriber.subscription.event,
            });
            return grant;
          },
          catalog: subscriptionEvents,
        },
      },

    context(state, session) {
      return rebuildGitHubContext(state, session, config);
    },

    deliver(payload, channel) {
      applyDeliveredGitHubState(channel.state, payload.state);
    },

    routes: [
      POST<GitHubChannelState>(
        config.route ?? GITHUB_CHANNEL_DEFAULT_ROUTE,
        async (req, { experimental, from, resolveSession, waitUntil }) => {
          const body = await verifyInbound(req, config.credentials);
          if (body === null) return new Response("unauthorized", { status: 401 });
          const missingHeaders = missingGitHubWebhookHeaders(req.headers);

          if (subscriptionEvents !== undefined) {
            try {
              await emitGitHubWebhook({
                appSlug: async () => {
                  try {
                    return await appSlug();
                  } catch (error) {
                    logError(
                      log,
                      "githubChannel: appSlug resolver failed; retrying on the next event",
                      error,
                    );
                    return undefined;
                  }
                },
                body,
                contentType: req.headers.get("content-type") ?? undefined,
                declaredEvents: subscriptionEvents,
                emit: experimental.subscriptions.emit,
                headers: req.headers,
              });
            } catch (error) {
              logError(log, "GitHub subscription delivery failed", error, {
                deliveryId: req.headers.get("x-github-delivery"),
                event: req.headers.get("x-github-event"),
              });
              return new Response("subscription delivery failed", { status: 503 });
            }
          }

          let envelope: GitHubWebhookEnvelope | null;
          try {
            envelope = parseGitHubWebhookEnvelope({
              body,
              contentType: req.headers.get("content-type") ?? undefined,
              headers: req.headers,
            });
          } catch (error) {
            log.warn("inbound GitHub body is not valid JSON", { error });
            return jsonOk({ ignored: true, ok: true });
          }

          if (envelope === null) {
            if (missingHeaders.length > 0) {
              log.warn("GitHub webhook ignored because standard headers were missing", {
                missingHeaders,
              });
            }
            return jsonOk({ ignored: true, ok: true });
          }
          if (missingHeaders.length > 0) {
            log.warn("GitHub webhook missing standard headers; inferred metadata from payload", {
              deliveryId: envelope.delivery.id,
              event: envelope.delivery.event,
              missingHeaders,
              repository: envelope.repository?.fullName,
            });
          }
          if (envelope.delivery.event === "ping") return jsonOk({ ok: true });

          const event = parseGitHubInboundEvent(envelope);
          const typedDispatch =
            event === null
              ? undefined
              : dispatchTypedEvent({ botName, config, dispatchOptions, event, from });
          if (typedDispatch !== undefined) {
            waitUntil(typedDispatch);
            return jsonOk({ ok: true });
          }

          if (config.onEvent === undefined) return jsonOk({ ignored: true, ok: true });
          if (isDuplicateDelivery(envelope.delivery, handledDeliveries)) {
            log.debug("GitHub duplicate webhook delivery ignored", {
              deliveryId: envelope.delivery.id,
              event: envelope.delivery.event,
            });
            return jsonOk({ ok: true });
          }
          waitUntil(
            dispatchGitHubEvent({
              config,
              envelope,
              from,
              handler: config.onEvent,
              resolveSession,
            }),
          );
          return jsonOk({ ok: true });
        },
      ),
    ],

    receive({ message, target, ...send }, { from }) {
      return sendToGitHubTarget({
        config,
        from,
        message,
        operation: "githubChannel().receive",
        options: send,
        target: target as GitHubReceiveTarget,
      });
    },

    events: mergedEvents,
  });

  return channel;
}

function rebuildGitHubContext(
  state: GitHubChannelState,
  _session: ChannelContext,
  config: GitHubChannelConfig,
): GitHubChannelContext {
  const binding = buildGitHubBinding({ config, state });
  return {
    conversation: conversationFromState(state),
    github: binding.github,
    repository: binding.github.repository,
    state,
    thread: binding.thread,
  };
}

function dispatchTypedEvent(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly dispatchOptions: { readonly botName: GitHubBotNameResolver };
  readonly event: GitHubInboundEvent;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> | undefined {
  const { botName, config, dispatchOptions, event, from } = input;
  const onComment: NonNullable<GitHubChannelConfig["onComment"]> =
    config.onComment ?? ((ctx, comment) => defaultOnComment(ctx, comment, dispatchOptions));
  switch (event.kind) {
    case "issue_comment":
      return event.action === "created"
        ? dispatchIssueComment({ botName, config, event, handler: onComment, from })
        : undefined;
    case "pull_request_review_comment":
      return event.action === "created"
        ? dispatchPullRequestReviewComment({ botName, config, event, handler: onComment, from })
        : undefined;
    case "issues":
      return config.onIssue === undefined
        ? undefined
        : dispatchIssue({ botName, config, event, handler: config.onIssue, from });
    case "pull_request":
      return config.onPullRequest === undefined
        ? undefined
        : dispatchPullRequest({ botName, config, event, handler: config.onPullRequest, from });
    case "check_suite":
      return config.onCheckSuite === undefined
        ? undefined
        : dispatchCheckSuite({ botName, config, event, handler: config.onCheckSuite, from });
    case "check_run":
      return config.onCheckRun === undefined
        ? undefined
        : dispatchCheckRun({ botName, config, event, handler: config.onCheckRun, from });
    case "status":
      return config.onStatus === undefined
        ? undefined
        : dispatchCommitStatus({ botName, config, event, handler: config.onStatus, from });
    case "workflow_run":
      return config.onWorkflowRun === undefined
        ? undefined
        : dispatchWorkflowRun({ botName, config, event, handler: config.onWorkflowRun, from });
    case "ping":
      return undefined;
  }
}

function isDuplicateDelivery(delivery: GitHubDelivery, handledDeliveries: Set<string>): boolean {
  if (isInferredGitHubDeliveryId(delivery.id)) return false;
  if (handledDeliveries.has(delivery.id)) return true;
  markEventHandled(delivery.id, handledDeliveries);
  return false;
}

async function verifyInbound(
  req: Request,
  credentials: GitHubChannelCredentials | undefined,
): Promise<string | null> {
  try {
    return await verifyGitHubRequest(req, {
      webhookSecret: credentials?.webhookSecret,
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    log.warn("github inbound verification failed", { error });
    return null;
  }
}

function missingGitHubWebhookHeaders(headers: Headers): readonly string[] {
  return ["x-github-event", "x-github-delivery"].filter((name) => {
    const value = headers.get(name);
    return value === null || value.trim().length === 0;
  });
}

function jsonOk(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8" },
    status: 200,
  });
}
