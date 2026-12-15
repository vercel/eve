import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChannelFrom } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import type { Session } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { setSlackSessionStatus } from "#channels/slack/session-status.js";
import {
  slackChannel,
  type SlackChannelState,
  type SlackStopContext,
  type SlackStopEvent,
} from "#channels/slack/slackChannel.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";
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

function buildEventBody(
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
    event,
    event_id: options.eventId ?? `Ev_${Math.random().toString(36).slice(2)}`,
    event_time: 1_783_536_983,
    team_id: "T01",
    type: "event_callback",
  });
}

interface MockSessionHandle {
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly session: Session;
}

function mockSessionWithEvents(
  events: () => readonly Record<string, unknown>[],
  options: {
    readonly cancelBehavior?: "applied" | "ignored" | "not-active";
    readonly id?: string;
    readonly streamError?: Error;
  } = {},
): MockSessionHandle {
  const id = options.id ?? "s1";
  const cancel = vi.fn().mockImplementation(async () => {
    if (options.cancelBehavior === "not-active") {
      throw new SessionNotActiveError();
    }
    return {
      deliveryId: "d1",
      result: async () => ({
        outcome: options.cancelBehavior === "ignored" ? "ignored" : "applied",
      }),
      sessionId: id,
    };
  });
  const session = {
    cancel,
    id,
    stream(streamOptions?: { readonly startIndex?: number }) {
      const startIndex = streamOptions?.startIndex ?? 0;
      const snapshot = events();
      return {
        async *[Symbol.asyncIterator]() {
          if (options.streamError !== undefined) throw options.streamError;
          for (const event of snapshot) {
            const line =
              (event.meta as { readonly position?: { readonly line?: number } } | undefined)
                ?.position?.line ?? 0;
            if (line >= startIndex) yield event;
          }
        },
      };
    },
  } as never;
  return { cancel, session };
}

function turnEvents(
  turns: readonly {
    readonly deliveryId: string;
    readonly ownerPrincipalId?: string;
    readonly settled?: boolean;
    readonly turnId: string;
  }[],
  queuedDeliveries: readonly { readonly deliveryId: string; readonly principalId?: string }[] = [],
): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [
    {
      data: { runtime: { name: "test" } },
      meta: { at: "2026-12-15T00:00:00.000Z", position: { index: 0, line: 0 } },
      type: "session.started",
    },
  ];
  let line = 1;
  for (const turn of turns) {
    records.push({
      data: {
        deliveryId: turn.deliveryId,
        ...(turn.ownerPrincipalId !== undefined && {
          principal: { id: turn.ownerPrincipalId, type: "user" },
        }),
      },
      meta: { at: "2026-12-15T00:00:01.000Z", position: { index: 0, line: line++ } },
      type: "delivery.admitted",
    });
    records.push({
      data: { deliveryId: turn.deliveryId, turnId: turn.turnId },
      meta: { at: "2026-12-15T00:00:01.500Z", position: { index: 0, line: line++ } },
      type: "delivery.consumed",
    });
    records.push({
      data: { cause: { deliveryId: turn.deliveryId }, follows: null, turnId: turn.turnId },
      meta: { at: "2026-12-15T00:00:02.000Z", position: { index: 0, line: line++ } },
      type: "turn.started",
    });
    if (turn.settled === true) {
      records.push({
        data: { outcome: "completed", turnId: turn.turnId },
        meta: { at: "2026-12-15T00:00:03.000Z", position: { index: 0, line: line++ } },
        type: "turn.settled",
      });
      records.push({
        data: { deliveryId: turn.deliveryId, outcome: "handled" },
        meta: { at: "2026-12-15T00:00:03.500Z", position: { index: 0, line: line++ } },
        type: "delivery.settled",
      });
    }
  }
  for (const queued of queuedDeliveries) {
    records.push({
      data: {
        deliveryId: queued.deliveryId,
        ...(queued.principalId !== undefined && {
          principal: { id: queued.principalId, type: "user" },
        }),
      },
      meta: { at: "2026-12-15T00:00:04.000Z", position: { index: 0, line: line++ } },
      type: "delivery.admitted",
    });
  }
  return records;
}

