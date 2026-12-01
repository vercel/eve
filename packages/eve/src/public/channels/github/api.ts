import {
  createGitHubAppJwt,
  resolveGitHubInstallationToken,
  type GitHubAuthApiOptions,
  type GitHubChannelCredentials,
} from "#public/channels/github/auth.js";
import { callJsonApi } from "#public/channels/shared/api.js";
import { asNonEmptyString, asNumber, asRecord, asString } from "#public/channels/shared/json.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** JSON object accepted by GitHub helper calls. */
export type GitHubJsonObject = JsonObject;

/** HTTP methods supported by the low-level GitHub request helper. */
export type GitHubApiMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/** Transport options for GitHub API calls. */
export interface GitHubApiOptions extends GitHubAuthApiOptions {}

/** Successful (2xx) GitHub API response; non-2xx throws {@link GitHubApiError}. */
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

/** Posted-comment result from thread helpers. */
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

export interface GitHubPullRequestDetails {
  readonly additions: number | undefined;
  readonly author:
    | { readonly id: number; readonly login: string; readonly type: string }
    | undefined;
  readonly base: {
    readonly ref: string | undefined;
    readonly repoFullName: string | undefined;
    readonly sha: string | undefined;
  };
  readonly body: string | undefined;
  readonly changedFiles: number | undefined;
  readonly defaultBranch: string | undefined;
  readonly deletions: number | undefined;
  readonly draft: boolean;
  readonly head: {
    readonly ref: string | undefined;
    readonly repoFullName: string | undefined;
    readonly sha: string | undefined;
  };
  readonly htmlUrl: string | undefined;
  readonly mergeable: boolean | null | undefined;
  readonly number: number;
  readonly raw: unknown;
  readonly state: string | undefined;
  readonly title: string;
}

export interface GitHubPullRequestFile {
  readonly additions: number | undefined;
  readonly changes: number | undefined;
  readonly deletions: number | undefined;
  readonly filename: string;
  readonly patch: string | undefined;
  readonly status: string | undefined;
}

export async function callGitHubApi<T = unknown>(input: {
  readonly api?: GitHubApiOptions;
  readonly body?: GitHubJsonObject;
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId?: number;
  readonly method: GitHubApiMethod;
  readonly path: string;
  readonly options?: {
    readonly auth?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
    readonly installationId?: number;
  };
}): Promise<GitHubApiResponse<T>> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    ...input.options?.headers,
  };
  if (input.options?.auth !== false) {
    const token = await resolveGitHubInstallationToken({
      api: input.api,
      credentials: input.credentials,
      installationId: input.options?.installationId ?? input.installationId,
    });
    headers.authorization = `Bearer ${token}`;
  }
  const response = await callJsonApi({
    body: input.body === undefined ? undefined : parseJsonObject(input.body),
    fetchImpl: input.api?.fetch,
    headers,
    method: input.method,
    url: `${input.api?.apiBaseUrl ?? "https://api.github.com"}${input.path}`,
  });
  if (!response.ok) {
    throw new GitHubApiError({
      body: response.body,
      method: input.method,
      path: input.path,
      status: response.status,
    });
  }
  return { body: response.body as T, ok: response.ok, status: response.status };
}

function repoCall<T = unknown>(
  input: GitHubResourceInput,
  method: GitHubApiMethod,
  subpath: string,
  body?: GitHubJsonObject,
  options?: { readonly auth?: boolean; readonly headers?: Readonly<Record<string, string>> },
): Promise<GitHubApiResponse<T>> {
  return callGitHubApi<T>({
    api: input.api,
    body,
    credentials: input.credentials,
    installationId: input.installationId,
    method,
    options,
    path: `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}${subpath}`,
  });
}

const toPostedComment = (raw: unknown): GitHubPostedComment => {
  const r = asRecord(raw);
  return { htmlUrl: asString(r?.html_url), id: asNumber(r?.id) ?? 0, raw, url: asString(r?.url) };
};

const toPullRequestFile = (raw: unknown): GitHubPullRequestFile => {
  const f = asRecord(raw);
  return {
    additions: asNumber(f?.additions),
    changes: asNumber(f?.changes),
    deletions: asNumber(f?.deletions),
    filename: asString(f?.filename) ?? "",
    patch: asString(f?.patch),
    status: asString(f?.status),
  };
};

export async function createGitHubIssueComment(
  input: GitHubResourceInput & {
    readonly body: string | { readonly body: string };
    readonly issueNumber: number;
  },
): Promise<GitHubPostedComment> {
  const text = typeof input.body === "string" ? input.body : input.body.body;
  return toPostedComment(
    (await repoCall(input, "POST", `/issues/${input.issueNumber}/comments`, { body: text })).body,
  );
}

