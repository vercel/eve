import type { SessionEvent } from "#protocol/session-event.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildAdapterContext } from "#channel/adapter-context.js";
import {
  callAdapterEventHandler,
  defaultDeliverResult,
  type ChannelAdapter,
} from "#channel/adapter.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { SandboxKey, SessionKey } from "#context/keys.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import { GitHubCredentialRevocationError } from "#channels/github/checkout.js";
import { defaultGitHubAuth } from "#channels/github/defaults.js";
import { githubChannel, type GitHubChannelContext } from "#channels/github/githubChannel.js";
import { type GitHubChannelState } from "#channels/github/state.js";
import { signGitHubWebhookBody } from "#channels/github/verify.js";
import { captureLogRecords } from "#testing/log-records.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";

const SECRET = "github-secret";

function prContextFetch() {
  return vi.fn((input: Request | URL | string): Promise<Response> => {
    if (String(input).includes("/files")) {
      return Promise.resolve(new Response(JSON.stringify([])));
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          base: {
            ref: "main",
            repo: { default_branch: "main", full_name: "vercel/eve" },
            sha: "base-sha",
          },
          head: {
            ref: "feature",
            repo: { full_name: "octocat/eve" },
            sha: "head-sha",
          },
          number: 7,
          title: "Add GitHub context",
          user: { id: 42, login: "octocat", type: "User" },
        }),
      ),
    );
  });
}

function asCompiled<T = unknown>(channel: unknown): CompiledChannel<T> {
  if (!isCompiledChannel(channel)) throw new Error("Expected a CompiledChannel.");
  return channel as CompiledChannel<T>;
}

function getAdapter(channel: unknown): ChannelAdapter<any> {
  return asCompiled(channel).adapter;
}

function withState(
  adapter: ChannelAdapter<any>,
  state: Partial<GitHubChannelState>,
): ChannelAdapter<any> {
  return { ...adapter, state: { ...adapter.state, ...state } };
}

function stubAccessor() {
  const accessor = { get: () => undefined, set: () => {} } as any;
  enterSessionProjection(accessor, undefined);
  return accessor;
}

function createAlsContext(sandbox?: MockSandbox): ContextContainer {
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "test-session",
    turn: { id: "test-turn", sequence: 0 },
  });
  if (sandbox !== undefined) ctx.setVirtualContext(SandboxKey, sandbox.access);
  enterSessionProjection(ctx, undefined);
  return ctx;
}

const stubAlsContext = createAlsContext();

function callEvent(
  adapter: ChannelAdapter,
  event: SessionEvent,
  ctx: any,
  sandbox?: MockSandbox,
): Promise<void> {
  return contextStorage.run(
    sandbox === undefined ? stubAlsContext : createAlsContext(sandbox),
    () => callAdapterEventHandler(adapter, event, ctx),
  );
}

function makeEvent<T extends SessionEvent["type"]>(
  type: T,
  data: unknown,
): Extract<SessionEvent, { readonly type: T }> {
  return { data, type } as Extract<SessionEvent, { readonly type: T }>;
}

function signedRequest(event: string, payload: Record<string, unknown>): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/eve/v1/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": "delivery-1",
      "x-github-event": event,
      "x-hub-signature-256": signGitHubWebhookBody(body, SECRET),
    },
    method: "POST",
  });
}

function signedRequestWithoutGitHubHeaders(payload: Record<string, unknown>): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/eve/v1/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signGitHubWebhookBody(body, SECRET),
    },
    method: "POST",
  });
}

function badlySignedRequest(event: string, payload: Record<string, unknown>): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/eve/v1/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": "delivery-1",
      "x-github-event": event,
      "x-hub-signature-256": "sha256=deliberately-invalid",
    },
    method: "POST",
  });
}

function basePayload(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    installation: { id: 55 },
    repository: {
      full_name: "vercel/eve",
      id: 123,
      name: "eve",
      owner: { login: "vercel" },
      private: false,
    },
    sender: { id: 1, login: "octocat", type: "User" },
    ...extra,
  };
}