async function firePost(
  channel: unknown,
  request: Request,
  options: {
    readonly resolveSession?: (address: string) => Promise<Session | undefined>;
    readonly session?: Session;
  } = {},
) {
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected POST route");
  const send = vi.fn().mockResolvedValue({ deliveryId: "d1", sessionId: "s1" });
  const baseFrom = mockChannelContext<SlackChannelState>(
    send as (address: string, input: ObservedChannelDelivery<SlackChannelState>) => unknown,
  ).from;
  const from: ChannelFrom<SlackChannelState> = (address) => baseFrom(address);
  const waitUntil = vi.fn();
  const response = await post.handler(request, {
    ...mockAgentRouteArgs(),
    attachSession: vi.fn() as never,
    from,
    params: {},
    requestIp: null,
    resolveSession: options.resolveSession ?? (async () => options.session),
    to: vi.fn() as never,
    waitUntil,
  });
  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }
  return { response, send };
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
  it("cancels an ordinary thread turn pinned to turnId when the turn owner clicks Stop", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
    });
    const { cancel, session } = mockSessionWithEvents(() =>
      turnEvents([{ deliveryId: "d1", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_1" }]),
    );
    const body = buildEventBody({
      channel: "C_THREAD",
      event_ts: "1783536983.783769",
      streaming_message_ts: ["1782234987.693923"],
      thread_ts: "1782234671.392669",
      type: "agent_session_stopped",
      user: "U_ALICE",
    });

    const { response } = await firePost(channel, buildSignedRequest(body), { session });

    expect(response.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({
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
      turnId: "turn_1",
    });
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
  });

  it("rejects non-owners, missing users, unowned guarded turns (even with queued deliveries), and stream failures by default, and defers to onEvent", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const owned = mockSessionWithEvents(() =>
      turnEvents([{ deliveryId: "d1", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_1" }]),
    );
    const unownedWithQueuedBob = mockSessionWithEvents(() =>
      turnEvents(
        [{ deliveryId: "d1", turnId: "turn_1" }],
        [{ deliveryId: "d2", principalId: "slack:T01:U_BOB" }],
      ),
    );
    const unreadable = mockSessionWithEvents(() => [], {
      streamError: new Error("stream timeout"),
    });

    const openChannel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
    });
    const guardedChannel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onAppMention: () => null,
    });
    const onEvent = vi.fn();
    const withOnEvent = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onEvent,
    });
    const stopBody = (user?: string) =>
      buildSignedRequest(
        buildEventBody({
          channel: "C_THREAD",
          thread_ts: "1782234671.392669",
          type: "agent_session_stopped",
          ...(user !== undefined && { user }),
        }),
      );

    await firePost(openChannel, stopBody("U_BOB"), { session: owned.session });
    await firePost(openChannel, stopBody(undefined), { session: owned.session });
    await firePost(guardedChannel, stopBody("U_BOB"), { session: unownedWithQueuedBob.session });
    await firePost(openChannel, stopBody("U_BOB"), { session: unreadable.session });
    await firePost(withOnEvent, stopBody("U_ALICE"), { session: owned.session });

    expect(owned.cancel).not.toHaveBeenCalled();
    expect(unownedWithQueuedBob.cancel).not.toHaveBeenCalled();
    expect(unreadable.cancel).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
  });

  it("does not cancel or clear a new or replacement session started while onStop awaits", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const replacement = mockSessionWithEvents(
      () =>
        turnEvents([{ deliveryId: "d2", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_0" }]),
      { id: "s2" },
    );
    const original = mockSessionWithEvents(
      () =>
        turnEvents([{ deliveryId: "d1", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_0" }]),
      { cancelBehavior: "not-active", id: "s1" },
    );

    let currentSession: Session | undefined;
    const channelNoSessionInitially = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      async onStop(ctx) {
        currentSession = replacement.session;
        return { auth: ctx.defaultAuth };
      },
    });
    const stopRequest = () =>
      buildSignedRequest(
        buildEventBody({
          channel: "C_REPLACE",
          thread_ts: "1782234671.392669",
          type: "agent_session_stopped",
          user: "U_ALICE",
        }),
      );

    await firePost(channelNoSessionInitially, stopRequest(), {
      resolveSession: async () => currentSession,
    });
    expect(replacement.cancel).not.toHaveBeenCalled();
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);

    currentSession = original.session;
    const channelReplaced = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      async onStop(ctx) {
        currentSession = replacement.session;
        return { auth: ctx.defaultAuth };
      },
    });

    await firePost(channelReplaced, stopRequest(), {
      resolveSession: async () => currentSession,
    });
    expect(original.cancel).not.toHaveBeenCalled();
    expect(replacement.cancel).not.toHaveBeenCalled();
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
  });

  it.each(["no-session", "idle", "ignored", "not-active"] as const)(
    "clears Slack session and typing status when stop finds no running turn (%s)",
    async (mode) => {
      const fetchMock = vi.fn(async () => Response.json({ ok: true }));
      vi.stubGlobal("fetch", fetchMock);
      const channel = slackChannel({
        credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      });
      const body = buildEventBody({
        channel: "D_STALE",
        thread_ts: "1782234671.392669",
        type: "agent_session_stopped",
        user: "U_ALICE",
      });
      let session: Session | undefined;
      if (mode === "idle") {
        session = mockSessionWithEvents(() =>
          turnEvents([
            {
              deliveryId: "d1",
              ownerPrincipalId: "slack:T01:U_ALICE",
              settled: true,
              turnId: "turn_0",
            },
          ]),
        ).session;
      } else if (mode === "ignored" || mode === "not-active") {
        let events = turnEvents([
          { deliveryId: "d1", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_0" },
        ]);
        const mocked = mockSessionWithEvents(() => events, { cancelBehavior: mode });
        mocked.cancel.mockImplementation(async () => {
          events = turnEvents([
            {
              deliveryId: "d1",
              ownerPrincipalId: "slack:T01:U_ALICE",
              settled: true,
              turnId: "turn_0",
            },
          ]);
          if (mode === "not-active") throw new SessionNotActiveError();
          return {
            deliveryId: "d1",
            result: async () => ({ outcome: "ignored" }),
            sessionId: "s1",
          };
        });
        session = mocked.session;
      }

      await firePost(channel, buildSignedRequest(body), { session });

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

  it("passes decoded event and context to onStop and forwards returned auth to session.cancel", async () => {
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
    const { cancel, session } = mockSessionWithEvents(() =>
      turnEvents([
        { deliveryId: "d1", ownerPrincipalId: "slack:T_INSTALL:U_BOB", turnId: "turn_9" },
      ]),
    );
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onStop(ctx, event) {
        receivedCtx = ctx;
        receivedEvent = event;
        return { auth: customAuth };
      },
    });
    const body = buildEventBody(
      {
        channel: "C_HOOK",
        event_ts: "1783536983.783769",
        streaming_message_ts: ["1782234987.693923"],
        thread_ts: "1782234671.392669",
        type: "agent_session_stopped",
        user: "U_ALICE",
      },
      { installationTeamId: "T_INSTALL" },
    );

    await firePost(channel, buildSignedRequest(body), { session });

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
    expect(cancel).toHaveBeenCalledWith({ auth: customAuth, turnId: "turn_9" });
  });

  it("leaves the turn running and skips status writes when onStop rejects or throws", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { cancel, session } = mockSessionWithEvents(() =>
      turnEvents([{ deliveryId: "d1", ownerPrincipalId: "slack:T01:U_ALICE", turnId: "turn_1" }]),
    );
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
    const body = buildEventBody({
      channel: "C_REJECT",
      thread_ts: "1782234671.392669",
      type: "agent_session_stopped",
      user: "U_STRANGER",
    });

    const { records } = captureLogRecords();
    await firePost(rejected, buildSignedRequest(body), { session });
    await firePost(throwing, buildSignedRequest(body), { session });

    expect(cancel).not.toHaveBeenCalled();
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
    expect(recordedSlackCalls(fetchMock, "assistant.threads.setStatus")).toEqual([]);
    expect(records.some((entry) => entry.message.includes("onStop handler failed"))).toBe(true);
  });

  it("does not mint an Agent Session during received acknowledgement on dropped or deferred mentions", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const dropped = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onAppMention: () => null,
    });
    const deferred = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      onAppMention: () => ({ auth: null, status: "deferred" }),
    });
    const mention = (channel: string) =>
      buildEventBody({
        channel,
        channel_type: "channel",
        event_ts: "1700000000.000001",
        text: "<@U_BOT> hello",
        ts: "1700000000.000001",
        type: "app_mention",
        user: "U_ALICE",
      });

    await firePost(dropped, buildSignedRequest(mention("C_DROP")));
    await firePost(deferred, buildSignedRequest(mention("C_DEF")));

    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);
  });

  it("starts typing immediately while onAppMention is pending and sends processing only once turn.started runs", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const enteredHook = Promise.withResolvers<void>();
    const releaseHook = Promise.withResolvers<void>();
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret: SIGNING_SECRET },
      async onAppMention() {
        enteredHook.resolve();
        await releaseHook.promise;
        return { auth: null };
      },
    });
    const body = buildEventBody({
      channel: "C_HOLD",
      channel_type: "channel",
      event_ts: "1700000000.000001",
      text: "<@U_BOT> wait for hook",
      ts: "1700000000.000001",
      type: "app_mention",
      user: "U_ALICE",
    });

    const posted = firePost(channel, buildSignedRequest(body));
    await enteredHook.promise;
    await vi.waitFor(() =>
      expect(recordedSlackCalls(fetchMock, "assistant.threads.setStatus")).toHaveLength(1),
    );
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);

    releaseHook.resolve();
    const { send } = await posted;
    expect(send).toHaveBeenCalledTimes(1);
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([]);

    const harness = slackRenderingHarness(channel, {
      channelId: "C_HOLD",
      teamId: "T01",
      threadTs: "1700000000.000001",
    });
    await harness.step("turn");
    expect(recordedSlackCalls(fetchMock, "agents.sessions.setStatus")).toEqual([
      { channel_id: "C_HOLD", status: "processing", thread_ts: "1700000000.000001" },
    ]);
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
      setSlackSessionStatus(
        { channelId: "C01", codeChannel: false, request, teamId: "T_WARN_ONCE", threadTs: "1.0" },
        "processing",
      ),
    ).resolves.toBe("ok");
    await expect(
      setSlackSessionStatus(
        { channelId: "C02", codeChannel: false, request, teamId: "T_WARN_ONCE", threadTs: "2.0" },
        "processing",
      ),
    ).resolves.toBe("ok");

    const warnings = records.filter((entry) =>
      entry.message.includes("not subscribed to agent_session_stopped"),
    );
    expect(warnings).toHaveLength(1);
  });
});