export async function createGitHubReviewCommentReply(
  input: GitHubResourceInput & {
    readonly body: string | { readonly body: string };
    readonly commentId: number;
    readonly pullRequestNumber: number;
  },
): Promise<GitHubPostedComment> {
  const text = typeof input.body === "string" ? input.body : input.body.body;
  return toPostedComment(
    (
      await repoCall(
        input,
        "POST",
        `/pulls/${input.pullRequestNumber}/comments/${input.commentId}/replies`,
        { body: text },
      )
    ).body,
  );
}

export async function getGitHubPullRequest(
  input: GitHubResourceInput & { readonly pullRequestNumber: number },
): Promise<GitHubPullRequestDetails> {
  const { body } = await repoCall(input, "GET", `/pulls/${input.pullRequestNumber}`);
  const r = asRecord(body) ?? {};
  const user = asRecord(r.user);
  const toRef = (raw: unknown) => {
    const ref = asRecord(raw);
    return {
      ref: asString(ref?.ref),
      repoFullName: asString(asRecord(ref?.repo)?.full_name),
      sha: asString(ref?.sha),
    };
  };
  return {
    additions: asNumber(r.additions),
    author:
      user && typeof user.login === "string"
        ? { id: asNumber(user.id) ?? 0, login: user.login, type: asString(user.type) ?? "User" }
        : undefined,
    base: toRef(r.base),
    body: asNonEmptyString(r.body),
    changedFiles: asNumber(r.changed_files),
    defaultBranch: asString(asRecord(asRecord(r.base)?.repo)?.default_branch),
    deletions: asNumber(r.deletions),
    draft: r.draft === true,
    head: toRef(r.head),
    htmlUrl: asString(r.html_url),
    mergeable: typeof r.mergeable === "boolean" || r.mergeable === null ? r.mergeable : undefined,
    number: asNumber(r.number) ?? 0,
    raw: body,
    state: asString(r.state),
    title: asString(r.title) ?? "",
  };
}

export async function listGitHubPullRequestFiles(
  input: GitHubResourceInput & { readonly perPage?: number; readonly pullRequestNumber: number },
): Promise<readonly GitHubPullRequestFile[]> {
  const qs = input.perPage === undefined ? "" : `?per_page=${Math.min(input.perPage, 100)}`;
  const { body } = await repoCall<unknown[]>(
    input,
    "GET",
    `/pulls/${input.pullRequestNumber}/files${qs}`,
  );
  return body.map(toPullRequestFile);
}

export async function listGitHubCompareFiles(
  input: GitHubResourceInput & { readonly baseSha: string; readonly headSha: string },
): Promise<readonly GitHubPullRequestFile[]> {
  const { body } = await repoCall<{ readonly files?: unknown[] }>(
    input,
    "GET",
    `/compare/${input.baseSha}...${input.headSha}`,
  );
  return (body.files ?? []).map(toPullRequestFile);
}

export function createGitHubReaction(
  input: GitHubResourceInput & {
    readonly commentId: number;
    readonly content: GitHubReactionContent;
    readonly subject: "issue_comment" | "pull_request_review_comment";
  },
): Promise<GitHubApiResponse> {
  const seg = input.subject === "issue_comment" ? "issues/comments" : "pulls/comments";
  return repoCall(
    input,
    "POST",
    `/${seg}/${input.commentId}/reactions`,
    { content: input.content },
    { headers: { accept: "application/vnd.github+json" } },
  );
}

export async function getGitHubRepository(
  input: GitHubResourceInput & { readonly auth?: boolean },
): Promise<{ readonly id: number; readonly defaultBranch: string | undefined }> {
  const { body } = await repoCall(input, "GET", "", undefined, {
    auth: input.auth ?? input.installationId !== undefined,
  });
  const r = asRecord(body);
  return { defaultBranch: asString(r?.default_branch), id: asNumber(r?.id) ?? 0 };
}

export async function getGitHubAppWebhookEvents(input: {
  readonly api?: GitHubApiOptions;
  readonly appSlug: () => Promise<string | undefined>;
  readonly credentials?: GitHubChannelCredentials;
}): Promise<readonly string[]> {
  let response: GitHubApiResponse;
  if (input.credentials?.installationToken !== undefined) {
    const appSlug = await input.appSlug();
    if (!appSlug) {
      throw new Error(
        "githubChannel: the App's slug is required to read its webhook events. Set credentials.appSlug or GITHUB_APP_SLUG.",
      );
    }
    response = await callGitHubApi({
      api: input.api,
      credentials: input.credentials,
      method: "GET",
      path: `/apps/${encodeURIComponent(appSlug)}`,
    });
  } else {
    const jwt = await createGitHubAppJwt({
      appId: input.credentials?.appId,
      privateKey: input.credentials?.privateKey,
    });
    response = await callGitHubApi({
      api: input.api,
      method: "GET",
      options: { auth: false, headers: { authorization: `Bearer ${jwt}` } },
      path: "/app",
    });
  }
  const events = asRecord(response.body)?.events;
  if (!Array.isArray(events) || !events.every((e) => typeof e === "string")) {
    throw new Error("githubChannel: GitHub's App response did not list its webhook events.");
  }
  return events;
}
