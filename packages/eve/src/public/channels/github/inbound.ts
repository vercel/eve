import { asIdString, asNumber, asRecord, asString } from "#public/channels/shared/json.js";
import { buildContextBlock } from "#public/channels/shared/platform.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** GitHub conversation kinds represented by the channel state. */
export type GitHubConversationKind = "issue" | "pull_request" | "review_thread";

/** Stable repository identity normalized from webhook payloads. */
export interface GitHubRepositoryRef {
  readonly fullName: string;
  readonly id: number;
  readonly name: string;
  readonly owner: string;
  readonly private: boolean;
}

/** GitHub actor metadata normalized from webhook payloads. */
export interface GitHubUser {
  readonly htmlUrl: string | undefined;
  readonly id: number;
  readonly login: string;
  readonly type: string;
  readonly url: string | undefined;
}

/** GitHub webhook delivery metadata. */
export interface GitHubDelivery {
  readonly event: string;
  readonly hookId: string | undefined;
  readonly id: string;
}

/** Channel-local conversation reference. */
export interface GitHubConversationRef {
  readonly issueNumber: number | null;
  readonly kind: GitHubConversationKind;
  readonly pullRequestNumber: number | null;
}

/** Normalized GitHub comment handed to the `onComment` hook. */
export interface GitHubComment {
  readonly author: GitHubUser | undefined;
  readonly body: string;
  readonly htmlUrl: string | undefined;
  readonly id: number;
  readonly raw: JsonObject;
  readonly url: string | undefined;
}

export interface GitHubIssueComment extends GitHubComment {
  readonly issueNumber: number;
  readonly pullRequestNumber: number | null;
}

export interface GitHubPullRequestReviewComment extends GitHubComment {
  readonly inReplyToId: number | null;
  readonly pullRequestNumber: number;
  readonly reviewThreadRootCommentId: number;
}

/** Common `issues` webhook actions, kept open to any action GitHub sends. */
export type GitHubIssueAction =
  | "assigned"
  | "closed"
  | "edited"
  | "labeled"
  | "opened"
  | "reopened"
  | "unassigned"
  | "unlabeled"
  | (string & {});

/** Common `pull_request` webhook actions, kept open to any action GitHub sends. */
export type GitHubPullRequestAction =
  | "closed"
  | "edited"
  | "labeled"
  | "opened"
  | "ready_for_review"
  | "reopened"
  | "synchronize"
  | "unlabeled"
  | (string & {});

/** Normalized issue event payload. */
export interface GitHubIssueEvent {
  readonly action: GitHubIssueAction;
  readonly issueNumber: number;
  readonly raw: JsonObject;
}

/** Normalized pull-request event payload. */
export interface GitHubPullRequestEvent {
  readonly action: GitHubPullRequestAction;
  readonly headSha: string | null;
  readonly pullRequestNumber: number;
  readonly raw: JsonObject;
}

/** GitHub App identity attached to CI webhook payloads. */
export interface GitHubAppRef {
  readonly slug: string | null;
}

/** Common fields normalized from GitHub CI webhook payloads. */
export interface GitHubCiEvent {
  readonly action: string;
  readonly app: GitHubAppRef;
  readonly conclusion: string | null;
  readonly headSha: string | null;
  readonly pullRequests: readonly number[];
  readonly raw: JsonObject;
  readonly status: string | null;
}

/** Normalized `check_suite` webhook payload. */
export interface GitHubCheckSuiteEvent extends GitHubCiEvent {
  readonly checkSuiteId: number;
}

/** Normalized `check_run` webhook payload. */
export interface GitHubCheckRunEvent extends GitHubCiEvent {
  readonly checkRunId: number;
}

/** Normalized `workflow_run` webhook payload. */
export interface GitHubWorkflowRunEvent extends GitHubCiEvent {
  readonly workflowRunId: number;
}

/** Normalized payload accepted by one of the GitHub CI event hooks. */
export type GitHubCiPayload = GitHubCheckRunEvent | GitHubCheckSuiteEvent | GitHubWorkflowRunEvent;

interface GitHubInboundEventBase {
  readonly delivery: GitHubDelivery;
  readonly installationId: number | undefined;
  readonly raw: JsonObject;
  readonly repository: GitHubRepositoryRef;
  readonly sender: GitHubUser;
}

interface GitHubPrRefs {
  readonly baseRef: string | null;
  readonly baseSha: string | null;
  readonly defaultBranch: string | null;
  readonly headRef: string | null;
  readonly headSha: string | null;
}

export type GitHubPingEvent = GitHubInboundEventBase & { readonly kind: "ping" };
export type GitHubIssueCommentEvent = GitHubInboundEventBase &
  GitHubPrRefs & {
    readonly action: string;
    readonly comment: GitHubIssueComment;
    readonly conversation: GitHubConversationRef;
    readonly kind: "issue_comment";
  };
