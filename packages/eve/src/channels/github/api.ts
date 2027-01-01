import {
  createGitHubAppJwt,
  hasGitHubInstallationAuth,
  normalizeGitHubApiBaseUrl,
  resolveGitHubInstallationToken,
  type GitHubAuthApiOptions,
  type GitHubChannelCredentials,
  type GitHubTokenRepository,
} from "#channels/github/auth.js";
import { isObject } from "#shared/guards.js";
import { parseResponseBody } from "#channel/http.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** JSON object accepted by GitHub helper calls. */
export type GitHubJsonObject = JsonObject;

/** HTTP methods supported by the low-level GitHub request helper. */
export type GitHubApiMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/**
 * Transport options for GitHub API calls: `apiBaseUrl` (defaults to
 * `https://api.github.com`) and a custom `fetch` (defaults to the global
 * `fetch`).
 */
export interface GitHubApiOptions extends GitHubAuthApiOptions {}

/**
 * Input for {@link callGitHubApi}: a GitHub REST `method` and `path` (starting
 * with `/`, such as `/repos/vercel/eve`), an optional JSON
 * `body`, the App `credentials` the channel takes (`GITHUB_APP_ID` and
 * `GITHUB_APP_PRIVATE_KEY` when omitted), the `installationId` to mint a token
 * for (not needed with `credentials.installationToken`), and the same `api`
 * transport options as the channel.
 */
export interface GitHubApiRequest {
  readonly api?: GitHubApiOptions;
  readonly body?: GitHubJsonObject;
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId?: number;
  readonly method: GitHubApiMethod;
  readonly path: string;
}

interface GitHubRequestOptions {
  readonly auth?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly repository?: GitHubTokenRepository;
}

/**
 * Successful (2xx) GitHub API response; non-2xx throws {@link GitHubApiError},
 * so `ok` is always true here. `T` is the parsed JSON body type.
 */
export interface GitHubApiResponse<T = unknown> {
  readonly body: T;
  readonly ok: boolean;
  readonly status: number;
}

/** Error thrown for non-2xx GitHub REST and GraphQL responses. */
export class GitHubApiError extends Error {
  readonly body: unknown;
  readonly method: string;
  readonly path: string;
  readonly status: number;

  constructor(input: {
    readonly body: unknown;
    readonly method: string;
    readonly path: string;
    readonly status: number;
  }) {
    super(`GitHub ${input.method} ${input.path} failed with HTTP ${input.status}.`);
    this.name = "GitHubApiError";
    this.body = input.body;
    this.method = input.method;
    this.path = input.path;
    this.status = input.status;
  }
}

export class GitHubRateLimitError extends GitHubApiError {
  readonly retryAfter: Date | null;

  constructor(input: ConstructorParameters<typeof GitHubApiError>[0], retryAfter: Date | null) {
    super(input);
    this.retryAfter = retryAfter;
  }
}

function rateLimitRetryAfter(
  { status, headers }: Response,
  body: unknown,
): Date | null | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const after = Number(headers.get("retry-after"));
  const message = isObject(body) && typeof body.message === "string" ? body.message : "";
  if (status === 403 && !exhausted && !(after > 0) && !/rate limit/i.test(message))
    return undefined;
  const now = Date.now();
  const reset = exhausted ? Number(headers.get("x-ratelimit-reset")) * 1000 : 0;
  const delay = Math.max(
    Number.isFinite(reset) ? reset - now : 0,
    Number.isFinite(after) ? after * 1000 : 0,
  );
  return delay > 0 ? new Date(now + Math.min(delay, 86_400_000)) : null;
}

interface GitHubCommentBody {
  readonly body: string;
}

/**
 * Posted-comment result from thread helpers. `id` is the GitHub comment id (0 if
 * absent), `htmlUrl`/`url` are undefined when GitHub omits them, and `raw` holds
 * the untyped original response for escape-hatch access.
 */
export interface GitHubPostedComment {
  readonly htmlUrl: string | undefined;
  readonly id: number;
  readonly raw: unknown;
  readonly url: string | undefined;
}

/** GitHub reaction contents supported by the Reactions REST API. */
export type GitHubReactionContent =
  | "+1"
  | "-1"
  | "confused"
  | "eyes"
  | "heart"
  | "hooray"
  | "laugh"
  | "rocket";

