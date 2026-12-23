import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import type { Session } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { setSlackSessionStatus } from "#channels/slack/session-status.js";
import { handleSlackSessionStopped } from "#channels/slack/stop.js";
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

const SECRET = "slack-stop-test-secret";
const CREDS = { botToken: "xoxb-test", signingSecret: SECRET };
const THREAD_TS = "1782234671.392669";

let fetchMock: ReturnType<typeof vi.fn>;

function signedEvent(event: Record<string, unknown>, installationTeamId = "T01"): Request {
  const body = JSON.stringify({
    api_app_id: "A01",
    authorizations: [{ is_bot: true, team_id: installationTeamId, user_id: "U_BOT" }],
    event,
    event_id: `Ev_${Math.random().toString(36).slice(2)}`,
    event_time: 1_783_536_983,
    team_id: "T01",
    type: "event_callback",
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Request("https://agent.example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    method: "POST",
  });
}

const stopRequest = (overrides: Record<string, unknown> = {}, installationTeamId?: string) =>
  signedEvent(
    {
      channel: "C_THREAD",
      thread_ts: THREAD_TS,
      type: "agent_session_stopped",
      user: "U_ALICE",
      ...overrides,
    },
    installationTeamId,
  );

function turnEvents(
  spec: {
    readonly owner?: string;
    readonly queuedOwner?: string;
    readonly settled?: boolean;
    readonly turnId?: string;
  } = {},
): Record<string, unknown>[] {
  const turnId = spec.turnId ?? "turn_1";
  const rows: Array<{ readonly data: Record<string, unknown>; readonly type: string }> = [
    { data: { runtime: { name: "test" } }, type: "session.started" },
    {
      data: {
        deliveryId: "d1",
        ...(spec.owner !== undefined && { principal: { id: spec.owner, type: "user" } }),
      },
      type: "delivery.admitted",
    },
    { data: { deliveryId: "d1", turnId }, type: "delivery.consumed" },
    { data: { cause: { deliveryId: "d1" }, follows: null, turnId }, type: "turn.started" },
  ];
  if (spec.settled) {
    rows.push(
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
      { data: { deliveryId: "d1", outcome: "handled" }, type: "delivery.settled" },
    );
  }
  if (spec.queuedOwner !== undefined) {
    rows.push({
      data: { deliveryId: "d2", principal: { id: spec.queuedOwner, type: "user" } },
      type: "delivery.admitted",
    });
  }
  return rows.map((row, line) => ({
    ...row,
    meta: { at: "2026-12-15T00:00:00.000Z", position: { index: 0, line } },
  }));
}

function mockSession(
  events: () => readonly Record<string, unknown>[],
  options: { readonly id?: string; readonly streamError?: Error } = {},
): { readonly cancel: ReturnType<typeof vi.fn>; readonly session: Session } {
  const id = options.id ?? "s1";
  const cancel = vi.fn().mockResolvedValue({
    deliveryId: "d1",
    result: async () => ({ outcome: "applied" }),
    sessionId: id,
  });
  const session = {
    cancel,
    id,
    stream: (opts?: { readonly startIndex?: number }) => ({
      async *[Symbol.asyncIterator]() {
        if (options.streamError !== undefined) throw options.streamError;
        const start = opts?.startIndex ?? 0;
        for (const event of events()) {
          const line = (event.meta as { position: { line: number } }).position.line;
          if (line >= start) yield event;
        }
      },
    }),
  } as never;
  return { cancel, session };
}

async function firePost(
  channel: unknown,
  request: Request,
  resolveSession: Session | (() => Promise<Session | undefined>) | undefined = undefined,
) {
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected POST route");
  const send = vi.fn().mockResolvedValue({ deliveryId: "d1", sessionId: "s1" });
  const { from } = mockChannelContext<SlackChannelState>(
    send as (address: string, input: ObservedChannelDelivery<SlackChannelState>) => unknown,
  );
  const pending: Promise<unknown>[] = [];
  const response = await post.handler(request, {
    ...mockAgentRouteArgs(),
    attachSession: vi.fn() as never,
    from,
    params: {},
    requestIp: null,
    resolveSession:
      typeof resolveSession === "function" ? resolveSession : async () => resolveSession,
    to: vi.fn() as never,
    waitUntil: (task) => void pending.push(task),
  });
  await Promise.allSettled(pending);
  return { response, send };
}

const slackCalls = (method: string) =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith(`/${method}`))
    .map(([, init]) => {
      const req = init as RequestInit | undefined;
      const contentType = req?.headers ? new Headers(req.headers).get("content-type") : null;
      return decodeSlackApiBody(req?.body, contentType);
    });