async function firePost(
  channel: unknown,
  request: Request,
): Promise<{
  readonly response: Response;
  readonly send: ReturnType<typeof vi.fn>;
  readonly waitUntil: ReturnType<typeof vi.fn>;
}> {
  const compiled = asCompiled<GitHubChannelState>(channel);
  const post = compiled.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) {
    throw new Error("Expected github channel to define a POST route.");
  }
  const send = vi.fn().mockResolvedValue({ id: "s1" });
  const waitUntil = vi.fn();

  const response = await post.handler(request, {
    ...mockAgentRouteArgs(),
    attachSession: vi.fn() as any,
    ...mockChannelContext(send),
    params: {},
    to: vi.fn() as any,
    requestIp: null,
    waitUntil,
  });

  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }

  return { response, send, waitUntil };
}

describe("githubChannel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("acks ping deliveries without dispatching", async () => {
    const channel = githubChannel({ credentials: { webhookSecret: SECRET } });
    const { response, send } = await firePost(channel, signedRequest("ping", basePayload({})));

    expect(response.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
  });

  it("dispatches mentioned issue comments with auth, context, token, and state", async () => {
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
      onComment: (ctx) => ({ auth: defaultGitHubAuth(ctx), title: "GitHub run" }),
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [continuationToken, input] = send.mock.calls[0]!;
    expect(input.message).toBe("help me");
    expect(input.context).toEqual([expect.stringContaining("<github_context>")]);
    expect(input.context[0]).toContain("bot_name: testbot");
    expect(input.context[0]).toContain("is_mentioned: true");
    expect(input.answers).toBeUndefined();
    expect(continuationToken).toBe("repo:123:issue:5");
    expect(input).toMatchObject({
      auth: {
        attributes: {
          conversation_kind: "issue",
          delivery_id: "delivery-1",
          issue_number: "5",
          repository: "vercel/eve",
          user_login: "octocat",
        },
        authenticator: "github-webhook",
        principalId: "github:1",
      },
      state: {
        conversationKind: "issue",
        issueNumber: 5,
        owner: "vercel",
        repo: "eve",
        triggeringCommentId: 10,
      },
      title: "GitHub run",
    });
  });

  it("marks an accepted unmentioned issue comment as not mentioned", async () => {
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
      onComment: () => ({ auth: null }),
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "Could you investigate?",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1].context[0]).toContain("bot_name: testbot");
    expect(send.mock.calls[0]![1].context[0]).toContain("is_mentioned: false");
  });

  it("resolves a lazy botName on first dispatch and caches it", async () => {
    const resolveBotName = vi.fn().mockResolvedValue("testbot");
    const channel = githubChannel({
      botName: resolveBotName,
      credentials: { webhookSecret: SECRET },
    });
    const commentRequest = () =>
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      );

    const first = await firePost(channel, commentRequest());
    const second = await firePost(channel, commentRequest());

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(first.send.mock.calls[0]![1].message).toBe("help me");
    expect(resolveBotName).toHaveBeenCalledTimes(1);
  });

  it("retries a failed botName resolver on the next delivery instead of pinning", async () => {
    const logs = captureLogRecords();
    const resolveBotName = vi
      .fn()
      .mockRejectedValueOnce(new Error("no request context"))
      .mockRejectedValueOnce(new Error("no request context"))
      .mockResolvedValue("testbot");
    const channel = githubChannel({
      botName: resolveBotName,
      credentials: { webhookSecret: SECRET },
    });
    const commentRequest = () =>
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      );

    const first = await firePost(channel, commentRequest());
    const second = await firePost(channel, commentRequest());

    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "githubChannel: botName resolver failed; retrying on the next event",
      }),
    );
  });

  it("falls back to the credentials' appSlug when botName is not configured", async () => {
    const channel = githubChannel({
      credentials: { appSlug: "testbot", webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1].message).toBe("help me");
  });

  it("keeps GitHub metadata separate from the comment text", async () => {
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot Yes",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]!;
    expect(input.message).toBe("Yes");
    expect(input.context).toEqual([expect.stringContaining("<github_context>")]);
  });

  it("keeps a quote reply model-visible but answers with what the person typed", async () => {
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "> Approve tool call: deploy\n>\n> 1. Yes\n> 2. No\n\n@testbot Yes",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]!;
    expect(input.message).toBe("> Approve tool call: deploy\n>\n> 1. Yes\n> 2. No\n\nYes");
    expect(input.answerText).toBe("Yes");
  });

  it("dispatches Connect-forwarded issue comments without GitHub event headers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequestWithoutGitHubHeaders(
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            html_url: "https://github.test/vercel/eve/issues/5#issuecomment-10",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [continuationToken, input] = send.mock.calls[0]!;
    expect(input.message).toBe("help me");
    expect(input.context).toEqual([
      expect.stringContaining("delivery_id: inferred:issue_comment:10:created"),
    ]);
    expect(continuationToken).toBe("repo:123:issue:5");
    expect(input).toMatchObject({
      auth: {
        attributes: {
          delivery_id: "inferred:issue_comment:10:created",
        },
      },
    });
    expect(warn).toHaveBeenCalledWith(
      "[eve:github.channel] GitHub webhook missing standard headers; inferred metadata from payload",
      expect.objectContaining({
        deliveryId: "inferred:issue_comment:10:created",
        event: "issue_comment",
        missingHeaders: ["x-github-event", "x-github-delivery"],
        repository: "vercel/eve",
      }),
    );
  });

  it("verifies inbound webhooks via webhookVerifier instead of HMAC when supplied", async () => {
    const verifier = vi.fn().mockResolvedValue(true);
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookVerifier: verifier },
    });
    const { response, send } = await firePost(
      channel,
      badlySignedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("returns 401 when webhookVerifier rejects", async () => {
    const logs = captureLogRecords();
    const verifier = vi.fn().mockRejectedValue(new Error("nope"));
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookVerifier: verifier },
    });
    const { response, send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot help me",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 5 },
        }),
      ),
    );

    expect(response.status).toBe(401);
    expect(send).not.toHaveBeenCalled();
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "warn", message: "github inbound verification failed" }),
    );
  });

  it("does not dispatch unmentioned default issue comments", async () => {
    const channel = githubChannel({
      botName: "testbot",
      credentials: { webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: { body: "hello", id: 10, user: { id: 1, login: "octocat" } },
          issue: { number: 5 },
        }),
      ),
    );

    expect(send).not.toHaveBeenCalled();
  });

  it("injects default pull-request metadata context for PR timeline comments", async () => {
    const fetchMock = prContextFetch();
    const channel = githubChannel({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      botName: "testbot",
      credentials: {
        installationToken: "ghs_test",
        webhookSecret: SECRET,
      },
    });

    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot review this",
            id: 10,
            user: { id: 1, login: "octocat", type: "User" },
          },
          issue: { number: 7, pull_request: {} },
        }),
      ),
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://github.test/repos/vercel/eve/pulls/7");
    const [, input] = send.mock.calls[0]!;
    expect(input.context?.[0]).toContain("<github_context>");
    expect(input.context?.[1]).toContain("title: Add GitHub context");
    expect(input.context?.[1]).toContain("head_sha: head-sha");
  });

  it("dispatches inline review comments to the review-thread token", async () => {
    const channel = githubChannel({
      api: { apiBaseUrl: "https://github.test", fetch: prContextFetch() },
      botName: "testbot",
      credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "pull_request_review_comment",
        basePayload({
          action: "created",
          comment: {
            body: "@testbot simplify this",
            id: 101,
            in_reply_to_id: 99,
            user: { id: 1, login: "octocat", type: "User" },
          },
          pull_request: { head: { sha: "abc123" }, number: 7 },
        }),
      ),
    );

    expect(send.mock.calls[0]?.[0]).toBe("repo:123:pull:7:review-comment:99");
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      state: {
        conversationKind: "review_thread",
        headSha: "abc123",
        pullRequestNumber: 7,
        reviewThreadRootCommentId: 99,
      },
    });
  });

  it("lets custom hooks drop comments and receive pre-dispatch context without state", async () => {
    const hook = vi.fn().mockReturnValue(null);
    const channel = githubChannel({
      credentials: { webhookSecret: SECRET },
      onComment(ctx, comment) {
        expect("state" in ctx).toBe(false);
        expect(defaultGitHubAuth(ctx).subject).toBe("octocat");
        return hook(comment.body);
      },
    });
    const { send } = await firePost(
      channel,
      signedRequest(
        "issue_comment",
        basePayload({
          action: "created",
          comment: { body: "custom", id: 10, user: { id: 1, login: "octocat" } },
          issue: { number: 5 },
        }),
      ),
    );

    expect(hook).toHaveBeenCalledWith("custom");
    expect(send).not.toHaveBeenCalled();
  });

  it("dispatches opt-in issue webhook hooks", async () => {
    const hook = vi.fn();
    const channel = githubChannel({
      credentials: { webhookSecret: SECRET },
      onIssue(ctx, issue) {
        hook(ctx.conversation, issue);
        return { auth: defaultGitHubAuth(ctx) };
      },
    });

    const { send } = await firePost(
      channel,
      signedRequest(
        "issues",
        basePayload({
          action: "opened",
          issue: { number: 5, title: "Track webhook issue events" },
        }),
      ),
    );

    expect(hook).toHaveBeenCalledWith(
      { issueNumber: 5, kind: "issue", pullRequestNumber: null },
      expect.objectContaining({ action: "opened", issueNumber: 5 }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    const [continuationToken, input] = send.mock.calls[0]!;
    expect(input.message).toContain("Issue opened: #5 Track webhook issue events");
    expect(continuationToken).toBe("repo:123:issue:5");
    expect(input).toMatchObject({
      state: {
        conversationKind: "issue",
        issueNumber: 5,
        owner: "vercel",
        repo: "eve",
      },
    });
  });

  it("dispatches opt-in pull request webhook hooks with checkout-ready state", async () => {
    const hook = vi.fn();
    const channel = githubChannel({
      api: { apiBaseUrl: "https://github.test", fetch: prContextFetch() },
      credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
      onPullRequest(ctx, pullRequest) {
        hook(ctx.conversation, pullRequest);
        return { auth: defaultGitHubAuth(ctx) };
      },
    });

    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const { send } = await firePost(
      channel,
      signedRequest(
        "pull_request",
        basePayload({
          action: "opened",
          pull_request: {
            base: {
              ref: "main",
              repo: { default_branch: "main" },
              sha: baseSha,
            },
            head: { ref: "feature", sha: headSha },
            number: 7,
            title: "Add webhook PR handling",
          },
        }),
      ),
    );

    expect(hook).toHaveBeenCalledWith(
      { issueNumber: null, kind: "pull_request", pullRequestNumber: 7 },
      expect.objectContaining({ action: "opened", headSha, pullRequestNumber: 7 }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    const [continuationToken, input] = send.mock.calls[0]!;
    expect(input.message).toContain("Pull request opened: #7 Add webhook PR handling");
    expect(continuationToken).toBe("repo:123:pull:7");
    expect(input).toMatchObject({
      state: {
        baseRef: "main",
        baseSha,
        conversationKind: "pull_request",
        defaultBranch: "main",
        headRef: "feature",
        headSha,
        issueNumber: 7,
        pullRequestNumber: 7,
      },
    });
  });

  it.each([
    { event: "check_suite", label: "Check suite", object: "check_suite" },
    { event: "check_run", label: "Check run", object: "check_run" },
    { event: "workflow_run", label: "Workflow run", object: "workflow_run" },
  ])("dispatches opt-in $event webhook hooks on the first associated PR", async (testCase) => {
    const hook = vi.fn();
    const commonConfig = {
      api: { apiBaseUrl: "https://github.test", fetch: prContextFetch() },
      credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
    };
    const channel =
      testCase.event === "check_suite"
        ? githubChannel({
            ...commonConfig,
            onCheckSuite(ctx, checkSuite) {
              hook(ctx.conversation, checkSuite);
              return { auth: defaultGitHubAuth(ctx) };
            },
          })
        : testCase.event === "check_run"
          ? githubChannel({
              ...commonConfig,
              onCheckRun(ctx, checkRun) {
                hook(ctx.conversation, checkRun);
                return { auth: defaultGitHubAuth(ctx) };
              },
            })
          : githubChannel({
              ...commonConfig,
              onWorkflowRun(ctx, workflowRun) {
                hook(ctx.conversation, workflowRun);
                return { auth: defaultGitHubAuth(ctx) };
              },
            });
    const headSha = "c".repeat(40);
    const ciPayload: Record<string, unknown> = {
      conclusion: "failure",
      head_sha: headSha,
      id: 9001,
      pull_requests: [{ number: 7 }, { number: 9 }],
      status: "completed",
    };
    if (testCase.event !== "workflow_run") {
      ciPayload.app = { slug: "github-actions" };
    }

    const { send } = await firePost(
      channel,
      signedRequest(
        testCase.event,
        basePayload({
          action: "completed",
          [testCase.object]: ciPayload,
        }),
      ),
    );

    expect(hook).toHaveBeenCalledWith(
      { issueNumber: null, kind: "pull_request", pullRequestNumber: 7 },
      expect.objectContaining({
        action: "completed",
        app: { slug: "github-actions" },
        conclusion: "failure",
        headSha,
        pullRequests: [7, 9],
        status: "completed",
      }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    const [continuationToken, input] = send.mock.calls[0]!;
    expect(input.message).toContain(`${testCase.label} completed: 9001 (failure)`);
    expect(continuationToken).toBe("repo:123:pull:7");
    expect(input).toMatchObject({
      state: {
        conversationKind: "pull_request",
        headSha,
        issueNumber: 7,
        pullRequestNumber: 7,
      },
    });
  });

  it("invokes CI hooks without dispatching when no pull request is associated", async () => {
    const logs = captureLogRecords();
    const hook = vi.fn();
    const channel = githubChannel({
      credentials: { webhookSecret: SECRET },
      onCheckSuite(ctx, checkSuite) {
        hook(ctx.conversation, checkSuite.pullRequests);
        return { auth: defaultGitHubAuth(ctx) };
      },
    });

    const { send } = await firePost(
      channel,
      signedRequest(
        "check_suite",
        basePayload({
          action: "completed",
          check_suite: {
            app: { slug: "github-actions" },
            conclusion: "failure",
            head_sha: "abc123",
            id: 9001,
            pull_requests: [],
            status: "completed",
          },
        }),
      ),
    );

    expect(hook).toHaveBeenCalledWith(
      { issueNumber: null, kind: "pull_request", pullRequestNumber: null },
      [],
    );
    expect(send).not.toHaveBeenCalled();
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "GitHub CI event cannot dispatch without an associated pull request",
      }),
    );
  });

  it("ignores issue, pull request, and CI webhooks without opt-in hooks", async () => {
    const channel = githubChannel({
      credentials: { webhookSecret: SECRET },
    });

    const issue = await firePost(
      channel,
      signedRequest(
        "issues",
        basePayload({
          action: "opened",
          issue: { number: 5, title: "Ignored issue" },
        }),
      ),
    );
    const pullRequest = await firePost(
      channel,
      signedRequest(
        "pull_request",
        basePayload({
          action: "opened",
          pull_request: { number: 7, title: "Ignored PR" },
        }),
      ),
    );
    const ciEvents = await Promise.all(
      ["check_suite", "check_run", "workflow_run"].map((event) =>
        firePost(
          channel,
          signedRequest(
            event,
            basePayload({
              action: "completed",
              [event]: {
                app: { slug: "github-actions" },
                conclusion: "failure",
                head_sha: "abc123",
                id: 9001,
                pull_requests: [{ number: 7 }],
                status: "completed",
              },
            }),
          ),
        ),
      ),
    );

    expect(issue.send).not.toHaveBeenCalled();
    expect(pullRequest.send).not.toHaveBeenCalled();
    for (const ciEvent of ciEvents) expect(ciEvent.send).not.toHaveBeenCalled();
  });

  it("turn.started adds an eyes reaction to the triggering comment", async () => {
    const logs = captureLogRecords();
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ id: 77 }))));
    const adapter = withState(
      getAdapter(
        githubChannel({
          api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
          credentials: {
            installationToken: "ghs_test",
            webhookSecret: SECRET,
          },
        }),
      ),
      {
        conversationKind: "issue",
        installationId: 55,
        issueNumber: 5,
        owner: "vercel",
        repo: "eve",
        repositoryId: 123,
        triggeringCommentId: 10,
      },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    await callEvent(
      adapter,
      makeEvent("turn.started", {
        cause: { policy: "system" },
        sequence: 0,
        turnId: "t1",
      }),
      ctx,
    );

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://github.test/repos/vercel/eve/issues/comments/10/reactions",
    ]);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "GitHub checkout failed — swallowed" }),
    );
  });

  it("turn.started checks out the triggering GitHub ref", async () => {
    const headSha = "a".repeat(40);
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const adapter = withState(
      getAdapter(
        githubChannel({
          credentials: {
            installationToken: "ghs_test",
            webhookSecret: SECRET,
          },
        }),
      ),
      {
        conversationKind: "issue",
        headSha,
        installationId: 55,
        issueNumber: 5,
        owner: "vercel",
        repo: "eve",
        repositoryId: 123,
      },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    await callEvent(
      adapter,
      makeEvent("turn.started", {
        cause: { policy: "system" },
        sequence: 0,
        turnId: "t1",
      }),
      ctx,
      sandbox,
    );

    expect(ctx.state.checkoutPath).toBe("/workspace");
    expect(ctx.state.headSha).toBe(headSha);
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin '${headSha}'`,
    );
  });

  it("turn.started checks out the head a later delivery brings", async () => {
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    let checkedOut = oldHead;
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${checkedOut}\n` };
        }
        if (options.command.includes(`git checkout --detach '${newHead}'`)) checkedOut = newHead;
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const state = {
      baseRef: "main",
      baseSha: "c".repeat(40),
      checkoutPath: "/workspace",
      conversationKind: "pull_request" as const,
      defaultBranch: "main",
      headRef: "feature",
      installationId: 55,
      issueNumber: 7,
      owner: "vercel",
      pullRequestNumber: 7,
      repo: "eve",
      repositoryId: 123,
    };
    const adapter = withState(
      getAdapter(
        githubChannel({
          credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
        }),
      ),
      { ...state, headSha: oldHead },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    const payload = {
      message: "synchronize",
      state: { ...state, checkoutPath: null, headSha: newHead },
    };
    await (adapter.deliver ?? defaultDeliverResult)(payload, ctx);
    await callEvent(
      adapter,
      makeEvent("turn.started", { cause: { policy: "system" }, sequence: 1, turnId: "t2" }),
      ctx,
      sandbox,
    );

    expect(ctx.state.headSha).toBe(newHead);
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin '${newHead}'`,
    );
  });

  it("a comment delivered after a push checks out the new head and reacts to that comment", async () => {
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    let checkedOut = oldHead;
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${checkedOut}\n` };
        }
        if (options.command.includes(`git checkout --detach '${newHead}'`)) checkedOut = newHead;
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const fetchMock = vi.fn((input: Request | URL | string): Promise<Response> => {
      const body = String(input).endsWith("/pulls/7")
        ? {
            base: { ref: "main", repo: { default_branch: "main" }, sha: "c".repeat(40) },
            head: { ref: "feature", repo: { full_name: "octocat/eve" }, sha: newHead },
            number: 7,
          }
        : { id: 1 };
      return Promise.resolve(new Response(JSON.stringify(body)));
    });
    const target = {
      conversationKind: "pull_request" as const,
      installationId: 55,
      issueNumber: 7,
      owner: "vercel",
      pullRequestNumber: 7,
      repo: "eve",
      repositoryId: 123,
    };
    const adapter = withState(
      getAdapter(
        githubChannel({
          api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
          credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
        }),
      ),
      {
        ...target,
        baseRef: "main",
        baseSha: "c".repeat(40),
        checkoutPath: "/workspace",
        defaultBranch: "main",
        headRef: "feature",
        headSha: oldHead,
        triggeringCommentId: 10,
        triggeringUserLogin: "octocat",
      },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    await (adapter.deliver ?? defaultDeliverResult)(
      {
        message: "@bot review",
        state: {
          ...target,
          baseRef: null,
          baseSha: null,
          checkoutPath: null,
          defaultBranch: null,
          headRef: null,
          headSha: null,
          reviewCommentId: null,
          triggeringCommentId: 11,
          triggeringUserLogin: "hubot",
        },
      },
      ctx,
    );
    await callEvent(
      adapter,
      makeEvent("turn.started", { cause: { policy: "system" }, sequence: 1, turnId: "t2" }),
      ctx,
      sandbox,
    );

    expect(ctx.state.headSha).toBe(newHead);
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin '${newHead}'`,
    );
    expect(ctx.state.triggeringUserLogin).toBe("hubot");
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
      "https://github.test/repos/vercel/eve/issues/comments/11/reactions",
    );
  });

  it("turn.started stops the sandbox and aborts when GitHub credential revocation fails", async () => {
    const logs = captureLogRecords();
    const headSha = "a".repeat(40);
    const stopSpy = vi.fn().mockResolvedValue(undefined);
    const sandbox = mockSandbox({
      networkPolicy: "deny-all",
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      stop: stopSpy,
    });
    let policyCalls = 0;
    const originalSetPolicy = sandbox.session.setNetworkPolicy;
    sandbox.session.setNetworkPolicy = async (policy, options) => {
      policyCalls += 1;
      if (policyCalls === 2) {
        throw new Error("firewall unreachable");
      }
      await originalSetPolicy(policy, options);
    };
    const adapter = withState(
      getAdapter(
        githubChannel({
          credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
          progress: { reactions: false },
        }),
      ),
      {
        baseRef: "main",
        baseSha: "b".repeat(40),
        conversationKind: "pull_request",
        defaultBranch: "main",
        headRef: "feature",
        headSha,
        installationId: 55,
        issueNumber: 7,
        owner: "vercel",
        pullRequestNumber: 7,
        repo: "eve",
        repositoryId: 123,
      },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    await expect(
      contextStorage.run(createAlsContext(sandbox), () =>
        adapter["turn.started"]!(
          makeEvent("turn.started", {
            cause: { policy: "system" },
            sequence: 0,
            turnId: "t-revoke-fail",
          }),
          ctx,
        ),
      ),
    ).rejects.toThrow(GitHubCredentialRevocationError);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "GitHub credential revocation failed — stopping sandbox",
      }),
    );
  });

  it("turn.started swallows ordinary checkout failures without stopping the sandbox", async () => {
    const logs = captureLogRecords();
    const headSha = "e".repeat(40);
    const stopSpy = vi.fn().mockResolvedValue(undefined);
    const sandbox = mockSandbox({
      networkPolicy: "deny-all",
      run(options) {
        if (options.command.includes("git fetch")) {
          return { exitCode: 128, stderr: "fetch failed", stdout: "" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      stop: stopSpy,
    });
    const adapter = withState(
      getAdapter(
        githubChannel({
          credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
          progress: { reactions: false },
        }),
      ),
      {
        conversationKind: "issue",
        defaultBranch: "main",
        headSha,
        installationId: 55,
        issueNumber: 7,
        owner: "vercel",
        pullRequestNumber: null,
        repo: "eve",
        repositoryId: 123,
      },
    );
    const ctx = buildAdapterContext(adapter, stubAccessor());

    await expect(
      callEvent(
        adapter,
        makeEvent("turn.started", {
          cause: { policy: "system" },
          sequence: 0,
          turnId: "t-fetch-fail",
        }),
        ctx,
        sandbox,
      ),
    ).resolves.toBeUndefined();
    expect(stopSpy).not.toHaveBeenCalled();
    expect(sandbox.networkPolicyUpdates.at(-1)).toBe("deny-all");
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "GitHub checkout failed — swallowed",
      }),
    );
  });

  it("receive authenticates private repository lookups with a configured installationToken when installationId is omitted", async () => {
    const installationToken = vi.fn().mockResolvedValue("ghs_connect");
    const fetchMock = vi.fn(async (_input: Request | URL | string, init?: RequestInit) => {
      const authHeader = new Headers(init?.headers).get("authorization");
      if (authHeader !== "Bearer ghs_connect") {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(JSON.stringify({ default_branch: "main", id: 987 }));
    });
    const channel = asCompiled<GitHubChannelState>(
      githubChannel({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials: { installationToken },
      }),
    );
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await channel.receive!(
      {
        auth: null,
        message: "Post this week's triage summary.",
        target: { issueNumber: 42, owner: "acme", repo: "private-web" },
      },
      mockChannelContext(send),
    );

    expect(installationToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://github.test/repos/acme/private-web");
    expect(send).toHaveBeenCalledWith(
      "repo:987:issue:42",
      expect.objectContaining({
        message: "Post this week's triage summary.",
        state: expect.objectContaining({
          conversationKind: "issue",
          installationId: null,
          issueNumber: 42,
          owner: "acme",
          repo: "private-web",
          repositoryId: 987,
        }),
      }),
    );
  });

  it("preserves private repository visibility on rebuilt context and defaults to false when unknown", () => {
    const adapter = getAdapter(githubChannel({ credentials: { installationToken: "ghs_test" } }));

    const privateContext = buildAdapterContext(
      withState(adapter, {
        installationId: 7,
        issueNumber: 12,
        owner: "acme",
        repo: "secret-repo",
        repositoryId: 101,
        repositoryPrivate: true,
      }),
      {} as never,
    ) as GitHubChannelContext;
    expect(privateContext.repository.private).toBe(true);
    expect(privateContext.github.repository.private).toBe(true);

    const unknownContext = buildAdapterContext(
      withState(adapter, {
        installationId: 7,
        issueNumber: 12,
        owner: "acme",
        repo: "legacy-repo",
        repositoryId: 102,
      }),
      {} as never,
    ) as GitHubChannelContext;
    expect(unknownContext.repository.private).toBe(false);
  });
});