interface GitHubResourceInput {
  readonly api?: GitHubApiOptions;
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId?: number;
  readonly owner: string;
  readonly repo: string;
}

/**
 * Calls the GitHub REST API with the channel's installation-token auth, for
 * code that runs outside a GitHub channel handler, such as a tool or schedule.
 * Inside a handler, use `ctx.github.request(...)` instead. Uses
 * `credentials.installationToken` when set, otherwise mints and caches an
 * installation token for `installationId` from the App credentials. Sends the
 * `body` as JSON and returns the response body parsed as JSON and typed as `T`
 * without validation: `null` when empty, the raw text when not JSON. Throws
 * {@link GitHubApiError} for non-2xx responses.
 */
export function callGitHubApi<T = unknown>(input: GitHubApiRequest): Promise<GitHubApiResponse<T>> {
  const { api, body, credentials, installationId, method, path } = input;
  return requestGitHubApi<T>({ api, body, credentials, installationId, method, path });
}

async function requestGitHubApi<T = unknown>(
  input: GitHubApiRequest & { readonly options?: GitHubRequestOptions },
): Promise<GitHubApiResponse<T>> {
  if (!input.path.startsWith("/")) {
    throw new Error('GitHub REST path must start with "/".');
  }
  const apiFetch = input.api?.fetch ?? fetch;
  const authEnabled = input.options?.auth !== false;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    ...input.options?.headers,
  };
  if (input.body !== undefined) {
    headers["content-type"] = "application/json; charset=utf-8";
  }
  if (authEnabled) {
    const token = await resolveGitHubInstallationToken({
      api: input.api,
      credentials: input.credentials,
      installationId: input.installationId,
      repository: input.options?.repository ?? repositoryFromGitHubPath(input.path),
    });
    headers.authorization = `Bearer ${token}`;
  }

  const response = await apiFetch(
    `${normalizeGitHubApiBaseUrl(input.api?.apiBaseUrl)}${input.path}`,
    {
      body: input.body === undefined ? undefined : JSON.stringify(parseJsonObject(input.body)),
      headers,
      method: input.method,
    },
  );
  const body = (await parseResponseBody(response)) as T;
  if (!response.ok) {
    const details = { body, method: input.method, path: input.path, status: response.status };
    const retryAfter = rateLimitRetryAfter(response, body);
    if (retryAfter !== undefined) throw new GitHubRateLimitError(details, retryAfter);
    throw new GitHubApiError(details);
  }
  return { body, ok: response.ok, status: response.status };
}

export async function createGitHubIssueComment(
  input: GitHubResourceInput & {
    readonly body: string | GitHubCommentBody;
    readonly issueNumber: number;
  },
): Promise<GitHubPostedComment> {
  const response = await callGitHubApi({
    api: input.api,
    body: normalizeCommentBody(input.body),
    credentials: input.credentials,
    installationId: input.installationId,
    method: "POST",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/issues/${
      input.issueNumber
    }/comments`,
  });
  return toPostedComment(response.body);
}

export async function createGitHubReviewCommentReply(
  input: GitHubResourceInput & {
    readonly body: string | GitHubCommentBody;
    readonly commentId: number;
    readonly pullRequestNumber: number;
  },
): Promise<GitHubPostedComment> {
  const response = await callGitHubApi({
    api: input.api,
    body: normalizeCommentBody(input.body),
    credentials: input.credentials,
    installationId: input.installationId,
    method: "POST",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/pulls/${
      input.pullRequestNumber
    }/comments/${input.commentId}/replies`,
  });
  return toPostedComment(response.body);
}

export interface GitHubPullRequestDetails {
  readonly additions: number | undefined;
  readonly author: GitHubPullRequestUser | undefined;
  readonly base: GitHubPullRequestRefDetails;
  readonly body: string | undefined;
  readonly changedFiles: number | undefined;
  readonly defaultBranch: string | undefined;
  readonly deletions: number | undefined;
  readonly draft: boolean;
  readonly head: GitHubPullRequestRefDetails;
  readonly htmlUrl: string | undefined;
  readonly mergeable: boolean | null | undefined;
  readonly number: number;
  readonly raw: unknown;
  readonly state: string | undefined;
  readonly title: string;
}

