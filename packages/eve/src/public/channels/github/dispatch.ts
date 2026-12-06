import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { ChannelFrom } from "#channel/channel-operations.js";

import { createLogger, logError } from "#internal/logging.js";
import { listGitHubOpenCommitPullRequestNumbers } from "#public/channels/github/api.js";
import type { GitHubBotNameResolver } from "#public/channels/github/auth.js";
import { buildGitHubBinding } from "#public/channels/github/binding.js";
import {
  extractGitHubCommentTrigger,
  formatGitHubContextBlock,
  githubDeliveryIdempotencyKey,
  withCommitStatusPullRequests,
  type GitHubCheckRunWebhookEvent,
  type GitHubCheckSuiteWebhookEvent,
  type GitHubCiPayload,
  type GitHubCiWebhookEvent,
  type GitHubComment,
  type GitHubCommitStatusEvent,
  type GitHubCommitStatusWebhookEvent,
  type GitHubIssueComment,
  type GitHubIssueCommentEvent,
  type GitHubIssueWebhookEvent,
  type GitHubPullRequestReviewComment,
  type GitHubPullRequestReviewCommentEvent,
  type GitHubPullRequestWebhookEvent,
  type GitHubUser,
  type GitHubWorkflowRunWebhookEvent,
} from "#public/channels/github/inbound.js";
import {
  buildGitHubPullRequestContext,
  mergeGitHubContext,
} from "#public/channels/github/pr-context.js";
import {
  continuationTokenFromState,
  stateFromCiEvent,
  stateFromIssueCommentEvent,
  stateFromIssueEvent,
  stateFromPullRequestEvent,
  stateFromPullRequestReviewCommentEvent,
  type GitHubChannelState,
} from "#public/channels/github/state.js";
import type {
  GitHubChannelConfig,
  GitHubInboundContext,
  GitHubInboundResult,
} from "#public/channels/github/githubChannel.js";

const log = createLogger("github.dispatch");

type GitHubTurnEvent =
  | GitHubCiWebhookEvent
  | GitHubIssueCommentEvent
  | GitHubIssueWebhookEvent
  | GitHubPullRequestReviewCommentEvent
  | GitHubPullRequestWebhookEvent;

export async function dispatchIssueComment(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubIssueCommentEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onComment"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const botName = await input.botName();
  if (isIgnoredInboundComment(input.event.comment.body, input.event.comment.author, botName)) {
    return;
  }
  const ctx = buildInboundContext(input.config, input.event);
  await dispatchCommentTurn({
    body: input.event.comment.body,
    botName,
    commentUrl: input.event.comment.htmlUrl,
    event: input.event,
    handlerResult: () => input.handler(ctx, toGitHubComment(input.event.comment)),
    config: input.config,
    from: input.from,
    state: stateFromIssueCommentEvent(input.event),
  });
}

export async function dispatchPullRequestReviewComment(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubPullRequestReviewCommentEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onComment"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const botName = await input.botName();
  if (isIgnoredInboundComment(input.event.comment.body, input.event.comment.author, botName)) {
    return;
  }
  const ctx = buildInboundContext(input.config, input.event);
  await dispatchCommentTurn({
    body: input.event.comment.body,
    botName,
    commentUrl: input.event.comment.htmlUrl,
    event: input.event,
    handlerResult: () => input.handler(ctx, toGitHubComment(input.event.comment)),
    config: input.config,
    from: input.from,
    state: stateFromPullRequestReviewCommentEvent(input.event),
  });
}

export async function dispatchIssue(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubIssueWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onIssue"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const ctx = buildInboundContext(input.config, input.event);
  await dispatchWebhookEventTurn({
    botName: input.botName,
    config: input.config,
    event: input.event,
    handlerResult: () => input.handler(ctx, input.event.issue),
    message: formatIssueEventMessage(input.event),
    from: input.from,
    state: stateFromIssueEvent(input.event),
  });
}

export async function dispatchPullRequest(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubPullRequestWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onPullRequest"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const ctx = buildInboundContext(input.config, input.event);
  await dispatchWebhookEventTurn({
    botName: input.botName,
    config: input.config,
    event: input.event,
    handlerResult: () => input.handler(ctx, input.event.pullRequest),
    message: formatPullRequestEventMessage(input.event),
    from: input.from,
    state: stateFromPullRequestEvent(input.event),
  });
}

export async function dispatchCheckSuite(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubCheckSuiteWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onCheckSuite"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  await dispatchCiEvent({
    ...input,
    handlerResult: (ctx) => input.handler(ctx, input.event.checkSuite),
    message: formatCiEventMessage("Check suite", input.event.checkSuite),
  });
}

export async function dispatchCheckRun(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubCheckRunWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onCheckRun"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  await dispatchCiEvent({
    ...input,
    handlerResult: (ctx) => input.handler(ctx, input.event.checkRun),
    message: formatCiEventMessage("Check run", input.event.checkRun),
  });
}

