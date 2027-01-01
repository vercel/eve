import type { ChannelEventContext, ChannelEventOf } from "#definitions/authoring/channel.js";
import type { ChannelOnEvent, ChannelOnSubscribe } from "#shared/channel-subscriptions.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { ChannelInboundResult } from "#channel/inbound-result.js";
import type { TurnPolicy } from "#channel/types.js";
import type { ChannelContinuationOps } from "#definitions/authoring/channel.js";

import { createLogger, logError } from "#context/logging.js";
import {
  emitGitHubWebhook,
  githubEventDefinitions,
  requireAppReceivesWebhook,
} from "#channels/github/subscriptions.js";
import {
  buildGitHubBinding,
  type GitHubHandle,
  type GitHubThread,
} from "#channels/github/binding.js";
import { getGitHubRepository, type GitHubApiOptions } from "#channels/github/api.js";
import {
  createGitHubBotNameResolver,
  createGitHubAppSlugResolver,
  type GitHubBotName,
  type GitHubChannelCredentials,
} from "#channels/github/auth.js";
import { GITHUB_CHANNEL_DEFAULT_ROUTE } from "#channels/github/constants.js";
import type { GitHubWebhookEventName } from "#channels/github/webhook-scopes.js";
import { createDefaultEvents, defaultOnComment } from "#channels/github/defaults.js";
import {
  parseGitHubWebhookEvent,
  type GitHubCheckRunEvent,
  type GitHubCheckSuiteEvent,
  type GitHubComment,
  type GitHubConversationRef,
  type GitHubDelivery,
  type GitHubInboundEvent,
  type GitHubIssueEvent,
  type GitHubPullRequestEvent,
  type GitHubRepositoryRef,
  type GitHubUser,
  type GitHubWorkflowRunEvent,
} from "#channels/github/inbound.js";
import {
  dispatchCheckRun,
  dispatchCheckSuite,
  dispatchIssue,
  dispatchIssueComment,
  dispatchPullRequest,
  dispatchPullRequestReviewComment,
  dispatchWorkflowRun,
} from "#channels/github/dispatch.js";
import {
  applyDeliveredGitHubState,
  continuationTokenFromState,
  conversationFromState,
  initialGitHubState,
  stateFromReceiveTarget,
  type GitHubChannelState,
} from "#channels/github/state.js";
import type { GitHubPullRequestContextConfig } from "#channels/github/pr-context.js";
import { verifyGitHubRequest } from "#channels/github/verify.js";
import { filterStatusByPullRequest } from "#channels/github/status-pulls.js";
import { defineChannel, POST, type Channel } from "#definitions/authoring/channel.js";
import { readNonEmptyString } from "#shared/guards.js";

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