export type GitHubPullRequestReviewCommentEvent = GitHubInboundEventBase &
  GitHubPrRefs & {
    readonly action: string;
    readonly comment: GitHubPullRequestReviewComment;
    readonly conversation: GitHubConversationRef;
    readonly kind: "pull_request_review_comment";
  };
export type GitHubIssueWebhookEvent = GitHubInboundEventBase & {
  readonly action: string;
  readonly conversation: GitHubConversationRef;
  readonly issue: GitHubIssueEvent;
  readonly kind: "issues";
};
export type GitHubPullRequestWebhookEvent = GitHubInboundEventBase &
  GitHubPrRefs & {
    readonly action: string;
    readonly conversation: GitHubConversationRef;
    readonly kind: "pull_request";
    readonly pullRequest: GitHubPullRequestEvent;
  };
export type GitHubCheckSuiteWebhookEvent = GitHubInboundEventBase & {
  readonly checkSuite: GitHubCheckSuiteEvent;
  readonly conversation: GitHubConversationRef;
  readonly kind: "check_suite";
};
export type GitHubCheckRunWebhookEvent = GitHubInboundEventBase & {
  readonly checkRun: GitHubCheckRunEvent;
  readonly conversation: GitHubConversationRef;
  readonly kind: "check_run";
};
export type GitHubWorkflowRunWebhookEvent = GitHubInboundEventBase & {
  readonly conversation: GitHubConversationRef;
  readonly kind: "workflow_run";
  readonly workflowRun: GitHubWorkflowRunEvent;
};
export type GitHubCiWebhookEvent =
  | GitHubCheckRunWebhookEvent
  | GitHubCheckSuiteWebhookEvent
  | GitHubWorkflowRunWebhookEvent;
export type GitHubInboundEvent =
  | GitHubCiWebhookEvent
  | GitHubIssueCommentEvent
  | GitHubIssueWebhookEvent
  | GitHubPingEvent
  | GitHubPullRequestReviewCommentEvent
  | GitHubPullRequestWebhookEvent;

const EMPTY_PR_REFS: GitHubPrRefs = {
  baseRef: null,
  baseSha: null,
  defaultBranch: null,
  headRef: null,
  headSha: null,
};

/** Builds the channel-local continuation token for a GitHub conversation. */
export function githubContinuationToken(input: {
  readonly conversationKind: GitHubConversationKind;
  readonly issueNumber?: number | null;
  readonly pullRequestNumber?: number | null;
  readonly repositoryId: number;
  readonly reviewThreadRootCommentId?: number | null;
}): string {
  const req = (v: number | null | undefined, name: string) => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    throw new Error(`githubContinuationToken requires ${name}.`);
  };
  if (input.conversationKind === "issue") {
    return `repo:${input.repositoryId}:issue:${req(input.issueNumber, "issueNumber")}`;
  }
  const pr = req(input.pullRequestNumber, "pullRequestNumber");
  if (input.conversationKind === "pull_request") return `repo:${input.repositoryId}:pull:${pr}`;
  return `repo:${input.repositoryId}:pull:${pr}:review-comment:${req(input.reviewThreadRootCommentId, "reviewThreadRootCommentId")}`;
}

export function isIgnoredGitHubComment(
  body: string,
  author: GitHubUser | undefined,
  botName: string | undefined,
): boolean {
  if (body.includes("<!-- eve:github:") || author?.type === "Bot") return true;
  const botLogin = botName ? `${botName}[bot]`.toLowerCase() : "";
  return botLogin.length > 0 && author?.login.toLowerCase() === botLogin;
}

export function shouldDispatchGitHubComment(input: {
  readonly author?: GitHubUser;
  readonly body: string;
  readonly botName?: string;
}): boolean {
  return (
    !isIgnoredGitHubComment(input.body, input.author, input.botName) &&
    extractGitHubCommentTrigger(input) !== null
  );
}

export function extractGitHubCommentTrigger(input: {
  readonly body: string;
  readonly botName?: string;
}): { readonly kind: "mention"; readonly message: string; readonly token: string } | null {
  const botName = input.botName?.trim();
  if (!botName) return null;
  const escaped = botName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const mention = new RegExp(`@${escaped}(?=$|[^A-Za-z0-9_-])`, "iu").exec(input.body);
  if (!mention) return null;
  const message =
    `${input.body.slice(0, mention.index)}${input.body.slice(mention.index + mention[0].length)}`.trim();
  return { kind: "mention", message, token: mention[0] };
}