export async function dispatchWorkflowRun(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubWorkflowRunWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onWorkflowRun"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  await dispatchCiEvent({
    ...input,
    handlerResult: (ctx) => input.handler(ctx, input.event.workflowRun),
    message: formatCiEventMessage("Workflow run", input.event.workflowRun),
  });
}

export async function dispatchCommitStatus(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubCommitStatusWebhookEvent;
  readonly handler: NonNullable<GitHubChannelConfig["onStatus"]>;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const event = withCommitStatusPullRequests(
    input.event,
    await listCommitStatusPullRequests(input.config, input.event),
  );
  await dispatchCiEvent({
    ...input,
    event,
    handlerResult: (ctx) => input.handler(ctx, event.status),
    message: formatCommitStatusMessage(event.status),
  });
}

async function listCommitStatusPullRequests(
  config: GitHubChannelConfig,
  event: GitHubCommitStatusWebhookEvent,
): Promise<readonly number[]> {
  try {
    return await listGitHubOpenCommitPullRequestNumbers({
      api: config.api,
      credentials: config.credentials,
      installationId: event.installationId,
      owner: event.repository.owner,
      repo: event.repository.name,
      sha: event.status.headSha,
    });
  } catch (error) {
    logError(log, "GitHub commit status pull-request lookup failed — swallowed", error, {
      deliveryId: event.delivery.id,
    });
    return [];
  }
}

async function dispatchCiEvent(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubCiWebhookEvent;
  readonly handlerResult: (
    ctx: GitHubInboundContext,
  ) => GitHubInboundResult | Promise<GitHubInboundResult>;
  readonly message: string;
  readonly from: ChannelFrom<GitHubChannelState>;
}): Promise<void> {
  const state = stateFromCiEvent(input.event);
  const ctx = buildInboundContext(input.config, input.event);
  if (state.pullRequestNumber === null) {
    const result = await runInboundHandler({
      event: input.event,
      handlerResult: () => input.handlerResult(ctx),
    });
    if (result !== null && result !== undefined) {
      log.warn("GitHub CI event cannot dispatch without an associated pull request", {
        deliveryId: input.event.delivery.id,
        event: input.event.kind,
      });
    }
    return;
  }

  await dispatchWebhookEventTurn({
    botName: input.botName,
    config: input.config,
    event: input.event,
    handlerResult: () => input.handlerResult(ctx),
    message: input.message,
    from: input.from,
    state,
  });
}

async function dispatchWebhookEventTurn(input: {
  readonly botName: GitHubBotNameResolver;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubCiWebhookEvent | GitHubIssueWebhookEvent | GitHubPullRequestWebhookEvent;
  readonly handlerResult: () => GitHubInboundResult | Promise<GitHubInboundResult>;
  readonly message: string;
  readonly from: ChannelFrom<GitHubChannelState>;
  readonly state: GitHubChannelState;
}): Promise<void> {
  const result = await runInboundHandler({
    event: input.event,
    handlerResult: input.handlerResult,
  });
  if (result === null || result === undefined) return;
  const botName = await input.botName();

  await sendGitHubTurn({
    auth: result.auth,
    botName,
    event: input.event,
    message: input.message,
    context: mergeGitHubContext({
      github: await buildPullRequestContext(input.config, input.state, input.event.delivery.id),
      hook: result.context,
    }),
    from: input.from,
    history: result.history,
    state: input.state,
    title: result.title,
    turnPolicy: result.turnPolicy,
  });
}

async function dispatchCommentTurn(input: {
  readonly body: string;
  readonly botName: string | undefined;
  readonly commentUrl: string | undefined;
  readonly config: GitHubChannelConfig;
  readonly event: GitHubIssueCommentEvent | GitHubPullRequestReviewCommentEvent;
  readonly handlerResult: () => GitHubInboundResult | Promise<GitHubInboundResult>;
  readonly from: ChannelFrom<GitHubChannelState>;
  readonly state: GitHubChannelState;
}): Promise<void> {
  const result = await runInboundHandler({
    event: input.event,
    handlerResult: input.handlerResult,
  });
  if (result === null || result === undefined) return;

  const trigger = extractGitHubCommentTrigger({
    body: input.body,
    botName: input.botName,
  });
  const message = trigger?.message ?? input.body.trim();

  await sendGitHubTurn({
    auth: result.auth,
    botName: input.botName,
    commentUrl: input.commentUrl,
    event: input.event,
    isMentioned: trigger !== null,
    message,
    typedText: trigger?.typedText,
    context: mergeGitHubContext({
      github: await buildPullRequestContext(input.config, input.state, input.event.delivery.id),
      hook: result.context,
    }),
    from: input.from,
    history: result.history,
    state: input.state,
    title: result.title,
    turnPolicy: result.turnPolicy,
  });
}

async function runInboundHandler(input: {
  readonly event: GitHubTurnEvent;
  readonly handlerResult: () => GitHubInboundResult | Promise<GitHubInboundResult>;
}): Promise<GitHubInboundResult | undefined> {
  try {
    return await input.handlerResult();
  } catch (error) {
    logError(log, "GitHub inbound handler failed", error, {
      deliveryId: input.event.delivery.id,
    });
    return undefined;
  }
}

