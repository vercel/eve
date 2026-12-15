import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChannelFrom } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { setSlackSessionStatus } from "#channels/slack/session-status.js";
import {
  slackChannel,
  type SlackChannelState,
  type SlackStopContext,
  type SlackStopEvent,
} from "#channels/slack/slackChannel.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { captureLogRecords } from "#testing/log-records.js";
import {
  mockChannelContext,
  type ObservedChannelDelivery,
} from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";

const SIGNING_SECRET = "slack-stop-test-secret";

function buildSignedRequest(body: string): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  return new Request("https://agent.example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    method: "POST",
  });
}

function buildStopBody(
  event: Record<string, unknown>,
  options: { readonly eventId?: string; readonly installationTeamId?: string } = {},
): string {
  return JSON.stringify({
    api_app_id: "A01",
    authorizations: [
      {
        is_bot: true,
        team_id: options.installationTeamId ?? "T01",
        user_id: "U_BOT",
      },
    ],
    event: {
      type: "agent_session_stopped",
      ...event,
    },
    event_id: options.eventId ?? `Ev_${Math.random().toString(36).slice(2)}`,
    event_time: 1_783_536_983,
    team_id: "T01",
    type: "event_callback",
  });
}

async function firePost(
  channel: unknown,
  request: Request,
  options: { readonly cancelBehavior?: "applied" | "ignored" | "not-active" } = {},
) {
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected POST route");
  const send = vi.fn().mockResolvedValue({ deliveryId: "d1", sessionId: "s1" });
  const cancel = vi.fn().mockImplementation(async () => {
    if (options.cancelBehavior === "not-active") {
      throw new SessionNotActiveError();
    }
    return {
      deliveryId: "d1",
      result: async () => ({
        outcome: options.cancelBehavior === "ignored" ? "ignored" : "applied",
      }),
      sessionId: "s1",
    };
  });
  const baseFrom = mockChannelContext<SlackChannelState>(
    send as (address: string, input: ObservedChannelDelivery<SlackChannelState>) => unknown,
  ).from;
  const from: ChannelFrom<SlackChannelState> = (address) => ({
    ...baseFrom(address),
    cancel: (args) => cancel(address, args) as never,
  });
  const waitUntil = vi.fn();
  const response = await post.handler(request, {
    ...mockAgentRouteArgs(),
    attachSession: vi.fn() as never,
    from,
    params: {},
    requestIp: null,
    resolveSession: async () => undefined,
    to: vi.fn() as never,
    waitUntil,
  });
  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }
  return { cancel, response, send };
}

function recordedSlackCalls(fetchMock: ReturnType<typeof vi.fn>, method: string) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith(`/${method}`))
    .map(([, init]) => {
      const requestInit = init as RequestInit | undefined;
      const contentType = requestInit?.headers
        ? new Headers(requestInit.headers).get("content-type")
        : null;
      return decodeSlackApiBody(requestInit?.body, contentType);
    });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("slackChannel agent_session_stopped", () => {
  it("cancels an ordinary thread turn with the stopping user's auth even when onEvent is configured", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const onEvent = vi.fn();
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onEvent,
    });
    const body = buildStopBody({
      channel: "C_THREAD",
      event_ts: "1783536983.783769",
      streaming_message_ts: ["1782234987.693923"],
      thread_ts: "1782234671.392669",
      user: "U_ALICE",
    });

    const { cancel, response } = await firePost(channel, buildSignedRequest(body));

    expect(response.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("C_THREAD:1782234671.392669", {
      auth: {
        attributes: {
          author_type: "user",
          channel_id: "C_THREAD",
          team_id: "T01",
          thread_ts: "1782234671.392669",
          user_id: "U_ALICE",
        },
        authenticator: "slack-webhook",
        issuer: "slack:T01",
        principalId: "slack:T01:U_ALICE",
        principalType: "user",
      },
    });
    expect(onEvent).not.toHaveBeenCalled();
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
  });

  it.each(["ignored", "not-active"] as const)(
    "clears Slack session and typing status when stop finds no active turn (%s)",
    async (cancelBehavior) => {
      const fetchMock = vi.fn(async () => Response.json({ ok: true }));
      vi.stubGlobal("fetch", fetchMock);
      const channel = slackChannel({
        credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      });
      const body = buildStopBody({
        channel: "D_STALE",
        thread_ts: "1782234671.392669",
        user: "U_ALICE",
      });

      await firePost(channel, buildSignedRequest(body), { cancelBehavior });

      expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([
        {
          channel_id: "D_STALE",
          status: "active",
          thread_ts: "1782234671.392669",
        },
      ]);
      expect(recordedSlackCalls(fetchMock, "assistant.threads.setStatus")).toEqual([
        {
          channel_id: "D_STALE",
          status: "",
          thread_ts: "1782234671.392669",
        },
      ]);
    },
  );

  it("deduplicates redelivered agent_session_stopped webhooks by event_id", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
    });
    const body = buildStopBody(
      {
        channel: "C_DEDUP",
        thread_ts: "1782234671.392669",
        user: "U_ALICE",
      },
      { eventId: "Ev_STOP_DEDUP" },
    );

    const first = await firePost(channel, buildSignedRequest(body));
    const second = await firePost(channel, buildSignedRequest(body));

    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(second.cancel).not.toHaveBeenCalled();
  });

  it("passes decoded event and context to onStop and forwards returned auth to cancel", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    let receivedCtx: SlackStopContext | undefined;
    let receivedEvent: SlackStopEvent | undefined;
    const customAuth = {
      attributes: { role: "admin" },
      authenticator: "custom",
      issuer: "acme",
      principalId: "acme:alice",
      principalType: "user" as const,
    };
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onStop(ctx, event) {
        receivedCtx = ctx;
        receivedEvent = event;
        return { auth: customAuth };
      },
    });
    const body = buildStopBody(
      {
        channel: "C_HOOK",
        event_ts: "1783536983.783769",
        streaming_message_ts: ["1782234987.693923"],
        thread_ts: "1782234671.392669",
        user: "U_ALICE",
      },
      { installationTeamId: "T_INSTALL" },
    );

    const { cancel } = await firePost(channel, buildSignedRequest(body));

    expect(receivedEvent).toMatchObject({
      channelId: "C_HOOK",
      eventTs: "1783536983.783769",
      installationTeamId: "T_INSTALL",
      streamingMessageTs: ["1782234987.693923"],
      teamId: "T01",
      threadTs: "1782234671.392669",
      userId: "U_ALICE",
    });
    expect(receivedCtx?.defaultAuth?.principalId).toBe("slack:T_INSTALL:U_ALICE");
    expect(receivedCtx?.slack.channelId).toBe("C_HOOK");
    expect(receivedCtx?.slack.threadTs).toBe("1782234671.392669");
    expect(receivedCtx?.slack.codeChannel).toBe(false);
    expect(cancel).toHaveBeenCalledWith("C_HOOK:1782234671.392669", { auth: customAuth });
  });

  it("leaves the turn running and skips status writes when onStop rejects or throws", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const rejected = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onStop: () => null,
    });
    const throwing = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onStop: () => {
        throw new Error("auth check down");
      },
    });
    const body = buildStopBody({
      channel: "C_REJECT",
      thread_ts: "1782234671.392669",
      user: "U_STRANGER",
    });

    const { records } = captureLogRecords();
    const first = await firePost(rejected, buildSignedRequest(body));
    const second = await firePost(throwing, buildSignedRequest(body));

    expect(first.cancel).not.toHaveBeenCalled();
    expect(second.cancel).not.toHaveBeenCalled();
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
    expect(recordedSlackCalls(fetchMock, "assistant.threads.setStatus")).toEqual([]);
    expect(records.some((entry) => entry.message.includes("onStop handler failed"))).toBe(true);
  });
});

