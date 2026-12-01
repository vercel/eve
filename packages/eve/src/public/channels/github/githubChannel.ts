import type { ChannelFrom } from "#channel/channel-operations.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import type { PromptQueueState } from "#channel/prompt-queue.js";
import { renderTextInteraction } from "#channel/resolve-text.js";
import { postedIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  callGitHubApi,
  createGitHubIssueComment,
  createGitHubReaction,
  createGitHubReviewCommentReply,
  getGitHubRepository,
  type GitHubApiMethod,
  type GitHubApiOptions,
  type GitHubApiResponse,
  type GitHubJsonObject,
  type GitHubPostedComment,
  type GitHubReactionContent,
} from "#public/channels/github/api.js";
import {
  createGitHubAppSlugResolver,
  createGitHubBotNameResolver,
  type GitHubBotName,
  type GitHubBotNameResolver,
  type GitHubChannelCredentials,
} from "#public/channels/github/auth.js";
import { checkoutGitHubRepository } from "#public/channels/github/checkout.js";
import {
  extractGitHubCommentTrigger,
  formatGitHubContextBlock,
  githubContinuationToken,
  isIgnoredGitHubComment,
  parseGitHubWebhookEvent,
  shouldDispatchGitHubComment,
  type GitHubCheckRunEvent,
  type GitHubCheckSuiteEvent,
  type GitHubComment,
  type GitHubConversationKind,
  type GitHubConversationRef,
  type GitHubDelivery,
  type GitHubInboundEvent,
  type GitHubIssueEvent,
  type GitHubPullRequestEvent,
  type GitHubRepositoryRef,
  type GitHubUser,
  type GitHubWorkflowRunEvent,
} from "#public/channels/github/inbound.js";
import {
  buildGitHubPullRequestContext,
  type GitHubPullRequestContextConfig,
} from "#public/channels/github/pr-context.js";
import {
  emitGitHubWebhook,
  githubEventDefinitions,
  requireAppReceivesWebhook,
  type GitHubWebhookEventName,
} from "#public/channels/github/subscriptions.js";
import { verifyGitHubRequest } from "#public/channels/github/verify.js";
import { splitMessageText } from "#public/channels/shared/chunking.js";
import type { StandardChannelEvents } from "#public/channels/shared/platform.js";
import { jsonResponse, verifyOrUnauthorized } from "#public/channels/shared/webhook.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import type { ChannelOnEvent, ChannelOnSubscribe } from "#shared/channel-subscriptions.js";
import { readNonEmptyString } from "#shared/guards.js";
import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import type { RuntimeSandboxSession, SandboxSession } from "#shared/sandbox-session.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

const log = createLogger("github.channel");
const GITHUB_COMMENT_BODY_MAX_LENGTH = 65_536;

/** GitHub operations exposed to hooks and events. */
export interface GitHubHandle {
  readonly installationId: number | undefined;
  readonly repository: GitHubRepositoryRef;
  /** Calls an arbitrary GitHub REST path with installation-token auth. */
  request<T = unknown>(input: {
    readonly body?: GitHubJsonObject;
    readonly method: GitHubApiMethod;
    readonly path: string;
  }): Promise<GitHubApiResponse<T>>;
}

/** Thread-scoped operations for the current GitHub conversation. */
export interface GitHubThread {
  readonly kind: GitHubConversationKind;
  /** Posts a reply into the conversation. */
  post(message: string): Promise<GitHubPostedComment>;
  /** Adds a reaction to the triggering comment. */
  react(content: GitHubReactionContent): Promise<void>;
}

/** Durable, mutable per-conversation GitHub channel state, persisted as JSON. */
export interface GitHubChannelState extends PromptQueueState {
  baseRef: string | null;
  baseSha: string | null;
  checkoutPath: string | null;
  conversationKind: GitHubConversationKind;
  defaultBranch: string | null;
  headRef: string | null;
  headSha: string | null;
  installationId: number | null;
  issueNumber: number | null;
  owner: string;
  pullRequestNumber: number | null;
  repo: string;
  repositoryId: number;
  reviewCommentId: number | null;
  reviewThreadRootCommentId: number | null;
  triggeringCommentId: number | null;
  triggeringUserLogin: string | null;
  pendingSignIns?: Record<string, string>;
}