beforeEach(() => {
  fetchMock = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("slackChannel agent_session_stopped", () => {
  it("cancels an ordinary thread turn pinned to turnId when the turn owner clicks Stop", async () => {
    const { cancel, session } = mockSession(() => turnEvents({ owner: "slack:T01:U_ALICE" }));
    const { response } = await firePost(
      slackChannel({ credentials: CREDS }),
      stopRequest(),
      session,
    );

    expect(response.status).toBe(200);
    expect(cancel).toHaveBeenCalledWith({
      auth: {
        attributes: {
          author_type: "user",
          channel_id: "C_THREAD",
          team_id: "T01",
          thread_ts: THREAD_TS,
          user_id: "U_ALICE",
        },
        authenticator: "slack-webhook",
        issuer: "slack:T01",
        principalId: "slack:T01:U_ALICE",
        principalType: "user",
      },
      turnId: "turn_1",
    });
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);
  });

  it("rejects non-owners, missing users, unowned guarded turns with queued deliveries, and stream errors by default, and defers to onEvent", async () => {
    const owned = mockSession(() => turnEvents({ owner: "slack:T01:U_ALICE" }));
    const unownedQueued = mockSession(() => turnEvents({ queuedOwner: "slack:T01:U_BOB" }));
    const unreadable = mockSession(() => [], { streamError: new Error("stream timeout") });
    const onEvent = vi.fn();

    await firePost(
      slackChannel({ credentials: CREDS }),
      stopRequest({ user: "U_BOB" }),
      owned.session,
    );
    await firePost(
      slackChannel({ credentials: CREDS }),
      stopRequest({ user: undefined }),
      owned.session,
    );
    await firePost(
      slackChannel({ credentials: CREDS, onAppMention: () => null }),
      stopRequest({ user: "U_BOB" }),
      unownedQueued.session,
    );
    await firePost(
      slackChannel({ credentials: CREDS }),
      stopRequest({ user: "U_BOB" }),
      unreadable.session,
    );
    await firePost(slackChannel({ credentials: CREDS, onEvent }), stopRequest(), owned.session);

    expect(owned.cancel).not.toHaveBeenCalled();
    expect(unownedQueued.cancel).not.toHaveBeenCalled();
    expect(unreadable.cancel).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);
  });

  it("does not cancel or clear a new or replacement session started while onStop awaits", async () => {
    const replacement = mockSession(
      () => turnEvents({ owner: "slack:T01:U_ALICE", turnId: "turn_0" }),
      {
        id: "s2",
      },
    );
    const original = mockSession(
      () => turnEvents({ owner: "slack:T01:U_ALICE", turnId: "turn_0" }),
      {
        id: "s1",
      },
    );

    for (const initial of [undefined, original.session]) {
      let live: Session | undefined = initial;
      const channel = slackChannel({
        credentials: CREDS,
        async onStop(ctx) {
          live = replacement.session;
          return { auth: ctx.defaultAuth };
        },
      });
      await firePost(channel, stopRequest({ channel: "C_REPLACE" }), async () => live);
    }

    expect(original.cancel).not.toHaveBeenCalled();
    expect(replacement.cancel).not.toHaveBeenCalled();
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);
  });

  it.each(["no-session", "idle", "ignored", "not-active"] as const)(
    "clears Slack session and typing status when stop finds no running turn (%s)",
    async (mode) => {
      const settled = turnEvents({ owner: "slack:T01:U_ALICE", settled: true, turnId: "turn_0" });
      let session: Session | undefined;
      if (mode === "idle") {
        session = mockSession(() => settled).session;
      } else if (mode === "ignored" || mode === "not-active") {
        let events = turnEvents({ owner: "slack:T01:U_ALICE", turnId: "turn_0" });
        const mocked = mockSession(() => events);
        mocked.cancel.mockImplementation(async () => {
          events = settled;
          if (mode === "not-active") throw new SessionNotActiveError();
          return {
            deliveryId: "d1",
            result: async () => ({ outcome: "ignored" }),
            sessionId: "s1",
          };
        });
        session = mocked.session;
      }

      await firePost(
        slackChannel({ credentials: CREDS }),
        stopRequest({ channel: "D_STALE" }),
        session,
      );

      expect(slackCalls("agents.sessions.setStatus")).toEqual([
        { channel_id: "D_STALE", status: "active", thread_ts: THREAD_TS },
      ]);
      expect(slackCalls("assistant.threads.setStatus")).toEqual([
        { channel_id: "D_STALE", status: "", thread_ts: THREAD_TS },
      ]);
    },
  );

  it("passes decoded event and context to onStop, forwards custom auth, and fails closed on null or throw", async () => {
    let seenCtx: SlackStopContext | undefined;
    let seenEvent: SlackStopEvent | undefined;
    const customAuth = {
      attributes: { role: "admin" },
      authenticator: "custom",
      issuer: "acme",
      principalId: "acme:alice",
      principalType: "user" as const,
    };
    const { cancel, session } = mockSession(() =>
      turnEvents({ owner: "slack:T_INSTALL:U_BOB", turnId: "turn_9" }),
    );

    await firePost(
      slackChannel({
        credentials: CREDS,
        onStop(ctx, event) {
          seenCtx = ctx;
          seenEvent = event;
          return { auth: customAuth };
        },
      }),
      stopRequest(
        {
          channel: "C_HOOK",
          event_ts: "1783536983.783769",
          streaming_message_ts: ["1782234987.693923"],
        },
        "T_INSTALL",
      ),
      session,
    );

    expect(seenEvent).toMatchObject({
      channelId: "C_HOOK",
      eventTs: "1783536983.783769",
      installationTeamId: "T_INSTALL",
      streamingMessageTs: ["1782234987.693923"],
      teamId: "T01",
      threadTs: THREAD_TS,
      userId: "U_ALICE",
    });
    expect(seenCtx?.defaultAuth?.principalId).toBe("slack:T_INSTALL:U_ALICE");
    expect(cancel).toHaveBeenCalledWith({ auth: customAuth, turnId: "turn_9" });

    cancel.mockClear();
    const { records } = captureLogRecords();
    await firePost(
      slackChannel({ credentials: CREDS, onStop: () => null }),
      stopRequest(),
      session,
    );
    await firePost(
      slackChannel({
        credentials: CREDS,
        onStop: () => {
          throw new Error("auth check down");
        },
      }),
      stopRequest(),
      session,
    );

    expect(cancel).not.toHaveBeenCalled();
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);
    expect(records.some((entry) => entry.message.includes("onStop handler failed"))).toBe(true);
  });

  it("shows typing while onAppMention is pending, skips Agent Sessions on dropped/deferred mentions, and sends processing on turn.started", async () => {
    const mention = (channel: string) =>
      signedEvent({
        channel,
        channel_type: "channel",
        event_ts: "1700000000.000001",
        text: "<@U_BOT> hello",
        ts: "1700000000.000001",
        type: "app_mention",
        user: "U_ALICE",
      });

    await firePost(
      slackChannel({ credentials: CREDS, onAppMention: () => null }),
      mention("C_DROP"),
    );
    await firePost(
      slackChannel({
        credentials: CREDS,
        onAppMention: () => ({ auth: null, status: "deferred" }),
      }),
      mention("C_DEF"),
    );
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);

    fetchMock.mockClear();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = slackChannel({
      credentials: CREDS,
      async onAppMention() {
        entered.resolve();
        await release.promise;
        return { auth: null };
      },
    });
    const posted = firePost(held, mention("C_HOLD"));
    await entered.promise;
    await vi.waitFor(() => expect(slackCalls("assistant.threads.setStatus")).toHaveLength(1));
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);

    release.resolve();
    const { send } = await posted;
    expect(send).toHaveBeenCalledTimes(1);
    expect(slackCalls("agents.sessions.setStatus")).toEqual([]);

    const harness = slackRenderingHarness(held, {
      channelId: "C_HOLD",
      teamId: "T01",
      threadTs: "1700000000.000001",
    });
    await harness.step("turn");
    expect(slackCalls("agents.sessions.setStatus")).toEqual([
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

    for (const channelId of ["C01", "C02"]) {
      await expect(
        setSlackSessionStatus(
          { channelId, codeChannel: false, request, teamId: "T_WARN_ONCE", threadTs: "1.0" },
          "processing",
        ),
      ).resolves.toBe("ok");
    }

    expect(
      records.filter((entry) => entry.message.includes("not subscribed to agent_session_stopped")),
    ).toHaveLength(1);
  });
});

describe("handleSlackSessionStopped speaker mode", () => {
  it("resolves the speaker-scoped token and drops shared-channel stops missing userId", async () => {
    const resolveSession = vi.fn(async () => undefined);
    const api = { fetch: vi.fn(async () => Response.json({ ok: true })) };
    const config = {
      credentials: { botToken: "xoxb-test" },
      onStop: async () => null,
      sessionKey: "speaker" as const,
    };

    await handleSlackSessionStopped({
      api,
      config,
      event: {
        channelId: "C_SHARED",
        eventTs: undefined,
        raw: {},
        streamingMessageTs: [],
        teamId: "T01",
        threadTs: "1700.001",
        userId: "U_ALICE",
      },
      resolveSession,
    });
    expect(resolveSession).toHaveBeenCalledWith("C_SHARED:1700.001:speaker:U_ALICE");

    resolveSession.mockClear();
    await handleSlackSessionStopped({
      api,
      config,
      event: {
        channelId: "C_SHARED",
        eventTs: undefined,
        raw: {},
        streamingMessageTs: [],
        teamId: "T01",
        threadTs: "1700.001",
        userId: undefined,
      },
      resolveSession,
    });
    expect(resolveSession).not.toHaveBeenCalled();
  });
});