async function sendGitHubTurn(input: {
  readonly auth: SessionAuthContext | null;
  readonly botName: string | undefined;
  readonly commentUrl?: string;
  readonly event: GitHubTurnEvent;
  readonly isMentioned?: boolean;
  readonly logMessage?: string;
  readonly message: string;
  readonly context: readonly string[] | undefined;
  readonly from: ChannelFrom<GitHubChannelState>;
  readonly history?: readonly SessionHistoryMessage[];
  readonly state: GitHubChannelState;
  readonly title: string | undefined;
  readonly turnPolicy?: TurnPolicy;
  readonly typedText?: string;
}): Promise<void> {
  const contextBlock = formatGitHubContextBlock({
    botName: input.botName,
    deliveryId: input.event.delivery.id,
    commentUrl: input.commentUrl,
    headSha: input.state.headSha,
    issueNumber: input.state.issueNumber,
    isMentioned: input.isMentioned,
    pullRequestNumber: input.state.pullRequestNumber,
    repository: input.event.repository,
    sender: input.event.sender,
  });

  try {
    await input.from(continuationTokenFromState(input.state)).send(input.message, {
      answerText: input.typedText,
      auth: input.auth,
      context: [contextBlock, ...(input.context ?? [])],
      history: input.history,
      idempotencyKey: await githubDeliveryIdempotencyKey(input.event.delivery.id),
      state: input.state,
      title: input.title,
      ...(input.turnPolicy !== undefined && { turnPolicy: input.turnPolicy }),
    });
  } catch (error) {
    logError(log, input.logMessage ?? "GitHub delivery failed", error, {
      deliveryId: input.event.delivery.id,
    });
  }
}

async function buildPullRequestContext(
  config: GitHubChannelConfig,
  state: GitHubChannelState,
  deliveryId: string,
): Promise<readonly string[] | undefined> {
  try {
    return await buildGitHubPullRequestContext({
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
    logError(log, "GitHub pull-request context failed — swallowed", error, { deliveryId });
    return undefined;
  }
}

function buildInboundContext(
  config: GitHubChannelConfig,
  event:
    | GitHubCiWebhookEvent
    | GitHubIssueCommentEvent
    | GitHubIssueWebhookEvent
    | GitHubPullRequestWebhookEvent
    | GitHubPullRequestReviewCommentEvent,
): GitHubInboundContext {
  const state =
    event.kind === "check_suite" ||
    event.kind === "check_run" ||
    event.kind === "status" ||
    event.kind === "workflow_run"
      ? stateFromCiEvent(event)
      : event.kind === "issue_comment"
        ? stateFromIssueCommentEvent(event)
        : event.kind === "issues"
          ? stateFromIssueEvent(event)
          : event.kind === "pull_request"
            ? stateFromPullRequestEvent(event)
            : stateFromPullRequestReviewCommentEvent(event);
  const binding = buildGitHubBinding({ config, state });
  return {
    conversation: event.conversation,
    delivery: event.delivery,
    github: binding.github,
    repository: event.repository,
    sender: event.sender,
    thread: binding.thread,
  };
}

function toGitHubComment(
  comment: GitHubIssueComment | GitHubPullRequestReviewComment,
): GitHubComment {
  return {
    author: comment.author,
    body: comment.body,
    htmlUrl: comment.htmlUrl,
    id: comment.id,
    raw: comment.raw,
    url: comment.url,
  };
}

function formatIssueEventMessage(event: GitHubIssueWebhookEvent): string {
  const title = readString(event.issue.raw.title);
  return `Issue ${event.issue.action}: #${event.issue.issueNumber}${title ? ` ${title}` : ""}`;
}

function formatPullRequestEventMessage(event: GitHubPullRequestWebhookEvent): string {
  const title = readString(event.pullRequest.raw.title);
  return `Pull request ${event.pullRequest.action}: #${event.pullRequest.pullRequestNumber}${
    title ? ` ${title}` : ""
  }`;
}

function formatCiEventMessage(label: string, event: GitHubCiPayload): string {
  const outcome = event.conclusion ?? event.status;
  return `${label} ${event.action}: ${ciEventId(event)}${outcome ? ` (${outcome})` : ""}`;
}

function formatCommitStatusMessage(status: GitHubCommitStatusEvent): string {
  return `Commit status ${status.state}: ${status.context}${
    status.description ? ` (${status.description})` : ""
  }`;
}

function ciEventId(event: GitHubCiPayload): number {
  if ("checkSuiteId" in event) return event.checkSuiteId;
  if ("checkRunId" in event) return event.checkRunId;
  return event.workflowRunId;
}

function isIgnoredInboundComment(
  body: string,
  author: GitHubUser | undefined,
  botName: string | undefined,
): boolean {
  if (body.includes("<!-- eve:github:")) return true;
  if (author?.type === "Bot") return true;
  const botLogin = botName ? `${botName}[bot]`.toLowerCase() : "";
  return botLogin.length > 0 && author?.login.toLowerCase() === botLogin;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
