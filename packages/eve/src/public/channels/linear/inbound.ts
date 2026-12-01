import type { MessageContent } from "#shared/message-content.js";
import { asRecord, asString, asNonEmptyString } from "#public/channels/shared/json.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** Linear Agent Session webhook actions supported by the channel. */
export type LinearAgentSessionAction = "created" | "prompted" | (string & {});

/** Verified Linear webhook delivery headers. */
export interface LinearDelivery {
  event: string | undefined;
  id: string | undefined;
}

/** Linear actor projected from webhook payload user/creator fields. */
export interface LinearUser {
  id: string;
  displayName?: string;
  name?: string;
  email?: string;
  url?: string;
}

/** Linear issue context attached to an Agent Session. */
export interface LinearIssueRef {
  id: string;
  identifier?: string;
  title?: string;
  url?: string;
}

/** Linear Agent Session snapshot carried by Agent Session webhooks. */
export interface LinearAgentSessionRef {
  appUserId?: string;
  commentId?: string | null;
  creator?: LinearUser;
  creatorId?: string | null;
  id: string;
  issue?: LinearIssueRef | null;
  issueId?: string | null;
  organizationId?: string;
  sourceCommentId?: string | null;
  status?: string;
  summary?: string | null;
  url?: string | null;
}

/** Linear Agent Activity snapshot carried by `prompted` webhooks. */
export interface LinearAgentActivityRef {
  body?: string;
  content: JsonObject;
  id: string;
  signal?: string | null;
  signalMetadata?: JsonObject | null;
  sourceCommentId?: string | null;
  user?: LinearUser;
  userId?: string | null;
}

/** Parsed Linear Agent Session event consumed by `linearChannel`. */
export interface LinearAgentSessionEvent {
  readonly action: LinearAgentSessionAction;
  readonly agentActivity?: LinearAgentActivityRef;
  readonly agentSession: LinearAgentSessionRef;
  readonly appUserId?: string;
  readonly createdAt?: string;
  readonly delivery: LinearDelivery;
  readonly guidance?: string;
  readonly kind: "agent_session";
  readonly oauthClientId?: string;
  readonly organizationId?: string;
  readonly previousComments: readonly string[];
  readonly promptContext?: string;
  readonly raw: JsonObject;
}

/** Parsed generic Linear data webhook event. */
export interface LinearDataWebhookEvent {
  readonly action?: string;
  readonly delivery: LinearDelivery;
  readonly kind: "data";
  readonly organizationId?: string;
  readonly raw: JsonObject;
  readonly type: string;
}

/** Parsed Linear webhook event shape consumed by the channel. */
export type LinearInboundEvent = LinearAgentSessionEvent | LinearDataWebhookEvent;

/** Builds the continuation token for one Linear Agent Session. */
export function linearContinuationToken({
  agentSessionId,
}: {
  readonly agentSessionId: string;
}): string {
  return `agent-session:${agentSessionId}`;
}

export function parseLinearWebhookEvent(input: {
  readonly body: string;
  readonly headers: Headers;
}): LinearInboundEvent | null {
  const raw = parseJsonObject(JSON.parse(input.body) as unknown);
  const delivery: LinearDelivery = {
    event: input.headers.get("linear-event") ?? undefined,
    id: input.headers.get("linear-delivery") ?? undefined,
  };
  const type = asNonEmptyString(raw.type);
  if (!type) return null;

  if (type === "AgentSessionEvent") {
    const agentSession = readAgentSession(raw.agentSession);
    if (!agentSession) return null;
    return {
      action: asNonEmptyString(raw.action) ?? "created",
      agentActivity: readAgentActivity(raw.agentActivity),
      agentSession,
      appUserId: asNonEmptyString(raw.appUserId),
      createdAt: asNonEmptyString(raw.createdAt),
      delivery,
      guidance: asNonEmptyString(raw.guidance),
      kind: "agent_session",
      oauthClientId: asNonEmptyString(raw.oauthClientId),
      organizationId: asNonEmptyString(raw.organizationId),
      previousComments: Array.isArray(raw.previousComments)
        ? raw.previousComments.flatMap((e) =>
            typeof e === "string" ? [e] : isObject(e) && typeof e.body === "string" ? [e.body] : [],
          )
        : [],
      promptContext: asNonEmptyString(raw.promptContext),
      raw,
    };
  }

  return {
    action: asNonEmptyString(raw.action),
    delivery,
    kind: "data",
    organizationId: asNonEmptyString(raw.organizationId),
    raw,
    type,
  };
}