/** Target accepted by `receive(github, { target })` for proactive sessions. */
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

/** Result of a GitHub inbound hook. Return `null` to ignore; return `{ auth }` to dispatch. */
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

/** Event handlers for `githubChannel({ events })`. */
export type GitHubChannelEvents = StandardChannelEvents<GitHubEventContext>;

/** Configuration for {@link githubChannel}. */
export interface GitHubChannelConfig {
  readonly api?: GitHubApiOptions;
  /** The name the channel answers to in `@mentions`. */
  readonly botName?: GitHubBotName;
  readonly credentials?: GitHubChannelCredentials;
  readonly events?: GitHubChannelEvents;
  readonly progress?: GitHubProgressConfig;
  readonly pullRequestContext?: GitHubPullRequestContextConfig;
  readonly route?: string;
  /** Experimental. These fields can change in a minor release. */
  readonly experimental?: {
    readonly subscriptions?: {
      /** Makes GitHub webhook events subscribable with the `eve__subscribe` tool. */
      readonly onEvent: ChannelOnEvent;
      /** Decides whether a session may subscribe, when it calls `eve__subscribe`. */
      readonly onSubscribe?: ChannelOnSubscribe;
      /** Narrows the events a session can subscribe to. */
      readonly events?: readonly GitHubWebhookEventName[];
    };
  };
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Invoked for every `@mention` of the bot in an issue/PR comment or inline review comment. */
  onComment?(
    ctx: GitHubInboundContext,
    comment: GitHubComment,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
  /** Opt-in handler for `check_suite` webhook events. */
  onCheckSuite?(
    ctx: GitHubInboundContext,
    checkSuite: GitHubCheckSuiteEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
  /** Opt-in handler for `check_run` webhook events. */
  onCheckRun?(
    ctx: GitHubInboundContext,
    checkRun: GitHubCheckRunEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
  /** Opt-in handler for `issues` webhook events. */
  onIssue?(
    ctx: GitHubInboundContext,
    issue: GitHubIssueEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
  /** Opt-in handler for `pull_request` webhook events. */
  onPullRequest?(
    ctx: GitHubInboundContext,
    pullRequest: GitHubPullRequestEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
  /** Opt-in handler for `workflow_run` webhook events. */
  onWorkflowRun?(
    ctx: GitHubInboundContext,
    workflowRun: GitHubWorkflowRunEvent,
  ): GitHubInboundResult | Promise<GitHubInboundResult>;
}

/** Concrete return type of {@link githubChannel}. */
export interface GitHubChannel extends Channel<GitHubChannelState, GitHubReceiveTarget> {}

/** Projects a GitHub webhook actor into an eve {@link SessionAuthContext}. */
export function defaultGitHubAuth(ctx: GitHubInboundContext): SessionAuthContext {
  const { sender } = ctx;
  return {
    attributes: {
      conversation_kind: ctx.conversation.kind,
      delivery_id: ctx.delivery.id,
      installation_id: String(ctx.github.installationId ?? ""),
      issue_number: String(ctx.conversation.issueNumber ?? ""),
      pull_request_number: String(ctx.conversation.pullRequestNumber ?? ""),
      repository: ctx.repository.fullName,
      repository_id: String(ctx.repository.id),
      user_login: sender.login,
      user_type: sender.type,
    },
    authenticator: "github-webhook",
    issuer: `github:${ctx.repository.owner}`,
    principalId: `github:${sender.id}`,
    principalType: sender.type === "Bot" ? "service" : "user",
    subject: sender.login,
  };
}

const DELIVERED_STATE_FIELDS = [
  "baseRef",
  "baseSha",
  "defaultBranch",
  "headRef",
  "headSha",
  "reviewCommentId",
  "triggeringCommentId",
  "triggeringUserLogin",
] as const satisfies readonly (keyof GitHubChannelState)[];

function initialState(overrides: Partial<GitHubChannelState> = {}): GitHubChannelState {
  return {
    baseRef: null,
    baseSha: null,
    checkoutPath: null,
    conversationKind: "issue",
    defaultBranch: null,
    headRef: null,
    headSha: null,
    installationId: null,
    issueNumber: null,
    owner: "",
    pullRequestNumber: null,
    repo: "",
    repositoryId: 0,
    reviewCommentId: null,
    reviewThreadRootCommentId: null,
    triggeringCommentId: null,
    triggeringUserLogin: null,
    ...overrides,
  };
}

function stateFromEvent(event: Exclude<GitHubInboundEvent, { kind: "ping" }>): GitHubChannelState {
  const prRefs =
    "baseRef" in event
      ? {
          baseRef: event.baseRef,
          baseSha: event.baseSha,
          defaultBranch: event.defaultBranch,
          headRef: event.headRef,
          headSha: event.headSha,
        }
      : {};
  const common: Partial<GitHubChannelState> = {
    ...prRefs,
    installationId: event.installationId ?? null,
    owner: event.repository.owner,
    repo: event.repository.name,
    repositoryId: event.repository.id,
    triggeringUserLogin: event.sender.login,
  };
  if (event.kind === "issue_comment") {
    return initialState({
      ...common,
      conversationKind: event.conversation.kind,
      issueNumber: event.comment.issueNumber,
      pullRequestNumber: event.comment.pullRequestNumber,
      triggeringCommentId: event.comment.id,
    });
  }
  if (event.kind === "pull_request_review_comment") {
    return initialState({
      ...common,
      conversationKind: "review_thread",
      pullRequestNumber: event.comment.pullRequestNumber,
      reviewCommentId: event.comment.id,
      reviewThreadRootCommentId: event.comment.reviewThreadRootCommentId,
      triggeringCommentId: event.comment.id,
    });
  }
  if (event.kind === "issues") {
    return initialState({
      ...common,
      conversationKind: "issue",
      issueNumber: event.issue.issueNumber,
    });
  }
  if (event.kind === "pull_request") {
    const n = event.pullRequest.pullRequestNumber;
    return initialState({
      ...common,
      conversationKind: "pull_request",
      issueNumber: n,
      pullRequestNumber: n,
    });
  }
  const ci =
    event.kind === "check_suite"
      ? event.checkSuite
      : event.kind === "check_run"
        ? event.checkRun
        : event.workflowRun;
  const prNum = ci.pullRequests[0] ?? null;
  return initialState({
    ...common,
    conversationKind: "pull_request",
    headSha: ci.headSha,
    issueNumber: prNum,
    pullRequestNumber: prNum,
  });
}

function buildBinding(
  config: Pick<GitHubChannelConfig, "api" | "credentials">,
  state: GitHubChannelState,
): { readonly github: GitHubHandle; readonly thread: GitHubThread } {
  const repository: GitHubRepositoryRef = {
    fullName: `${state.owner}/${state.repo}`,
    id: state.repositoryId,
    name: state.repo,
    owner: state.owner,
    private: false,
  };
  const installationId = state.installationId ?? undefined;
  const reqNum = (v: number | null | undefined, name: string) => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    throw new Error(`githubChannel: missing ${name}.`);
  };
  const shared = {
    api: config.api,
    credentials: config.credentials,
    installationId,
    owner: state.owner,
    repo: state.repo,
  };
  const isReview = state.conversationKind === "review_thread";
  return {
    github: {
      installationId,
      repository,
      request: (req) =>
        callGitHubApi({
          api: config.api,
          body: req.body,
          credentials: config.credentials,
          installationId,
          method: req.method,
          path: req.path,
        }),
    },
    thread: {
      kind: state.conversationKind,
      post: (body) =>
        isReview
          ? createGitHubReviewCommentReply({
              ...shared,
              body,
              commentId: reqNum(
                state.reviewThreadRootCommentId ?? state.reviewCommentId,
                "reviewThreadRootCommentId",
              ),
              pullRequestNumber: reqNum(state.pullRequestNumber, "pullRequestNumber"),
            })
          : createGitHubIssueComment({
              ...shared,
              body,
              issueNumber: reqNum(state.issueNumber ?? state.pullRequestNumber, "issueNumber"),
            }),
      async react(content) {
        const commentId = isReview ? state.reviewCommentId : state.triggeringCommentId;
        if (commentId === null) return;
        await createGitHubReaction({
          ...shared,
          commentId,
          content,
          subject: isReview ? "pull_request_review_comment" : "issue_comment",
        });
      },
    },
  };
}

/** GitHub channel factory for GitHub App webhooks and proactive comments. */
export function githubChannel(config: GitHubChannelConfig = {}): GitHubChannel {
  const botName = createGitHubBotNameResolver({
    botName: config.botName,
    credentials: config.credentials,
  });
  const appSlug = createGitHubAppSlugResolver({ credentials: config.credentials });
  const subscriptionsOnEvent = config.experimental?.subscriptions?.onEvent;
  const subscriptionEvents = subscriptionsOnEvent
    ? githubEventDefinitions(config.experimental?.subscriptions?.events)
    : undefined;

  const postChunks = async (channel: GitHubEventContext, body: string) => {
    for (const chunk of splitMessageText(body, GITHUB_COMMENT_BODY_MAX_LENGTH)) {
      await channel.thread.post(chunk);
    }
  };

  const defaultEvents: GitHubChannelEvents = {
    ...surfaceEvents<GitHubEventContext>({
      post: postChunks,
      restart: "comment",
      requests: {
        showOne: async (channel, request: Interaction) => {
          const body = renderTextInteraction(request.request);
          const sections = [
            request.request.allowFreeform === true
              ? `${body}\n\nYou can also reply with a custom answer.`
              : body,
          ];
          const name = (await botName())?.trim();
          if (name) {
            const example = request.request.options?.[0]?.label ?? "<your answer>";
            sections.push(`Answer by mentioning me in a reply, e.g. \`@${name} ${example}\`.`);
          }
          await postChunks(channel, sections.join("\n\n"));
        },
      },
      signIns: (channel): SignInSurface => {
        const post = async (text: string) => {
          await postChunks(channel, text);
          return undefined;
        };
        return {
          private: false,
          postChallenge: async () => undefined,
          post,
          postStatus: (signIn) =>
            post(
              `Authorization required for ${signIn.displayName}. The person who asked must sign in before I can continue.`,
            ),
          posted: postedIn(channel.state, "pendingSignIns"),
        };
      },
    }),
    async "turn.started"(_event, ctx) {
      const { channel } = ctx;
      if (config.progress?.reactions !== false) {
        try {
          await channel.thread.react("eyes");
        } catch (error) {
          logError(log, "GitHub reaction failed — swallowed", error);
        }
      }
      try {
        const sandbox = await ctx.getSandbox();
        if (!("setNetworkPolicy" in sandbox)) {
          throw new Error(
            "GitHub checkout requires a sandbox provider with mutable network policy.",
          );
        }
        const s = channel.state;
        const checkout = await checkoutGitHubRepository(
          sandbox as RuntimeSandboxSession &
            SandboxSession & { setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> },
          {
            api: config.api,
            baseRef: s.baseRef,
            baseSha: s.baseSha,
            credentials: config.credentials,
            defaultBranch: s.defaultBranch,
            headRef: s.headRef,
            headSha: s.headSha,
            includeBase: s.pullRequestNumber !== null,
            installationId: s.installationId,
            owner: s.owner,
            pullRequestNumber: s.pullRequestNumber,
            repo: s.repo,
          },
        );
        s.checkoutPath = checkout.path;
        s.headSha = checkout.sha;
        s.baseRef = checkout.baseRef;
      } catch (error) {
        logError(log, "GitHub checkout failed — swallowed", error);
      }
    },
  };

  return defineChannel<GitHubChannelState, GitHubChannelContext, GitHubReceiveTarget>({
    turnPolicy: config.turnPolicy,
    state: initialState(),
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
    context(state) {
      const binding = buildBinding(config, state);
      return {
        conversation: {
          issueNumber: state.issueNumber,
          kind: state.conversationKind,
          pullRequestNumber: state.pullRequestNumber,
        },
        github: binding.github,
        repository: binding.github.repository,
        state,
        thread: binding.thread,
      };
    },
    deliver(payload, channel) {
      if (!payload.state) return;
      for (const field of DELIVERED_STATE_FIELDS) {
        if (field in payload.state) {
          Object.assign(channel.state, { [field]: payload.state[field] ?? null });
        }
      }
    },
    routes: [
      POST<GitHubChannelState>(
        config.route ?? "/eve/v1/github",
        async (req, { experimental, from, waitUntil }) => {
          const verified = await verifyOrUnauthorized(
            () =>
              verifyGitHubRequest(req, {
                webhookSecret: config.credentials?.webhookSecret,
                webhookVerifier: config.credentials?.webhookVerifier,
              }),
            (error) => log.warn("github inbound verification failed", { error }),
          );
          if (verified instanceof Response) return verified;
          const contentType = req.headers.get("content-type") ?? undefined;
          const missingHeaders = ["x-github-event", "x-github-delivery"].filter(
            (name) => !req.headers.get(name)?.trim(),
          );
          if (subscriptionEvents) {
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
                body: verified,
                contentType,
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
          let event: GitHubInboundEvent | null;
          try {
            event = parseGitHubWebhookEvent({ body: verified, contentType, headers: req.headers });
          } catch (error) {
            log.warn("inbound GitHub body is not valid JSON", { error });
            return jsonResponse({ ignored: true, ok: true });
          }
          if (!event) {
            if (missingHeaders.length > 0) {
              log.warn("GitHub webhook ignored because standard headers were missing", {
                missingHeaders,
              });
            }
            return jsonResponse({ ignored: true, ok: true });
          }
          if (missingHeaders.length > 0) {
            log.warn("GitHub webhook missing standard headers; inferred metadata from payload", {
              deliveryId: event.delivery.id,
              event: event.delivery.event,
              missingHeaders,
              repository: event.repository.fullName,
            });
          }
          if (event.kind === "ping") return jsonResponse({ ok: true });
          const task = planInboundDispatch(event, config, botName, from);
          if (!task) return jsonResponse({ ignored: true, ok: true });
          waitUntil(task);
          return jsonResponse({ ok: true });
        },
      ),
    ],
    async receive({ message, target, ...send }, { from }) {
      const t = target as Partial<GitHubReceiveTarget>;
      const owner = readNonEmptyString(t.owner);
      const repo = readNonEmptyString(t.repo);
      if (!owner || !repo) {
        throw new Error("githubChannel().receive requires target.owner and target.repo.");
      }
      if ((t.issueNumber !== undefined) === (t.pullRequestNumber !== undefined)) {
        throw new Error(
          "githubChannel().receive requires exactly one of issueNumber or pullRequestNumber.",
        );
      }
      const repositoryId =
        t.repositoryId ??
        (
          await getGitHubRepository({
            api: config.api,
            credentials: config.credentials,
            installationId: t.installationId,
            owner,
            repo,
          })
        ).id;
      const conversationKind: GitHubConversationKind =
        t.pullRequestNumber !== undefined ? "pull_request" : "issue";
      const state = initialState({
        conversationKind,
        installationId: t.installationId ?? null,
        issueNumber:
          conversationKind === "issue" ? (t.issueNumber ?? null) : (t.pullRequestNumber ?? null),
        owner,
        pullRequestNumber: t.pullRequestNumber ?? null,
        repo,
        repositoryId,
      });
      if (t.initialMessage !== undefined) {
        await buildBinding(config, state).thread.post(t.initialMessage);
      }
      return from(githubContinuationToken(state)).send(message, { ...send, state });
    },
    events: { ...defaultEvents, ...config.events },
  });
}

function planInboundDispatch(
  event: Exclude<GitHubInboundEvent, { kind: "ping" }>,
  config: GitHubChannelConfig,
  botName: GitHubBotNameResolver,
  from: ChannelFrom<GitHubChannelState>,
): Promise<void> | null {
  const isComment =
    (event.kind === "issue_comment" || event.kind === "pull_request_review_comment") &&
    event.action === "created";
  const hasHandler =
    isComment ||
    (event.kind === "issues" && config.onIssue) ||
    (event.kind === "pull_request" && config.onPullRequest) ||
    (event.kind === "check_suite" && config.onCheckSuite) ||
    (event.kind === "check_run" && config.onCheckRun) ||
    (event.kind === "workflow_run" && config.onWorkflowRun);
  if (!hasHandler) return null;

  return (async () => {
    const state = stateFromEvent(event);
    const binding = buildBinding(config, state);
    const ctx: GitHubInboundContext = {
      conversation: event.conversation,
      delivery: event.delivery,
      github: binding.github,
      repository: event.repository,
      sender: event.sender,
      thread: binding.thread,
    };

    let resolvedBotName: string | undefined;
    if (isComment) {
      resolvedBotName = await botName();
      if (isIgnoredGitHubComment(event.comment.body, event.comment.author, resolvedBotName)) return;
    }

    let result: GitHubInboundResult | undefined;
    try {
      if (isComment) {
        const { author, body, htmlUrl, id, raw, url } = event.comment;
        const comment: GitHubComment = { author, body, htmlUrl, id, raw, url };
        result = config.onComment
          ? await config.onComment(ctx, comment)
          : shouldDispatchGitHubComment({
                author,
                body,
                botName: resolvedBotName ?? (await botName()),
              })
            ? { auth: defaultGitHubAuth(ctx) }
            : null;
      } else if (event.kind === "issues") {
        result = await config.onIssue!(ctx, event.issue);
      } else if (event.kind === "pull_request") {
        result = await config.onPullRequest!(ctx, event.pullRequest);
      } else if (event.kind === "check_suite") {
        result = await config.onCheckSuite!(ctx, event.checkSuite);
      } else if (event.kind === "check_run") {
        result = await config.onCheckRun!(ctx, event.checkRun);
      } else if (event.kind === "workflow_run") {
        result = await config.onWorkflowRun!(ctx, event.workflowRun);
      }
    } catch (error) {
      logError(log, "GitHub inbound handler failed", error, { deliveryId: event.delivery.id });
      return;
    }
    if (!result) return;

    if (
      (event.kind === "check_suite" ||
        event.kind === "check_run" ||
        event.kind === "workflow_run") &&
      state.pullRequestNumber === null
    ) {
      log.warn("GitHub CI event cannot dispatch without an associated pull request", {
        deliveryId: event.delivery.id,
        event: event.kind,
      });
      return;
    }

    resolvedBotName ??= await botName();
    let message: string;
    let commentUrl: string | undefined;
    let isMentioned: boolean | undefined;
    if (event.kind === "issue_comment" || event.kind === "pull_request_review_comment") {
      const trigger = extractGitHubCommentTrigger({
        body: event.comment.body,
        botName: resolvedBotName,
      });
      message = trigger?.message ?? event.comment.body.trim();
      commentUrl = event.comment.htmlUrl;
      isMentioned = trigger !== null;
    } else if (event.kind === "issues") {
      const title = readNonEmptyString(event.issue.raw.title);
      message = `Issue ${event.issue.action}: #${event.issue.issueNumber}${title ? ` ${title}` : ""}`;
    } else if (event.kind === "pull_request") {
      const title = readNonEmptyString(event.pullRequest.raw.title);
      message = `Pull request ${event.pullRequest.action}: #${event.pullRequest.pullRequestNumber}${title ? ` ${title}` : ""}`;
    } else {
      const [label, ci, id] =
        event.kind === "check_suite"
          ? ["Check suite", event.checkSuite, event.checkSuite.checkSuiteId]
          : event.kind === "check_run"
            ? ["Check run", event.checkRun, event.checkRun.checkRunId]
            : ["Workflow run", event.workflowRun, event.workflowRun.workflowRunId];
      const outcome = ci.conclusion ?? ci.status;
      message = `${label} ${ci.action}: ${id}${outcome ? ` (${outcome})` : ""}`;
    }

    let prContext: readonly string[] | undefined;
    try {
      prContext = await buildGitHubPullRequestContext({
        api: config.api,
        baseSha: state.baseSha,
        config: config.pullRequestContext,
        credentials: config.credentials,
        headSha: state.headSha,
        installationId: state.installationId ?? undefined,
        owner: state.owner,
        pullRequestNumber: state.pullRequestNumber,
        repo: state.repo,
      });
    } catch (error) {
      logError(log, "GitHub pull-request context failed — swallowed", error, {
        deliveryId: event.delivery.id,
      });
    }

    const contextBlock = formatGitHubContextBlock({
      botName: resolvedBotName,
      commentUrl,
      deliveryId: event.delivery.id,
      headSha: state.headSha,
      issueNumber: state.issueNumber,
      isMentioned,
      pullRequestNumber: state.pullRequestNumber,
      repository: event.repository,
      sender: event.sender,
    });
    try {
      await from(githubContinuationToken(state)).send(message, {
        auth: result.auth,
        context: [contextBlock, ...(prContext ?? []), ...(result.context ?? [])],
        history: result.history,
        state,
        title: result.title,
        ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
      });
    } catch (error) {
      logError(log, "GitHub delivery failed", error, { deliveryId: event.delivery.id });
    }
  })();
}
