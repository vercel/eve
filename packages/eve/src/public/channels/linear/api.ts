import { parseJsonBody } from "#public/channels/shared/http.js";
import { asRecord, asString } from "#public/channels/shared/json.js";
import type { LinearWebhookSecret, LinearWebhookVerifier } from "#public/channels/linear/verify.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

export type { LinearWebhookSecret };

/** Linear access token or lazy resolver for GraphQL calls. */
export type LinearAccessToken = string | (() => string | Promise<string>);

/**
 * Credentials the Linear channel uses to verify inbound webhooks and call Linear's GraphQL API.
 */
export interface LinearChannelCredentials {
  /**
   * OAuth app-token or API key used for Linear GraphQL calls. For the Agent
   * surface this should usually be an OAuth token installed with `actor=app`.
   */
  readonly accessToken?: LinearAccessToken;
  /** Signing secret from the Linear webhook configuration. */
  readonly webhookSecret?: LinearWebhookSecret;
  /** Optional custom verifier for trusted webhook forwarders. */
  readonly webhookVerifier?: LinearWebhookVerifier;
}

/** `fetch`-compatible function used for Linear GraphQL requests. */
export type LinearFetch = typeof fetch;

const AGENT_SESSION_FIELDS = `
  fragment AgentSessionFields on AgentSession {
    id appUser { id } comment { id } creator { id }
    issue { id identifier title url } sourceComment { id } status url
  }
`;

/** Transport options for Linear GraphQL calls. */
export interface LinearApiOptions {
  /** Defaults to `https://api.linear.app/graphql`. */
  readonly apiBaseUrl?: string;
  /** Test/fetch override. */
  readonly fetch?: LinearFetch;
}

/** Signal attached to a Linear Agent Activity, such as asking the user to sign in or select an option. */
export type LinearAgentActivitySignal = "auth" | "continue" | "select" | "stop";

/** Content of a Linear Agent Activity: a thought, response, elicitation, or error body, or an action the agent took with its parameter and optional result. */
export type LinearAgentActivityContent =
  | { readonly body: string; readonly type: "elicitation" | "error" | "response" | "thought" }
  | {
      readonly action: string;
      readonly parameter: string;
      readonly result?: string;
      readonly type: "action";
    };

/** Input for emitting an Agent Activity into a Linear Agent Session. */
export interface LinearAgentActivityCreateInput {
  agentSessionId: string;
  content: LinearAgentActivityContent;
  ephemeral?: boolean;
  signal?: LinearAgentActivitySignal;
  signalMetadata?: JsonObject;
}

/** Labeled link shown on a Linear Agent Session. */
export interface LinearExternalUrl {
  label: string;
  url: string;
}

/** Agent Session fields to update, such as external links and the plan. */
export interface LinearAgentSessionUpdateInput {
  addedExternalUrls?: readonly LinearExternalUrl[];
  externalLink?: string;
  externalUrls?: readonly LinearExternalUrl[];
  plan?: JsonObject;
  removedExternalUrls?: readonly string[];
}

/** Linear Agent Session as returned by the Linear API, with its issue and comment references. */
export interface LinearAgentSessionRecord {
  appUserId?: string;
  commentId?: string | null;
  creatorId?: string | null;
  id: string;
  issue?: { id: string; identifier?: string; title?: string; url?: string } | null;
  issueId?: string | null;
  sourceCommentId?: string | null;
  status?: string;
  url?: string | null;
}

/** Agent Activity as returned by the Linear API. */
export interface LinearAgentActivityRecord {
  content: { body?: string; type?: string; __typename?: string };
  id: string;
  signal?: string | null;
  signalMetadata?: JsonObject | null;
  updatedAt?: string;
}

/** Error thrown when a Linear GraphQL call fails with a non-OK HTTP status, GraphQL errors, or a response without `data`. `body` holds the parsed response for inspection. */
export class LinearApiError extends Error {
  readonly body: unknown;
  readonly queryName: string;
  readonly status: number;

