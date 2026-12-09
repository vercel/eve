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
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";
import { mockSandbox, type MockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { defaultGitHubAuth } from "#public/channels/github/defaults.js";
import { githubChannel } from "#public/channels/github/githubChannel.js";
import { type GitHubChannelState } from "#public/channels/github/state.js";
import { signGitHubWebhookBody } from "#public/channels/github/verify.js";
import { captureLogRecords } from "#internal/testing/log-records.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";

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

function makeEvent<T extends SessionEvent["type"]>(type: T, data: unknown): SessionEvent {
  return { data, type } as SessionEvent;
}

function signedRequest(
  event: string,
  payload: Record<string, unknown>,
  deliveryId = "delivery-1",
): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/eve/v1/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": deliveryId,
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
  routeArgs: {
    readonly experimental?: ReturnType<typeof mockAgentRouteArgs>["experimental"];
    readonly resolveSession?: () => Promise<undefined>;
  } = {},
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
    ...routeArgs,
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

  describe("status webhooks", () => {
    const headSha = "d".repeat(40);
    const commitPullsUrl = `https://github.test/repos/vercel/eve/commits/${headSha}/pulls`;
    const statusPayload = basePayload({
      branches: [{ commit: { sha: headSha }, name: "feature", protected: false }],
      commit: { sha: headSha },
      context: "Vercel",
      description: "Deployment has completed",
      id: 9001,
      sha: headSha,
      state: "success",
      target_url: "https://vercel.test/deployments/1",
    });

    function statusFetch(commitPulls: () => Response) {
      const prContext = prContextFetch();
      return vi.fn((input: Request | URL | string): Promise<Response> =>
        String(input) === commitPullsUrl ? Promise.resolve(commitPulls()) : prContext(input),
      );
    }

    function statusChannel(
      fetchMock: ReturnType<typeof statusFetch>,
      hook?: (conversation: unknown, status: unknown) => void,
    ) {
      return githubChannel({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
        ...(hook !== undefined && {
          onStatus(ctx, status) {
            hook(ctx.conversation, status);
            return { auth: defaultGitHubAuth(ctx) };
          },
        }),
      });
    }

    it("dispatches opt-in onStatus hooks on the first open pull request of the commit", async () => {
      const fetchMock = statusFetch(
        () =>
          new Response(
            JSON.stringify([
              { number: 5, state: "closed" },
              { number: 7, state: "open" },
              { number: 9, state: "open" },
            ]),
          ),
      );
      const hook = vi.fn();

      const { send } = await firePost(
        statusChannel(fetchMock, hook),
        signedRequest("status", statusPayload),
      );

      expect(fetchMock.mock.calls[0]?.[0]).toBe(commitPullsUrl);
      expect(hook).toHaveBeenCalledWith(
        { issueNumber: null, kind: "pull_request", pullRequestNumber: 7 },
        expect.objectContaining({
          context: "Vercel",
          description: "Deployment has completed",
          headSha,
          pullRequests: [7, 9],
          state: "success",
          statusId: 9001,
          targetUrl: "https://vercel.test/deployments/1",
        }),
      );
      expect(send).toHaveBeenCalledTimes(1);
      const [continuationToken, input] = send.mock.calls[0]!;
      expect(input.message).toContain("Commit status success: Vercel (Deployment has completed)");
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

    it.each([
      {
        lookupFailures: 1,
        name: "fails",
        response: () => new Response("{}", { status: 500 }),
      },
      {
        lookupFailures: 0,
        name: "finds only a merged pull request",
        response: () => new Response(JSON.stringify([{ number: 5, state: "closed" }])),
      },
    ])(
      "invokes onStatus with no pull requests when the lookup $name",
      async ({ lookupFailures, response }) => {
        const logs = captureLogRecords();
        const hook = vi.fn();

        const { send } = await firePost(
          statusChannel(statusFetch(response), hook),
          signedRequest("status", statusPayload),
        );

        expect(hook).toHaveBeenCalledWith(
          { issueNumber: null, kind: "pull_request", pullRequestNumber: null },
          expect.objectContaining({ headSha, pullRequests: [] }),
        );
        expect(send).not.toHaveBeenCalled();
        expect(logs.records).toContainEqual(
          expect.objectContaining({
            level: "warn",
            message: "GitHub CI event cannot dispatch without an associated pull request",
          }),
        );
        expect(
          logs.records.filter(
            (record) =>
              record.message === "GitHub commit status pull-request lookup failed — swallowed",
          ),
        ).toHaveLength(lookupFailures);
      },
    );

    it("ignores status webhooks without calling GitHub when onStatus is absent", async () => {
      const fetchMock = statusFetch(
        () => new Response(JSON.stringify([{ number: 7, state: "open" }])),
      );

      const { response, send } = await firePost(
        statusChannel(fetchMock),
        signedRequest("status", statusPayload),
      );

      expect(await response.json()).toEqual({ ignored: true, ok: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe("onEvent", () => {
    const editedComment = basePayload({
      action: "edited",
      comment: { body: "@testbot please retry", id: 10, user: { id: 1, login: "octocat" } },
      issue: { number: 5 },
    });
    const mergeGroup = {
      action: "checks_requested",
      installation: { id: 55 },
      merge_group: { head_sha: "e".repeat(40) },
      repository: {
        full_name: "vercel/eve",
        id: 123,
        name: "eve",
        owner: { login: "vercel" },
      },
      sender: { id: 1, login: "octocat", type: "User" },
    };

    it("receives edited comments that no typed hook claims", async () => {
      const onEvent = vi.fn();
      const channel = githubChannel({ credentials: { webhookSecret: SECRET }, onEvent });

      const { response, send } = await firePost(
        channel,
        signedRequest("issue_comment", editedComment),
      );

      expect(await response.json()).toEqual({ ok: true });
      expect(onEvent).toHaveBeenCalledTimes(1);
      const [ctx, event] = onEvent.mock.calls[0]!;
      expect(event).toEqual({ action: "edited", name: "issue_comment", payload: editedComment });
      expect(ctx.delivery).toMatchObject({ event: "issue_comment", id: "delivery-1" });
      expect(ctx.repository).toMatchObject({ fullName: "vercel/eve" });
      expect(ctx.installationId).toBe(55);
      expect(send).not.toHaveBeenCalled();
    });

    it("leaves created comments to onComment and never calls onEvent for them", async () => {
      const onEvent = vi.fn();
      const onComment = vi.fn(() => null);
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        onComment,
        onEvent,
      });

      await firePost(
        channel,
        signedRequest("issue_comment", { ...editedComment, action: "created" }),
      );

      expect(onComment).toHaveBeenCalledTimes(1);
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("never calls onEvent for ping", async () => {
      const onEvent = vi.fn();
      const channel = githubChannel({ credentials: { webhookSecret: SECRET }, onEvent });

      const { response } = await firePost(channel, signedRequest("ping", basePayload({})));

      expect(response.status).toBe(200);
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("receives issues events when onIssue is unset and defers to onIssue when set", async () => {
      const onEvent = vi.fn();
      const payload = basePayload({ action: "opened", issue: { number: 5, title: "Bug" } });

      await firePost(
        githubChannel({ credentials: { webhookSecret: SECRET }, onEvent }),
        signedRequest("issues", payload),
      );
      expect(onEvent).toHaveBeenCalledTimes(1);

      onEvent.mockClear();
      await firePost(
        githubChannel({ credentials: { webhookSecret: SECRET }, onEvent, onIssue: () => null }),
        signedRequest("issues", payload),
      );
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("receives status webhooks only when onStatus is unset", async () => {
      const onEvent = vi.fn();
      const payload = basePayload({
        context: "ci",
        id: 1,
        sha: "f".repeat(40),
        state: "success",
      });

      await firePost(
        githubChannel({ credentials: { webhookSecret: SECRET }, onEvent }),
        signedRequest("status", payload),
      );

      expect(onEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: null, name: "status" }),
      );
    });

    it("hands events without a typed shape and organization webhooks to onEvent", async () => {
      const onEvent = vi.fn();
      const channel = githubChannel({ credentials: { webhookSecret: SECRET }, onEvent });

      await firePost(channel, signedRequest("merge_group", mergeGroup));
      await firePost(
        channel,
        signedRequest(
          "organization",
          { action: "member_added", installation: { id: 55 }, organization: { login: "vercel" } },
          "delivery-org",
        ),
      );

      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(onEvent.mock.calls[0]![1]).toMatchObject({
        action: "checks_requested",
        name: "merge_group",
      });
      const [orgCtx, orgEvent] = onEvent.mock.calls[1]!;
      expect(orgEvent).toMatchObject({ action: "member_added", name: "organization" });
      expect(orgCtx.repository).toBeNull();
      expect(orgCtx.sender).toBeNull();
      expect(orgCtx.github.installationId).toBe(55);
    });

    it("ignores unclaimed events when onEvent is unset", async () => {
      const channel = githubChannel({ credentials: { webhookSecret: SECRET } });

      const { response } = await firePost(channel, signedRequest("merge_group", mergeGroup));

      expect(await response.json()).toEqual({ ignored: true, ok: true });
    });

    it("runs the handler once when GitHub redelivers the same delivery id", async () => {
      const onEvent = vi.fn();
      const channel = githubChannel({ credentials: { webhookSecret: SECRET }, onEvent });

      await firePost(channel, signedRequest("merge_group", mergeGroup, "delivery-redelivered"));
      const { response } = await firePost(
        channel,
        signedRequest("merge_group", mergeGroup, "delivery-redelivered"),
      );
      await firePost(channel, signedRequest("merge_group", mergeGroup, "delivery-other"));

      expect(await response.json()).toEqual({ ok: true });
      expect(onEvent).toHaveBeenCalledTimes(2);
    });

    it("does not dedupe deliveries whose id eve had to infer", async () => {
      const onEvent = vi.fn();
      const channel = githubChannel({ credentials: { webhookSecret: SECRET }, onEvent });

      await firePost(channel, signedRequestWithoutGitHubHeaders(editedComment));
      await firePost(channel, signedRequestWithoutGitHubHeaders(editedComment));

      expect(onEvent).toHaveBeenCalledTimes(2);
    });

    it("sends a turn to an explicit target with the delivery's idempotency key", async () => {
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        async onEvent(ctx) {
          await ctx.send("merge queue checks started", {
            auth: null,
            idempotencyKey: ctx.idempotencyKey,
            target: {
              installationId: ctx.installationId,
              owner: "vercel",
              pullRequestNumber: 7,
              repo: "eve",
              repositoryId: 123,
            },
          });
        },
      });

      const { send } = await firePost(channel, signedRequest("merge_group", mergeGroup));

      expect(send).toHaveBeenCalledTimes(1);
      const [continuationToken, input] = send.mock.calls[0]!;
      expect(continuationToken).toBe("repo:123:pull:7");
      expect(input).toMatchObject({
        idempotencyKey: "eve:github:delivery-1",
        message: "merge queue checks started",
        state: { conversationKind: "pull_request", owner: "vercel", pullRequestNumber: 7 },
      });
    });

    describe("handler operations", () => {
      const target = {
        installationId: 55,
        owner: "vercel",
        pullRequestNumber: 7,
        repo: "eve",
        repositoryId: 123,
      };

      it("exposes no idempotency key when eve inferred the delivery id", async () => {
        const keys: unknown[] = [];
        const channel = githubChannel({
          credentials: { webhookSecret: SECRET },
          onEvent: (ctx) => {
            keys.push(ctx.idempotencyKey);
          },
        });

        await firePost(channel, signedRequestWithoutGitHubHeaders(editedComment));
        await firePost(channel, signedRequest("issue_comment", editedComment, "x".repeat(300)));

        expect(keys[0]).toBeUndefined();
        expect(typeof keys[1]).toBe("string");
        expect((keys[1] as string).length).toBeLessThanOrEqual(256);
        expect(keys[1]).toMatch(/^eve:github:/);
      });

      it("routes respond, cancel, compact, clear, end, and resolveSession to the target's session", async () => {
        const results: Record<string, unknown> = {};
        const channel = githubChannel({
          credentials: { webhookSecret: SECRET },
          async onEvent(ctx) {
            results.respond = await ctx.respond([{ interactionId: "i1", optionId: "yes" }], {
              auth: null,
              target,
            });
            results.cancel = await ctx.cancel({ target });
            results.compact = await ctx.compact({ target });
            results.clear = await ctx.clear({ target });
            results.end = await ctx.end({ reason: "done", target });
            results.resolveSession = await ctx.resolveSession({ target });
          },
        });

        const { send } = await firePost(channel, signedRequest("merge_group", mergeGroup));

        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]![0]).toBe("repo:123:pull:7");
        expect(send.mock.calls[0]![1]).toMatchObject({
          answers: [{ interactionId: "i1", optionId: "yes" }],
        });
        expect(results).toMatchObject({
          cancel: { status: "no_active_turn" },
          clear: { status: "no_active_session" },
          compact: { status: "no_active_session" },
          end: { status: "no_active_session" },
        });
        expect(results.resolveSession).toBeUndefined();
        expect(Object.keys(results)).toHaveLength(6);
      });

      it("waits for waitUntil tasks before the delivery settles", async () => {
        let finished = false;
        const channel = githubChannel({
          credentials: { webhookSecret: SECRET },
          onEvent(ctx) {
            ctx.waitUntil(
              new Promise<void>((resolve) =>
                setTimeout(() => {
                  finished = true;
                  resolve();
                }, 10),
              ),
            );
          },
        });

        await firePost(channel, signedRequest("merge_group", mergeGroup));

        expect(finished).toBe(true);
      });

      it("forwards session send options and keeps an explicit auth principal", async () => {
        const auth = {
          attributes: {},
          authenticator: "github",
          issuer: "github",
          principalId: "octocat",
          principalType: "user",
        };
        const channel = githubChannel({
          credentials: { webhookSecret: SECRET },
          async onEvent(ctx) {
            await ctx.send("hello", {
              auth,
              idempotencyKey: ctx.idempotencyKey,
              target,
              turnPolicy: { onConflict: "queue" } as never,
            });
          },
        });

        const { send } = await firePost(channel, signedRequest("merge_group", mergeGroup));

        expect(send.mock.calls[0]![1]).toMatchObject({
          auth,
          idempotencyKey: "eve:github:delivery-1",
          message: "hello",
        });
      });

      it("rejects an invalid target or empty idempotency key before any API call or initial message", async () => {
        const fetchMock = vi.fn(() => Promise.resolve(new Response("{}")));
        const errors: string[] = [];
        const attempt = async (run: () => Promise<unknown>) => {
          try {
            await run();
            errors.push("no error");
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        };
        const channel = githubChannel({
          api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
          credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
          async onEvent(ctx) {
            await attempt(() =>
              ctx.send("x", { auth: null, target: { owner: "vercel", repo: "eve" } }),
            );
            await attempt(() =>
              ctx.send("x", {
                auth: null,
                target: { ...target, initialMessage: "hi", issueNumber: 7 },
              }),
            );
            await attempt(() =>
              ctx.send("x", {
                auth: null,
                idempotencyKey: "",
                target: { ...target, initialMessage: "hi" },
              }),
            );
          },
        });

        const { send } = await firePost(channel, signedRequest("merge_group", mergeGroup));

        expect(errors).toHaveLength(3);
        expect(errors[0]).toMatch(/exactly one of issueNumber or pullRequestNumber/);
        expect(errors[1]).toMatch(/exactly one of issueNumber or pullRequestNumber/);
        expect(errors[2]).toMatch(/idempotencyKey/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      });

      it("rejects an empty idempotency key in receive() before any API call or initial message", async () => {
        const fetchMock = vi.fn(() => Promise.resolve(new Response("{}")));
        const channel = asCompiled<GitHubChannelState>(
          githubChannel({
            api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
            credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
          }),
        );
        const send = vi.fn().mockResolvedValue({ id: "s1" });

        await expect(
          channel.receive!(
            {
              auth: null,
              idempotencyKey: "",
              message: "hi",
              target: { ...target, initialMessage: "hello" },
            } as never,
            { from: mockChannelContext(send).from } as never,
          ),
        ).rejects.toThrow(/idempotencyKey/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      });
    });

    it("sends status webhooks to onStatus only when both onStatus and onEvent are set", async () => {
      const onStatus = vi.fn(() => null);
      const onEvent = vi.fn();
      const channel = githubChannel({
        api: {
          apiBaseUrl: "https://github.test",
          fetch: () => Promise.resolve(new Response("[]")),
        },
        credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
        onEvent,
        onStatus,
      });

      await firePost(
        channel,
        signedRequest(
          "status",
          basePayload({ context: "ci", id: 1, sha: "f".repeat(40), state: "success" }),
        ),
      );

      expect(onStatus).toHaveBeenCalledTimes(1);
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("sends edited pull request review comments to onEvent and created ones to onComment", async () => {
      const onEvent = vi.fn();
      const onComment = vi.fn(() => null);
      const review = basePayload({
        action: "edited",
        comment: { body: "@testbot look", id: 11, user: { id: 1, login: "octocat" } },
        pull_request: { number: 7 },
      });
      const channel = githubChannel({
        botName: "testbot",
        credentials: { webhookSecret: SECRET },
        onComment,
        onEvent,
      });

      await firePost(channel, signedRequest("pull_request_review_comment", review));
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0]![1]).toMatchObject({
        action: "edited",
        name: "pull_request_review_comment",
      });
      expect(onComment).not.toHaveBeenCalled();

      onEvent.mockClear();
      await firePost(
        channel,
        signedRequest(
          "pull_request_review_comment",
          { ...review, action: "created" },
          "delivery-2",
        ),
      );
      expect(onEvent).not.toHaveBeenCalled();
      expect(onComment).toHaveBeenCalledTimes(1);
    });

    it("answers 503 and skips onEvent when subscription delivery throws", async () => {
      const logs = captureLogRecords();
      const onEvent = vi.fn();
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        experimental: {
          subscriptions: { events: ["issue_comment"], onEvent: () => null },
        },
        onEvent,
      });

      const { response } = await firePost(channel, signedRequest("issue_comment", editedComment), {
        experimental: {
          subscriptions: {
            emit: async () => {
              throw new Error("emit failed");
            },
          },
        },
      });

      expect(response.status).toBe(503);
      expect(onEvent).not.toHaveBeenCalled();
      expect(logs.records).toContainEqual(
        expect.objectContaining({ level: "error", message: "GitHub subscription delivery failed" }),
      );
    });

    it("logs a throwing handler and still acknowledges the webhook", async () => {
      const logs = captureLogRecords();
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        onEvent() {
          throw new Error("boom");
        },
      });

      const { response } = await firePost(channel, signedRequest("merge_group", mergeGroup));

      expect(response.status).toBe(200);
      expect(logs.records).toContainEqual(
        expect.objectContaining({ level: "error", message: "GitHub event handler failed" }),
      );
    });

    it("lets the handler call the GitHub API for the installation", async () => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: 1 }))));
      const channel = githubChannel({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials: { installationToken: "ghs_test", webhookSecret: SECRET },
        async onEvent(ctx) {
          await ctx.github.request({ method: "POST", path: "/repos/vercel/eve/issues/5/comments" });
        },
      });

      await firePost(channel, signedRequest("merge_group", mergeGroup));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(
        "https://github.test/repos/vercel/eve/issues/5/comments",
      );
    });
  });

  describe("retry deduplication", () => {
    it("gives typed hook turns an idempotency key derived from the delivery id", async () => {
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        onIssue: (ctx) => ({ auth: defaultGitHubAuth(ctx) }),
      });

      const { send } = await firePost(
        channel,
        signedRequest(
          "issues",
          basePayload({ action: "opened", issue: { number: 5, title: "Bug" } }),
          "delivery-typed",
        ),
      );

      expect(send.mock.calls[0]![1]).toMatchObject({ idempotencyKey: "eve:github:delivery-typed" });
    });

    it("hashes a delivery id that is too long for an idempotency key", async () => {
      const channel = githubChannel({
        credentials: { webhookSecret: SECRET },
        onIssue: (ctx) => ({ auth: defaultGitHubAuth(ctx) }),
      });

      const { send } = await firePost(
        channel,
        signedRequest(
          "issues",
          basePayload({ action: "opened", issue: { number: 5, title: "Bug" } }),
          "d".repeat(300),
        ),
      );

      const key = send.mock.calls[0]![1].idempotencyKey as string;
      expect(key.startsWith("eve:github:")).toBe(true);
      expect(key.length).toBeLessThan(200);
    });

    it("sends no idempotency key when eve inferred the delivery id", async () => {
      const channel = githubChannel({
        botName: "testbot",
        credentials: { webhookSecret: SECRET },
        onComment: (ctx) => ({ auth: defaultGitHubAuth(ctx) }),
      });

      const { send } = await firePost(
        channel,
        signedRequestWithoutGitHubHeaders(
          basePayload({
            action: "created",
            comment: { body: "@testbot hi", id: 10, user: { id: 1, login: "octocat" } },
            issue: { number: 5 },
          }),
        ),
      );

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![1].idempotencyKey).toBeUndefined();
    });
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
});