export function formatGitHubContextBlock(input: {
  readonly botName?: string;
  readonly commentUrl?: string;
  readonly deliveryId: string;
  readonly headSha?: string | null;
  readonly issueNumber?: number | null;
  readonly isMentioned?: boolean;
  readonly pullRequestNumber?: number | null;
  readonly repository: GitHubRepositoryRef;
  readonly sender: GitHubUser;
}): string {
  return buildContextBlock("github_context", [
    ["repository", input.repository.fullName],
    ["repository_id", input.repository.id],
    ["issue_number", input.issueNumber],
    ["pull_request_number", input.pullRequestNumber],
    ["bot_name", input.botName],
    ["is_mentioned", input.isMentioned],
    ["sender", input.sender.login],
    ["sender_type", input.sender.type],
    ["comment_url", input.commentUrl],
    ["head_sha", input.headSha],
    ["delivery_id", input.deliveryId],
  ]);
}

export function decodePayload(body: string, contentType: string | undefined): JsonObject {
  const json =
    contentType?.includes("application/x-www-form-urlencoded") === true
      ? (new URLSearchParams(body).get("payload") ?? "")
      : body;
  return parseJsonObject(JSON.parse(json) as unknown);
}

export function inferGitHubWebhookEventName(raw: JsonObject): string | null {
  if (asRecord(raw.hook) && typeof raw.zen === "string") return "ping";
  if (asRecord(raw.comment) && asRecord(raw.issue)) return "issue_comment";
  if (asRecord(raw.comment) && asRecord(raw.pull_request)) return "pull_request_review_comment";
  if (asRecord(raw.check_suite)) return "check_suite";
  if (asRecord(raw.check_run)) return "check_run";
  if (asRecord(raw.workflow_run)) return "workflow_run";
  if (asRecord(raw.issue)) return "issues";
  if (asRecord(raw.pull_request) && !asRecord(raw.review)) return "pull_request";
  return null;
}

export function inferGitHubDeliveryId(eventName: string, raw: JsonObject): string {
  const id =
    asNumber(asRecord(raw.comment)?.id) ??
    asNumber(asRecord(raw.issue)?.id) ??
    asNumber(asRecord(raw.issue)?.number) ??
    asNumber(asRecord(raw.pull_request)?.id) ??
    asNumber(asRecord(raw.pull_request)?.number) ??
    asNumber(asRecord(raw.check_suite)?.id) ??
    asNumber(asRecord(raw.check_run)?.id) ??
    asNumber(asRecord(raw.workflow_run)?.id) ??
    asNumber(asRecord(raw.hook)?.id) ??
    "unknown";
  return `inferred:${eventName}:${id}:${asString(raw.action) || "unknown"}`;
}