export interface GitHubPullRequestUser {
  readonly id: number;
  readonly login: string;
  readonly type: string;
}

export interface GitHubPullRequestRefDetails {
  readonly ref: string | undefined;
  readonly repoFullName: string | undefined;
  readonly sha: string | undefined;
}

export async function getGitHubPullRequest(
  input: GitHubResourceInput & {
    readonly pullRequestNumber: number;
  },
): Promise<GitHubPullRequestDetails> {
  const response = await callGitHubApi({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
    method: "GET",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/pulls/${
      input.pullRequestNumber
    }`,
  });
  return toPullRequestDetails(response.body);
}

export interface GitHubPullRequestFile {
  readonly additions: number | undefined;
  readonly changes: number | undefined;
  readonly deletions: number | undefined;
  readonly filename: string;
  readonly patch: string | undefined;
  readonly status: string | undefined;
}

export async function listGitHubPullRequestFiles(
  input: GitHubResourceInput & {
    readonly perPage?: number;
    readonly pullRequestNumber: number;
  },
): Promise<readonly GitHubPullRequestFile[]> {
  const perPage = input.perPage === undefined ? "" : `?per_page=${Math.min(input.perPage, 100)}`;
  const response = await callGitHubApi<unknown[]>({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
    method: "GET",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/pulls/${
      input.pullRequestNumber
    }/files${perPage}`,
  });
  return response.body.map(toPullRequestFile);
}

export async function listGitHubCompareFiles(
  input: GitHubResourceInput & {
    readonly baseSha: string;
    readonly headSha: string;
  },
): Promise<readonly GitHubPullRequestFile[]> {
  const response = await callGitHubApi<{ readonly files?: unknown[] }>({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
    method: "GET",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/compare/${input.baseSha}...${input.headSha}`,
  });
  return (response.body.files ?? []).map(toPullRequestFile);
}

export function createGitHubReaction(
  input: GitHubResourceInput & {
    readonly commentId: number;
    readonly content: GitHubReactionContent;
    readonly subject: "issue_comment" | "pull_request_review_comment";
  },
): Promise<GitHubApiResponse> {
  const segment = input.subject === "issue_comment" ? "issues/comments" : "pulls/comments";
  return callGitHubApi({
    api: input.api,
    body: { content: input.content },
    credentials: input.credentials,
    installationId: input.installationId,
    method: "POST",
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}/${segment}/${
      input.commentId
    }/reactions`,
  });
}

export async function getGitHubRepository(
  input: GitHubResourceInput & { readonly auth?: boolean },
): Promise<{
  readonly id: number;
  readonly defaultBranch: string | undefined;
  readonly private?: boolean;
}> {
  const response = await requestGitHubApi({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
    method: "GET",
    options: { auth: input.auth ?? hasGitHubInstallationAuth(input) },
    path: `/repos/${encodePath(input.owner)}/${encodePath(input.repo)}`,
  });
  const body = isObject(response.body) ? response.body : {};
  const id = typeof body.id === "number" ? body.id : 0;
  const defaultBranch = typeof body.default_branch === "string" ? body.default_branch : undefined;
  const isPrivate = typeof body.private === "boolean" ? body.private : undefined;
  return isPrivate === undefined
    ? { defaultBranch, id }
    : { defaultBranch, id, private: isPrivate };
}

export async function getGitHubAppWebhookEvents(input: {
  readonly api?: GitHubApiOptions;
  readonly appSlug: () => Promise<string | undefined>;
  readonly credentials?: GitHubChannelCredentials;
}): Promise<readonly string[]> {
  let response: GitHubApiResponse;
  if (input.credentials?.installationToken !== undefined) {
    const appSlug = await input.appSlug();
    if (appSlug === undefined) {
      throw new Error(
        "githubChannel: the App's slug is required to read its webhook events. Set credentials.appSlug or GITHUB_APP_SLUG.",
      );
    }
    response = await callGitHubApi({
      api: input.api,
      credentials: input.credentials,
      method: "GET",
      path: `/apps/${encodePath(appSlug)}`,
    });
  } else {
    const jwt = await createGitHubAppJwt({
      appId: input.credentials?.appId,
      privateKey: input.credentials?.privateKey,
    });
    response = await requestGitHubApi({
      api: input.api,
      method: "GET",
      options: { auth: false, headers: { authorization: `Bearer ${jwt}` } },
      path: "/app",
    });
  }
  const events = isObject(response.body) ? response.body.events : undefined;
  if (!Array.isArray(events) || !events.every((event) => typeof event === "string")) {
    throw new Error("githubChannel: GitHub's App response did not list its webhook events.");
  }
  const permissions = isObject(response.body) ? response.body.permissions : undefined;
  if (!isObject(permissions) || permissions.checks !== "write") return events;
  return [...new Set([...events, "check_run", "check_suite"])];
}