describe("setSlackSessionStatus", () => {
  it("warns once per workspace when Slack reports missing_agent_session_stopped_event_subscription", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      warning: "missing_agent_session_stopped_event_subscription",
    }));
    const { records } = captureLogRecords();

    await expect(
      setSlackSessionStatus(request, { channelId: "C01", threadTs: "1.0" }, "processing", {
        teamId: "T_WARN_ONCE",
      }),
    ).resolves.toBe("ok");
    await expect(
      setSlackSessionStatus(request, { channelId: "C02", threadTs: "2.0" }, "processing", {
        teamId: "T_WARN_ONCE",
      }),
    ).resolves.toBe("ok");

    const warnings = records.filter((entry) =>
      entry.message.includes("not subscribed to agent_session_stopped"),
    );
    expect(warnings).toHaveLength(1);
  });

  it("returns unsupported without warning when a plain Slack app rejects agents.sessions.setStatus", async () => {
    const request = vi.fn(async () => ({ error: "not_authorized", ok: false }));
    const { records } = captureLogRecords();

    await expect(
      setSlackSessionStatus(request, { channelId: "C01", threadTs: "1.0" }, "processing"),
    ).resolves.toBe("unsupported");

    expect(records.filter((entry) => entry.level === "warn" || entry.level === "error")).toEqual(
      [],
    );
  });

  it("clears Agent Session status to active when a message hook drops an acknowledged mention", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onAppMention: () => null,
    });
    const body = JSON.stringify({
      api_app_id: "A01",
      authorizations: [{ is_bot: true, team_id: "T01", user_id: "U_BOT" }],
      event: {
        channel: "C_DROP",
        channel_type: "channel",
        event_ts: "1700000000.000001",
        text: "<@U_BOT> ignore me",
        ts: "1700000000.000001",
        type: "app_mention",
        user: "U_ALICE",
      },
      event_id: "Ev_DROP",
      team_id: "T01",
      type: "event_callback",
    });

    await firePost(channel, buildSignedRequest(body));

    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([
      { channel_id: "C_DROP", status: "processing", thread_ts: "1700000000.000001" },
      { channel_id: "C_DROP", status: "active", thread_ts: "1700000000.000001" },
    ]);
  });

  it("clears Agent Session status on settle when a deferred mention ends quietly without replying", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onAppMention: () => ({ auth: null, status: "deferred" }),
    });
    const body = JSON.stringify({
      api_app_id: "A01",
      authorizations: [{ is_bot: true, team_id: "T01", user_id: "U_BOT" }],
      event: {
        channel: "C_DEF",
        channel_type: "channel",
        event_ts: "1700000000.000001",
        text: "<@U_BOT> maybe quiet",
        ts: "1700000000.000001",
        type: "app_mention",
        user: "U_ALICE",
      },
      event_id: "Ev_DEF",
      team_id: "T01",
      type: "event_callback",
    });

    const { send } = await firePost(channel, buildSignedRequest(body));
    const [, delivery] = send.mock.calls[0]! as [
      string,
      ObservedChannelDelivery<SlackChannelState>,
    ];
    const harness = slackRenderingHarness(channel, {
      channelId: "C_DEF",
      teamId: "T01",
      threadTs: "1700000000.000001",
    });
    await harness.deliver(delivery);
    await harness.step("turn");
    await harness.step("model");
    await harness.step("no_reply");
    await harness.step("end");

    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([
      { channel_id: "C_DEF", status: "processing", thread_ts: "1700000000.000001" },
      { channel_id: "C_DEF", status: "active", thread_ts: "1700000000.000001" },
    ]);
  });
});
