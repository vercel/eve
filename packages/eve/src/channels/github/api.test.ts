import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  GitHubApiError,
  createGitHubIssueComment,
  createGitHubReaction,
  createGitHubReviewCommentReply,
  getGitHubPullRequest,
  getGitHubRepository,
  listGitHubPullRequestFiles,
} from "#channels/github/api.js";
import { callGitHubApi } from "#channels/github/index.js";

const credentials = {
  installationToken: "ghs_test",
};

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function requestBody(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

describe("GitHub API helpers", () => {
  it("creates issue comments with installation-token auth and API overrides", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ html_url: "https://html", id: 10 }));

    const posted = await createGitHubIssueComment({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      body: "hello",
      credentials,
      installationId: 123,
      issueNumber: 5,
      owner: "vercel",
      repo: "eve",
    });

    expect(posted.id).toBe(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://github.test/repos/vercel/eve/issues/5/comments");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer ghs_test");
    expect(requestBody(init)).toEqual({ body: "hello" });
  });

  it("routes review-thread replies through the pull request comments API", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 11 }));

    await createGitHubReviewCommentReply({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      body: { body: "inline reply" },
      commentId: 99,
      credentials,
      installationId: 123,
      owner: "vercel",
      pullRequestNumber: 7,
      repo: "eve",
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://github.test/repos/vercel/eve/pulls/7/comments/99/replies",
    );
    expect(requestBody(fetchMock.mock.calls[0]?.[1])).toEqual({ body: "inline reply" });
  });

  it("creates reactions on issue comments and throws owned API errors for non-2xx", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 12 }))
      .mockResolvedValueOnce(jsonResponse({ message: "bad credentials" }, { status: 401 }));

    await createGitHubReaction({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      commentId: 44,
      content: "eyes",
      credentials,
      installationId: 123,
      owner: "vercel",
      repo: "eve",
      subject: "issue_comment",
    });
    await expect(
      callGitHubApi({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials,
        installationId: 123,
        method: "GET",
        path: "/repos/vercel/eve",
      }),
    ).rejects.toBeInstanceOf(GitHubApiError);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://github.test/repos/vercel/eve/issues/comments/44/reactions",
    );
  });

  it("calls arbitrary REST paths from the public entry with JSON bodies and parsed responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ number: 8 }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = { apiBaseUrl: "https://github.test", fetch: fetchMock };

    const created = await callGitHubApi<{ readonly number: number }>({
      api,
      body: { title: "Flaky test" },
      credentials,
      method: "POST",
      path: "/repos/vercel/eve/issues",
    });
    const removed = await callGitHubApi({
      api,
      credentials,
      method: "DELETE",
      path: "/repos/vercel/eve/issues/comments/9",
    });

    expect(created).toEqual({ body: { number: 8 }, ok: true, status: 201 });
    expect(removed).toEqual({ body: null, ok: true, status: 204 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://github.test/repos/vercel/eve/issues");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer ghs_test");
    expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(requestBody(init)).toEqual({ title: "Flaky test" });
  });

  it("rejects a full URL before resolving credentials or sending a request", async () => {
    const fetchMock = vi.fn();
    const installationToken = vi.fn(async () => "ghs_test");

    await expect(
      callGitHubApi({
        api: { fetch: fetchMock },
        credentials: { installationToken },
        method: "GET",
        path: "https://api.github.com/repos/vercel/eve",
      }),
    ).rejects.toThrow('GitHub REST path must start with "/".');
    expect(installationToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches pull request metadata and bounded file lists", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          base: {
            ref: "main",
            repo: { default_branch: "main", full_name: "vercel/eve" },
            sha: "base-sha",
          },
          changed_files: 1,
          draft: true,
          head: {
            ref: "feature",
            repo: { full_name: "octocat/eve" },
            sha: "head-sha",
          },
          number: 7,
          title: "Add feature",
          user: { id: 42, login: "octocat", type: "User" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            additions: 2,
            deletions: 1,
            filename: "src/file.ts",
            patch: "@@ patch",
            status: "modified",
          },
        ]),
      );

    const details = await getGitHubPullRequest({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      credentials,
      installationId: 123,
      owner: "vercel",
      pullRequestNumber: 7,
      repo: "eve",
    });
    const files = await listGitHubPullRequestFiles({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      credentials,
      installationId: 123,
      owner: "vercel",
      perPage: 5,
      pullRequestNumber: 7,
      repo: "eve",
    });

    expect(details).toMatchObject({
      author: { login: "octocat" },
      base: { ref: "main", sha: "base-sha" },
      defaultBranch: "main",
      draft: true,
      head: { ref: "feature", sha: "head-sha" },
      number: 7,
      title: "Add feature",
    });
    expect(files).toEqual([
      {
        additions: 2,
        changes: undefined,
        deletions: 1,
        filename: "src/file.ts",
        patch: "@@ patch",
        status: "modified",
      },
    ]);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://github.test/repos/vercel/eve/pulls/7/files?per_page=5",
    );
  });

  it("authenticates getGitHubRepository when installationToken or installationId is present and preserves unauthenticated reads", async () => {
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    const tokenResolver = vi.fn().mockResolvedValue("ghs_lazy");
    const fetchMock = vi.fn((url: Request | URL | string, init?: RequestInit) => {
      if (String(url).endsWith("/app/installations/321/access_tokens")) {
        return Promise.resolve(
          jsonResponse({ expires_at: "2000-01-01T00:00:00Z", token: "ghs_minted" }),
        );
      }
      const authorization = new Headers(init?.headers).get("authorization");
      return Promise.resolve(
        jsonResponse({ default_branch: authorization ? "private-main" : "public-main", id: 77 }),
      );
    });
    const api = { apiBaseUrl: "https://github.test", fetch: fetchMock };

    const withToken = await getGitHubRepository({
      api,
      credentials: { installationToken: tokenResolver },
      owner: "acme",
      repo: "private",
    });
    const withInstallationId = await getGitHubRepository({
      api,
      credentials: { appId: 1, privateKey },
      installationId: 321,
      owner: "acme",
      repo: "private",
    });
    const explicitlyUnauthenticated = await getGitHubRepository({
      api,
      auth: false,
      credentials: { installationToken: tokenResolver },
      owner: "acme",
      repo: "public",
    });
    const withoutCredentials = await getGitHubRepository({
      api,
      owner: "acme",
      repo: "public",
    });

    expect(withToken).toEqual({ defaultBranch: "private-main", id: 77 });
    expect(withInstallationId).toEqual({ defaultBranch: "private-main", id: 77 });
    expect(explicitlyUnauthenticated).toEqual({ defaultBranch: "public-main", id: 77 });
    expect(withoutCredentials).toEqual({ defaultBranch: "public-main", id: 77 });
    expect(tokenResolver).toHaveBeenCalledTimes(1);
    const repoCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/repos/"));
    expect(new Headers(repoCalls[0]?.[1]?.headers).get("authorization")).toBe("Bearer ghs_lazy");
    expect(new Headers(repoCalls[1]?.[1]?.headers).get("authorization")).toBe("Bearer ghs_minted");
    expect(new Headers(repoCalls[2]?.[1]?.headers).has("authorization")).toBe(false);
    expect(new Headers(repoCalls[3]?.[1]?.headers).has("authorization")).toBe(false);
  });

  it("passes the target repository to function-valued installationToken on /repos/ paths and omits it elsewhere", async () => {
    const installationToken = vi.fn().mockResolvedValue("ghs_per_repo");
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ ok: true }));
    const api = { apiBaseUrl: "https://github.acme.internal/api/v3/", fetch: fetchMock };

    await callGitHubApi({
      api,
      credentials: { installationToken },
      method: "POST",
      path: "/repos/acme/private-web/issues/1/comments",
      body: { body: "hi" },
    });
    await callGitHubApi({
      api,
      credentials: { installationToken },
      method: "GET",
      path: "/apps/my-bot",
    });

    expect(installationToken).toHaveBeenNthCalledWith(1, { owner: "acme", repo: "private-web" });
    expect(installationToken).toHaveBeenNthCalledWith(2, undefined);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://github.acme.internal/api/v3/repos/acme/private-web/issues/1/comments",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://github.acme.internal/api/v3/apps/my-bot");
  });
});