function normalizeCommentBody(body: string | GitHubCommentBody): GitHubJsonObject {
  return { body: typeof body === "string" ? body : body.body };
}

function toPostedComment(raw: unknown): GitHubPostedComment {
  const body = isObject(raw) ? raw : {};
  return {
    htmlUrl: typeof body.html_url === "string" ? body.html_url : undefined,
    id: typeof body.id === "number" ? body.id : 0,
    raw,
    url: typeof body.url === "string" ? body.url : undefined,
  };
}

function toPullRequestFile(raw: unknown): GitHubPullRequestFile {
  const file = isObject(raw) ? raw : {};
  return {
    additions: typeof file.additions === "number" ? file.additions : undefined,
    changes: typeof file.changes === "number" ? file.changes : undefined,
    deletions: typeof file.deletions === "number" ? file.deletions : undefined,
    filename: typeof file.filename === "string" ? file.filename : "",
    patch: typeof file.patch === "string" ? file.patch : undefined,
    status: typeof file.status === "string" ? file.status : undefined,
  };
}

function toPullRequestDetails(raw: unknown): GitHubPullRequestDetails {
  const body = isObject(raw) ? raw : {};
  const base = toPullRequestRefDetails(body.base);
  return {
    additions: typeof body.additions === "number" ? body.additions : undefined,
    author: toPullRequestUser(body.user),
    base,
    body: typeof body.body === "string" && body.body.length > 0 ? body.body : undefined,
    changedFiles: typeof body.changed_files === "number" ? body.changed_files : undefined,
    defaultBranch: readDefaultBranch(body.base),
    deletions: typeof body.deletions === "number" ? body.deletions : undefined,
    draft: body.draft === true,
    head: toPullRequestRefDetails(body.head),
    htmlUrl: typeof body.html_url === "string" ? body.html_url : undefined,
    mergeable:
      typeof body.mergeable === "boolean" || body.mergeable === null ? body.mergeable : undefined,
    number: typeof body.number === "number" ? body.number : 0,
    raw,
    state: typeof body.state === "string" ? body.state : undefined,
    title: typeof body.title === "string" ? body.title : "",
  };
}

function toPullRequestRefDetails(raw: unknown): GitHubPullRequestRefDetails {
  const ref = isObject(raw) ? raw : {};
  const repo = isObject(ref.repo) ? ref.repo : {};
  return {
    ref: typeof ref.ref === "string" ? ref.ref : undefined,
    repoFullName: typeof repo.full_name === "string" ? repo.full_name : undefined,
    sha: typeof ref.sha === "string" ? ref.sha : undefined,
  };
}

function toPullRequestUser(raw: unknown): GitHubPullRequestUser | undefined {
  if (!isObject(raw) || typeof raw.login !== "string") return undefined;
  return {
    id: typeof raw.id === "number" ? raw.id : 0,
    login: raw.login,
    type: typeof raw.type === "string" ? raw.type : "User",
  };
}

function readDefaultBranch(raw: unknown): string | undefined {
  const ref = isObject(raw) ? raw : {};
  const repo = isObject(ref.repo) ? ref.repo : {};
  return typeof repo.default_branch === "string" ? repo.default_branch : undefined;
}

function encodePath(segment: string): string {
  return encodeURIComponent(segment);
}

function repositoryFromGitHubPath(path: string): GitHubTokenRepository | undefined {
  const pathname = path.split(/[?#]/u, 1)[0] ?? "";
  const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/u.exec(pathname);
  if (match === null) return undefined;
  try {
    const owner = decodeURIComponent(match[1]!);
    const repo = decodeURIComponent(match[2]!);
    return owner.length > 0 && repo.length > 0 ? { owner, repo } : undefined;
  } catch {
    return undefined;
  }
}