  constructor(input: {
    readonly body: unknown;
    readonly queryName: string;
    readonly status: number;
  }) {
    super(`Linear GraphQL ${input.queryName} failed with HTTP ${input.status}.`);
    this.name = "LinearApiError";
    this.body = input.body;
    this.queryName = input.queryName;
    this.status = input.status;
  }
}

export async function resolveLinearAccessToken(
  token: LinearAccessToken | undefined,
): Promise<string> {
  const resolved =
    typeof token === "function"
      ? await token()
      : (token ??
        process.env.LINEAR_AGENT_ACCESS_TOKEN ??
        process.env.LINEAR_ACCESS_TOKEN ??
        process.env.LINEAR_API_KEY ??
        process.env.LINEAR_API_TOKEN);
  if (!resolved) {
    throw new Error(
      "linearChannel: missing Linear access token. Pass credentials.accessToken or set " +
        "LINEAR_AGENT_ACCESS_TOKEN, LINEAR_ACCESS_TOKEN, LINEAR_API_KEY, or LINEAR_API_TOKEN.",
    );
  }
  return resolved;
}

/** Sends an authenticated GraphQL request to Linear and returns its `data`. Throws {@link LinearApiError} when the request fails. */
export async function callLinearGraphQL<T>(input: {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly query: string;
  readonly queryName: string;
  readonly variables?: JsonObject;
}): Promise<T> {
  const token = await resolveLinearAccessToken(input.credentials?.accessToken);
  const response = await (input.api?.fetch ?? fetch)(
    input.api?.apiBaseUrl ?? "https://api.linear.app/graphql",
    {
      body: JSON.stringify({ query: input.query, variables: input.variables ?? {} }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    },
  );
  const body = (await parseJsonBody(response)) ?? null;
  const hasErrors = isObject(body) && Array.isArray(body.errors) && body.errors.length > 0;
  if (!response.ok || hasErrors || !isObject(body) || !isObject(body.data)) {
    throw new LinearApiError({ body, queryName: input.queryName, status: response.status });
  }
  return body.data as T;
}

/** Emits one semantic Agent Activity into a Linear Agent Session. */
export async function createLinearAgentActivity(input: {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly activity: LinearAgentActivityCreateInput;
}): Promise<{ readonly id: string; readonly success: boolean }> {
  const data = await callLinearGraphQL<{
    readonly agentActivityCreate?: {
      readonly agentActivity?: { readonly id?: unknown };
      readonly success?: unknown;
    };
  }>({
    api: input.api,
    credentials: input.credentials,
    query: `mutation AgentActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success agentActivity { id } } }`,
    queryName: "AgentActivityCreate",
    variables: { input: parseJsonObject(input.activity) },
  });
  const payload = data.agentActivityCreate;
  return {
    id: asString(payload?.agentActivity?.id) ?? "",
    success: payload?.success === true,
  };
}

/** Updates mutable Agent Session fields such as external URLs and plan. */
export async function updateLinearAgentSession(input: {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly id: string;
  readonly update: LinearAgentSessionUpdateInput;
}): Promise<{ readonly success: boolean }> {
  const data = await callLinearGraphQL<{
    readonly agentSessionUpdate?: { readonly success?: unknown };
  }>({
    api: input.api,
    credentials: input.credentials,
    query: `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }`,
    queryName: "AgentSessionUpdate",
    variables: { id: input.id, input: parseJsonObject(input.update) },
  });
  return { success: data.agentSessionUpdate?.success === true };
}

export async function createLinearAgentSessionOnTarget(input: {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly externalLink?: string;
  readonly externalUrls?: readonly LinearExternalUrl[];
  readonly field: "issueId" | "commentId";
  readonly id: string;
}): Promise<LinearAgentSessionRecord> {
  const op =
    input.field === "issueId" ? "AgentSessionCreateOnIssue" : "AgentSessionCreateOnComment";
  const mutation =
    input.field === "issueId" ? "agentSessionCreateOnIssue" : "agentSessionCreateOnComment";
  const data = await callLinearGraphQL<
    Record<string, { readonly agentSession?: unknown } | undefined>
  >({
    api: input.api,
    credentials: input.credentials,
    query: `mutation ${op}($input: ${op}!) { ${mutation}(input: $input) { success agentSession { ...AgentSessionFields } } } ${AGENT_SESSION_FIELDS}`,
    queryName: op,
    variables: {
      input: parseJsonObject({
        externalLink: input.externalLink,
        externalUrls: input.externalUrls,
        [input.field]: input.id,
      }),
    },
  });
  return normalizeAgentSessionRecord(data[mutation]?.agentSession);
}

/** Reads recent Agent Activities for reconstructing Linear-native HITL replies. */
export async function listLinearAgentSessionActivities(input: {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
  readonly agentSessionId: string;
  readonly last?: number;
}): Promise<readonly LinearAgentActivityRecord[]> {
  const data = await callLinearGraphQL<{
    readonly agentSession?: { readonly activities?: { readonly nodes?: unknown } };
  }>({
    api: input.api,
    credentials: input.credentials,
    query: `query AgentSessionActivities($id: String!, $last: Int!) {
      agentSession(id: $id) {
        activities(last: $last) {
          nodes { id signal signalMetadata updatedAt content {
            __typename
            ... on AgentActivityElicitationContent { body type }
            ... on AgentActivityPromptContent { body type }
            ... on AgentActivityResponseContent { body type }
            ... on AgentActivityThoughtContent { body type }
            ... on AgentActivityErrorContent { body type }
          } }
        }
      }
    }`,
    queryName: "AgentSessionActivities",
    variables: { id: input.agentSessionId, last: input.last ?? 20 },
  });
  const nodes = data.agentSession?.activities?.nodes;
  return Array.isArray(nodes)
    ? nodes.flatMap((node) => {
        const rec = normalizeAgentActivityRecord(node);
        return rec ? [rec] : [];
      })
    : [];
}

function relationId(value: unknown): string | null | undefined {
  if (value === null) return null;
  return asString(asRecord(value)?.id);
}

function normalizeAgentSessionRecord(value: unknown): LinearAgentSessionRecord {
  const rec = asRecord(value);
  const id = asString(rec?.id);
  if (!rec || id === undefined) {
    throw new Error("linearChannel: Linear Agent Session response was malformed.");
  }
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
  const record: LinearAgentSessionRecord = { id };
  const appUserId = relationId(rec.appUser);
  if (typeof appUserId === "string") record.appUserId = appUserId;
  const commentId = relationId(rec.comment);
  if (commentId !== undefined) record.commentId = commentId;
  const creatorId = relationId(rec.creator);
  if (creatorId !== undefined) record.creatorId = creatorId;
  if (issue !== undefined) record.issue = issue;
  const relIssueId = relationId(rec.issue);
  if (relIssueId !== undefined) record.issueId = relIssueId;
  const sourceCommentId = relationId(rec.sourceComment);
  if (sourceCommentId !== undefined) record.sourceCommentId = sourceCommentId;
  const status = asString(rec.status);
  if (status !== undefined) record.status = status;
  if (rec.url === null || typeof rec.url === "string") record.url = rec.url;
  return record;
}

function normalizeAgentActivityRecord(value: unknown): LinearAgentActivityRecord | null {
  const rec = asRecord(value);
  const id = asString(rec?.id);
  const rawContent = asRecord(rec?.content);
  if (!rec || id === undefined || !rawContent) return null;
  const content: LinearAgentActivityRecord["content"] = {
    ...(asString(rawContent.body) !== undefined && { body: asString(rawContent.body) }),
    ...(asString(rawContent.type) !== undefined && { type: asString(rawContent.type) }),
    ...(asString(rawContent.__typename) !== undefined && {
      __typename: asString(rawContent.__typename),
    }),
  };
  const record: LinearAgentActivityRecord = { content, id };
  if (rec.signal === null || typeof rec.signal === "string") record.signal = rec.signal;
  if (rec.signalMetadata === null) record.signalMetadata = null;
  else if (isObject(rec.signalMetadata))
    record.signalMetadata = parseJsonObject(rec.signalMetadata);
  const updatedAt = asString(rec.updatedAt);
  if (updatedAt !== undefined) record.updatedAt = updatedAt;
  return record;
}