export function messageFromLinearAgentSessionEvent(event: LinearAgentSessionEvent): MessageContent {
  if (event.action === "prompted" && event.agentActivity?.body?.trim()) {
    return event.agentActivity.body;
  }
  const candidate = event.promptContext?.trim() || event.agentSession.summary?.trim();
  if (candidate) return candidate;
  const issue = event.agentSession.issue;
  if (issue?.title) return `${issue.identifier ? `${issue.identifier}: ` : ""}${issue.title}`;
  return "Linear agent session started.";
}

export function formatLinearContextBlock(event: LinearAgentSessionEvent): string {
  const session = event.agentSession;
  const issue = session.issue;
  const appUserId = event.appUserId ?? session.appUserId;
  return [
    "<linear_context>",
    `action: ${event.action}`,
    ...(appUserId ? [`app_user_id: ${appUserId}`] : []),
    `agent_session_id: ${session.id}`,
    `agent_session_url: ${session.url ?? ""}`,
    `organization_id: ${event.organizationId ?? session.organizationId ?? ""}`,
    `issue_id: ${session.issueId ?? issue?.id ?? ""}`,
    `issue_identifier: ${issue?.identifier ?? ""}`,
    `issue_title: ${issue?.title ?? ""}`,
    `issue_url: ${issue?.url ?? ""}`,
    `comment_id: ${session.commentId ?? ""}`,
    `source_comment_id: ${session.sourceCommentId ?? ""}`,
    "response_medium: linear_agent_activity",
    "</linear_context>",
  ].join("\n");
}

function nullableString(v: unknown): string | null | undefined {
  return v === null || typeof v === "string" ? v : undefined;
}

function readAgentSession(value: unknown): LinearAgentSessionRef | null {
  const rec = asRecord(value);
  const id = asString(rec?.id);
  if (!rec || id === undefined) return null;
  const issueRec = asRecord(rec.issue);
  const issueId = asString(issueRec?.id);
  const issue =
    rec.issue === null
      ? null
      : issueRec && issueId !== undefined
        ? {
            id: issueId,
            ...(asString(issueRec.identifier) !== undefined && {
              identifier: asString(issueRec.identifier),
            }),
            ...(asString(issueRec.title) !== undefined && { title: asString(issueRec.title) }),
            ...(asString(issueRec.url) !== undefined && { url: asString(issueRec.url) }),
          }
        : undefined;
  return {
    id,
    ...(asString(rec.appUserId) !== undefined && { appUserId: asString(rec.appUserId) }),
    ...(nullableString(rec.commentId) !== undefined && {
      commentId: nullableString(rec.commentId),
    }),
    creator: readUser(rec.creator),
    ...(nullableString(rec.creatorId) !== undefined && {
      creatorId: nullableString(rec.creatorId),
    }),
    ...(issue !== undefined && { issue }),
    ...(nullableString(rec.issueId) !== undefined && { issueId: nullableString(rec.issueId) }),
    ...(asString(rec.organizationId) !== undefined && {
      organizationId: asString(rec.organizationId),
    }),
    ...(nullableString(rec.sourceCommentId) !== undefined && {
      sourceCommentId: nullableString(rec.sourceCommentId),
    }),
    ...(asString(rec.status) !== undefined && { status: asString(rec.status) }),
    ...(nullableString(rec.summary) !== undefined && { summary: nullableString(rec.summary) }),
    ...(nullableString(rec.url) !== undefined && { url: nullableString(rec.url) }),
  };
}

function readAgentActivity(value: unknown): LinearAgentActivityRef | undefined {
  const rec = asRecord(value);
  const id = asString(rec?.id);
  if (!rec || id === undefined) return undefined;
  const content = isObject(rec.content) ? parseJsonObject(rec.content) : {};
  return {
    body: asNonEmptyString(asRecord(rec.content)?.body),
    content,
    id,
    ...(nullableString(rec.signal) !== undefined && { signal: nullableString(rec.signal) }),
    ...(rec.signalMetadata === null
      ? { signalMetadata: null }
      : isObject(rec.signalMetadata)
        ? { signalMetadata: parseJsonObject(rec.signalMetadata) }
        : {}),
    ...(nullableString(rec.sourceCommentId) !== undefined && {
      sourceCommentId: nullableString(rec.sourceCommentId),
    }),
    user: readUser(rec.user),
    ...(nullableString(rec.userId) !== undefined && { userId: nullableString(rec.userId) }),
  };
}

function readUser(value: unknown): LinearUser | undefined {
  const rec = asRecord(value);
  const id = asString(rec?.id);
  if (!rec || id === undefined) return undefined;
  return {
    id,
    ...(asString(rec.displayName) !== undefined && { displayName: asString(rec.displayName) }),
    ...(asString(rec.name) !== undefined && { name: asString(rec.name) }),
    ...(asString(rec.email) !== undefined && { email: asString(rec.email) }),
    ...(asString(rec.url) !== undefined && { url: asString(rec.url) }),
  };
}