/** Configures automatic repository checkout into the sandbox before a turn. */
export interface GitHubCheckoutConfig {
  /**
   * How Git authentication is delivered for checkout fetches.
   * `"firewall"` (default) adds the installation token through `sandbox.setNetworkPolicy()`.
   * `"command"` passes the authorization header only in the `git fetch` process environment
   * without writing it to `.git/config`, for Docker, Host, or custom sandboxes.
   */
  readonly delivery?: "firewall" | "command";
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
export type GitHubInboundResult = ChannelInboundResult;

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
  /**
   * Controls automatic repository checkout before each turn. Pass `{ delivery: "command" }`
   * for sandboxes without header-transforming network firewalls (such as Docker), or `false`
   * to skip automatic checkout.
   */
  readonly checkout?: false | GitHubCheckoutConfig;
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
       * send (`describeGitHubEvent(event)` formats the payload), `{ message, metadata? }` to also
       * attach structured metadata, `null` to drop the event, or `{ retire: true }` to end the
       * subscription. Filter on `event.name` (`check_suite.completed`) and on `subscription.input`,
       * and check `auth` against the repository: without `onSubscribe`, any session of the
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
      /**
       * Set it when `onSubscribe` denies every subscription without a `repo`. eve then skips the
       * account-wide lookup (`{ owner }`) for each webhook, which no subscription can hold.
       */
      readonly requireRepo?: boolean;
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
      : githubEventDefinitions(config.experimental?.subscriptions?.events, {
          api: config.api,
          credentials: config.credentials,
        });
  const dispatchOptions = { botName };
  const mergedEvents: GitHubChannelEvents = {
    ...createDefaultEvents({
      api: config.api,
      botName,
      checkout: config.checkout,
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
          onEvent: filterStatusByPullRequest(subscriptionsOnEvent),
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
        async (req, { experimental, from, waitUntil }) => {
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
                requireRepo: config.experimental?.subscriptions?.requireRepo,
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

          let event: GitHubInboundEvent | null;
          try {
            event = parseGitHubWebhookEvent({
              body,
              contentType: req.headers.get("content-type") ?? undefined,
              headers: req.headers,
            });
          } catch (error) {
            log.warn("inbound GitHub body is not valid JSON", { error });
            return jsonOk({ ignored: true, ok: true });
          }

          if (event === null) {
            if (missingHeaders.length > 0) {
              log.warn("GitHub webhook ignored because standard headers were missing", {
                missingHeaders,
              });
            }
            return jsonOk({ ignored: true, ok: true });
          }
          if (missingHeaders.length > 0) {
            log.warn("GitHub webhook missing standard headers; inferred metadata from payload", {
              deliveryId: event.delivery.id,
              event: event.delivery.event,
              missingHeaders,
              repository: event.repository.fullName,
            });
          }
          if (event.kind === "ping") return jsonOk({ ok: true });

          if (event.kind === "issue_comment" && event.action === "created") {
            waitUntil(
              dispatchIssueComment({
                botName,
                config,
                event,
                handler:
                  config.onComment ??
                  ((ctx, comment) => defaultOnComment(ctx, comment, dispatchOptions)),
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "pull_request_review_comment" && event.action === "created") {
            waitUntil(
              dispatchPullRequestReviewComment({
                botName,
                config,
                event,
                handler:
                  config.onComment ??
                  ((ctx, comment) => defaultOnComment(ctx, comment, dispatchOptions)),
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "issues" && config.onIssue !== undefined) {
            waitUntil(
              dispatchIssue({
                botName,
                config,
                event,
                handler: config.onIssue,
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "pull_request" && config.onPullRequest !== undefined) {
            waitUntil(
              dispatchPullRequest({
                botName,
                config,
                event,
                handler: config.onPullRequest,
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "check_suite" && config.onCheckSuite !== undefined) {
            waitUntil(
              dispatchCheckSuite({
                botName,
                config,
                event,
                handler: config.onCheckSuite,
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "check_run" && config.onCheckRun !== undefined) {
            waitUntil(
              dispatchCheckRun({
                botName,
                config,
                event,
                handler: config.onCheckRun,
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          if (event.kind === "workflow_run" && config.onWorkflowRun !== undefined) {
            waitUntil(
              dispatchWorkflowRun({
                botName,
                config,
                event,
                handler: config.onWorkflowRun,
                from,
              }),
            );
            return jsonOk({ ok: true });
          }

          return jsonOk({ ignored: true, ok: true });
        },
      ),
    ],

    async receive({ message, target, ...send }, { from }) {
      const receiveTarget = target as Partial<GitHubReceiveTarget>;
      const owner = readNonEmptyString(receiveTarget.owner);
      const repo = readNonEmptyString(receiveTarget.repo);
      if (owner === undefined || repo === undefined) {
        throw new Error("githubChannel().receive requires target.owner and target.repo.");
      }

      const destinationCount = [
        receiveTarget.issueNumber !== undefined,
        receiveTarget.pullRequestNumber !== undefined,
      ].filter(Boolean).length;
      if (destinationCount !== 1) {
        throw new Error(
          "githubChannel().receive requires exactly one of issueNumber or pullRequestNumber.",
        );
      }

      const repositoryInfo =
        receiveTarget.repositoryId !== undefined
          ? { id: receiveTarget.repositoryId, private: undefined }
          : await getGitHubRepository({
              api: config.api,
              credentials: config.credentials,
              installationId: receiveTarget.installationId,
              owner,
              repo,
            });

      const state = stateFromReceiveTarget({
        target: receiveTarget,
        owner,
        repo,
        repositoryId: repositoryInfo.id,
        repositoryPrivate: repositoryInfo.private,
      });

      if (receiveTarget.initialMessage !== undefined) {
        const { thread } = buildGitHubBinding({ config, state });
        await thread.post(receiveTarget.initialMessage);
      }

      return from(continuationTokenFromState(state)).send(message, {
        ...send,
        state,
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