export function parseGitHubWebhookEvent(input: {
  readonly body: string;
  readonly contentType?: string;
  readonly headers: Headers;
}): GitHubInboundEvent | null {
  const raw = decodePayload(input.body, input.contentType);
  const hdr = (name: string) => {
    const v = input.headers.get(name)?.trim();
    return v && v.length > 0 ? v : undefined;
  };
  const eventName = hdr("x-github-event") ?? inferGitHubWebhookEventName(raw);
  if (!eventName) return null;
  const repository = normalizeRepository(raw.repository);
  const sender = normalizeUser(raw.sender);
  if (!repository || !sender) return null;

  const base: GitHubInboundEventBase = {
    delivery: {
      event: eventName,
      hookId:
        hdr("x-github-hook-id") ?? asIdString(raw.hook_id) ?? asIdString(asRecord(raw.hook)?.id),
      id: hdr("x-github-delivery") ?? inferGitHubDeliveryId(eventName, raw),
    },
    installationId: asNumber(asRecord(raw.installation)?.id),
    raw,
    repository,
    sender,
  };
  const action = asString(raw.action) ?? "";

  if (eventName === "ping") return { ...base, kind: "ping" };
  if (eventName === "issue_comment") {
    const issue = asRecord(raw.issue);
    const rawComment = asRecord(raw.comment) ? parseJsonObject(raw.comment) : null;
    const issueNumber = asNumber(issue?.number);
    if (!rawComment || !issue || issueNumber === undefined) return null;
    const prNum = asRecord(issue.pull_request) ? issueNumber : null;
    return {
      ...base,
      ...EMPTY_PR_REFS,
      action,
      comment: { ...baseComment(rawComment), issueNumber, pullRequestNumber: prNum },
      conversation: {
        issueNumber,
        kind: prNum === null ? "issue" : "pull_request",
        pullRequestNumber: prNum,
      },
      kind: "issue_comment",
    };
  }
  if (eventName === "pull_request_review_comment") {
    const pr = asRecord(raw.pull_request);
    const rawComment = asRecord(raw.comment) ? parseJsonObject(raw.comment) : null;
    const prNum = asNumber(pr?.number);
    if (!rawComment || prNum === undefined) return null;
    const c = baseComment(rawComment);
    const inReplyToId = asNumber(rawComment.in_reply_to_id) ?? null;
    return {
      ...base,
      ...readPrRefs(pr),
      action,
      comment: {
        ...c,
        inReplyToId,
        pullRequestNumber: prNum,
        reviewThreadRootCommentId: inReplyToId ?? c.id,
      },
      conversation: { issueNumber: null, kind: "review_thread", pullRequestNumber: prNum },
      kind: "pull_request_review_comment",
    };
  }
  if (eventName === "issues") {
    const issue = asRecord(raw.issue);
    const issueNumber = asNumber(issue?.number);
    if (!issue || issueNumber === undefined) return null;
    return {
      ...base,
      action,
      conversation: { issueNumber, kind: "issue", pullRequestNumber: null },
      issue: { action, issueNumber, raw: parseJsonObject(issue) },
      kind: "issues",
    };
  }
  if (eventName === "pull_request") {
    const pr = asRecord(raw.pull_request);
    const prNum = asNumber(pr?.number);
    if (!pr || prNum === undefined) return null;
    const refs = readPrRefs(pr);
    return {
      ...base,
      ...refs,
      action,
      conversation: { issueNumber: null, kind: "pull_request", pullRequestNumber: prNum },
      kind: "pull_request",
      pullRequest: {
        action,
        headSha: refs.headSha,
        pullRequestNumber: prNum,
        raw: parseJsonObject(pr),
      },
    };
  }
  if (eventName === "check_suite" || eventName === "check_run" || eventName === "workflow_run") {
    const obj = asRecord(raw[eventName]) ? parseJsonObject(raw[eventName]) : null;
    const id = asNumber(obj?.id);
    if (!obj || id === undefined) return null;
    const pullRequests = Array.isArray(obj.pull_requests)
      ? obj.pull_requests.flatMap((p) => {
          const n = asNumber(asRecord(p)?.number);
          return n !== undefined ? [n] : [];
        })
      : [];
    const ci: GitHubCiEvent = {
      action,
      app:
        eventName === "workflow_run"
          ? { slug: "github-actions" }
          : { slug: asString(asRecord(obj.app)?.slug) ?? null },
      conclusion: asString(obj.conclusion) ?? null,
      headSha: asString(obj.head_sha) ?? null,
      pullRequests,
      raw: obj,
      status: asString(obj.status) ?? null,
    };
    const conversation: GitHubConversationRef = {
      issueNumber: null,
      kind: "pull_request",
      pullRequestNumber: pullRequests[0] ?? null,
    };
    if (eventName === "check_suite") {
      return {
        ...base,
        checkSuite: { ...ci, checkSuiteId: id },
        conversation,
        kind: "check_suite",
      };
    }
    if (eventName === "check_run") {
      return { ...base, checkRun: { ...ci, checkRunId: id }, conversation, kind: "check_run" };
    }
    return {
      ...base,
      conversation,
      kind: "workflow_run",
      workflowRun: { ...ci, workflowRunId: id },
    };
  }
  return null;
}

function baseComment(raw: JsonObject): GitHubComment {
  return {
    author: normalizeUser(raw.user),
    body: asString(raw.body) ?? "",
    htmlUrl: asString(raw.html_url),
    id: asNumber(raw.id) ?? 0,
    raw,
    url: asString(raw.url),
  };
}

function readPrRefs(pr: Record<string, unknown> | undefined): GitHubPrRefs {
  const base = asRecord(pr?.base);
  const head = asRecord(pr?.head);
  return {
    baseRef: asString(base?.ref) ?? null,
    baseSha: asString(base?.sha) ?? null,
    defaultBranch: asString(asRecord(base?.repo)?.default_branch) ?? null,
    headRef: asString(head?.ref) ?? null,
    headSha: asString(head?.sha) ?? null,
  };
}

function normalizeRepository(value: unknown): GitHubRepositoryRef | null {
  const r = asRecord(value);
  if (!r) return null;
  const fullName = asString(r.full_name) ?? "";
  const [fallbackOwner = "", fallbackName = ""] = fullName.split("/");
  const owner = asString(asRecord(r.owner)?.login) ?? fallbackOwner;
  const name = asString(r.name) ?? fallbackName;
  if (!owner || !name) return null;
  return {
    fullName: fullName || `${owner}/${name}`,
    id: asNumber(r.id) ?? 0,
    name,
    owner,
    private: r.private === true,
  };
}

function normalizeUser(value: unknown): GitHubUser | undefined {
  const u = asRecord(value);
  const login = asString(u?.login);
  if (!u || !login) return undefined;
  return {
    htmlUrl: asString(u.html_url),
    id: asNumber(u.id) ?? 0,
    login,
    type: asString(u.type) ?? "User",
    url: asString(u.url),
  };
}
