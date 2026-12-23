import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startsNewAddress, type StartsNewAddressOption } from "#channel/channel-address.js";
import {
  createChannelOperations,
  type ChannelReceiveContext,
} from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { Card, CardText } from "#channels/slack/cards.js";
import type { SlackPostInput } from "#channels/slack/api.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import type { Runtime } from "#channel/types.js";
import {
  mockChannelContext,
  type ObservedChannelDelivery,
} from "#testing/mocks/mock-channel-operations.js";
import { captureLogRecords } from "#testing/log-records.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import {
  slackRenderingHarness,
  type SlackTurnStep,
} from "#testing/channel-fixtures/slack-rendering-harness.js";
import { ANSWER_ACTION_PREFIX } from "#channels/slack/hitl.js";
import { defaultSlackAuth } from "#channels/slack/defaults.js";
import {
  slackChannel,
  type SlackChannelConfig,
  type SlackChannelState,
  type SlackInboundMessageContext,
  type SlackViewResponse,
} from "#channels/slack/slackChannel.js";
import type { SlackMessage, SlackMessageEdit } from "#channels/slack/inbound.js";

const SIGNING_SECRET = "test-signing-secret";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("SLACK_SIGNING_SECRET", SIGNING_SECRET);
  fetchMock = vi.fn(async (request: string | URL | Request) => {
    const url = String(request);
    if (url.includes("conversations.info"))
      return Response.json({ channel: { is_private: false }, ok: true });
    if (url.endsWith("files.getUploadURLExternal"))
      return Response.json({
        ok: true,
        upload_url: "https://files.slack.com/upload/report",
        file_id: "F01",
      });
    if (url.startsWith("https://files.slack.com/upload/")) return new Response("OK");
    if (url.endsWith("files.completeUploadExternal"))
      return Response.json({ ok: true, files: [{ id: "F01" }] });
    return Response.json({ ok: true, ts: "1700000001.000001" });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function signed(body: string, contentType = "application/json"): Request {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  return new Request("https://example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": contentType,
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": signature,
    },
    method: "POST",
  });
}

function mention(input: { readonly ts: string; readonly threadTs?: string }): Request {
  const event: Record<string, unknown> = {
    channel: "C01",
    event_ts: input.ts,
    text: "hello",
    ts: input.ts,
    type: "app_mention",
    user: "U01",
  };
  if (input.threadTs !== undefined) event.thread_ts = input.threadTs;
  return signed(
    JSON.stringify({ event, event_id: `Ev${input.ts}`, team_id: "T01", type: "event_callback" }),
  );
}

function approvalPress(): Request {
  const payload = {
    actions: [
      {
        action_id: `${ANSWER_ACTION_PREFIX}tool-approval:approval_abc123:button:0`,
        text: { text: "Approve", type: "plain_text" },
        value: "approve",
      },
    ],
    channel: { id: "C01" },
    message: {
      blocks: [{ text: { text: "Approve?", type: "mrkdwn" }, type: "section" }],
      thread_ts: "1700000000.000001",
      ts: "1700000000.000010",
    },
    team: { id: "T01" },
    type: "block_actions",
    user: { id: "U_APPROVER", name: "ada", team_id: "T01", username: "ada" },
  };
  return signed(
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
    "application/x-www-form-urlencoded",
  );
}

async function firePost(
  channel: unknown,
  request: Request,
  send: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({ id: "s1" }),
  resolveSession: () => Promise<unknown> = () => Promise.resolve({ id: "s1" }),
): Promise<Response> {
  return postWith(channel, request, {
    from: mockChannelContext<SlackChannelState>(
      send as (address: string, input: ObservedChannelDelivery<SlackChannelState>) => unknown,
    ).from,
    resolveSession: resolveSession as never,
  });
}

async function postWith(
  channel: unknown,
  request: Request,
  operations: ChannelReceiveContext<SlackChannelState>,
): Promise<Response> {
  if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
  const waitUntil = vi.fn();
  const response = await post.handler(request, {
    ...mockAgentRouteArgs(),
    ...operations,
    waitUntil,
    attachSession: vi.fn() as never,
    to: vi.fn() as never,
    params: {},
    requestIp: null,
  });
  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }
  return response;
}

function interactionRequest(payload: unknown): Request {
  return signed(
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
    "application/x-www-form-urlencoded",
  );
}

function slackCalls(operation: string): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url) === `https://slack.com/api/${operation}`)
    .map(([, init]) => {
      const { body, headers } = (init ?? {}) as RequestInit;
      if (!body) return {};
      const contentType = headers ? new Headers(headers).get("content-type") : null;
      return decodeSlackApiBody(body, contentType) as Record<string, unknown>;
    });
}

describe("slackChannel onView", () => {
  const values = {
    draft: { line: { type: "plain_text_input", value: "Thanks for meeting, Bob." } },
    facts: {
      correct: { type: "checkboxes", selected_options: [{ value: "company" }, { value: "role" }] },
    },
    reason: { choice: { type: "static_select", selected_option: { value: "tone" } } },
    follow_up: { day: { type: "datepicker", selected_date: "2026-10-06" } },
    call: {
      hour: { type: "timepicker", selected_time: "09:30" },
      starts: { type: "datetimepicker", selected_date_time: 1791451800 },
    },
    owner: { person: { type: "users_select", selected_user: "U_BOB" } },
    room: { where: { type: "conversations_select", selected_conversation: "C_SALES" } },
    notes: { optional: { type: "plain_text_input", value: null } },
  };

  function modalPayload(type: "view_submission" | "view_closed", extra = {}) {
    return {
      type,
      team: { id: "T_CALLBACK" },
      enterprise: { id: "E01" },
      user: { id: "U_ALICE", username: "alice", team_id: "T_ACTOR" },
      view: {
        id: "V_REVIEW",
        app_installed_team_id: "T_INSTALLATION",
        callback_id: "sales_review",
        private_metadata: "draft-123",
        state: { values },
      },
      ...extra,
    };
  }

  it("hands a submission its values, native state, and the installation's Slack credentials", async () => {
    const botToken = vi.fn(() => "xoxb-test");
    const onView = vi.fn<NonNullable<SlackChannelConfig["onView"]>>((event, ctx) => {
      ctx.waitUntil(ctx.slack.request("views.publish", { user_id: event.user.id }));
    });
    const onInteraction = vi.fn();

    const response = await firePost(
      slackChannel({ credentials: { botToken }, onInteraction, onView }),
      interactionRequest(modalPayload("view_submission")),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    const [event] = onView.mock.calls[0]!;
    expect(event).toMatchObject({
      type: "submit",
      callbackId: "sales_review",
      viewId: "V_REVIEW",
      privateMetadata: "draft-123",
      user: { id: "U_ALICE", username: "alice" },
      teamId: "T_ACTOR",
      installationTeamId: "T_INSTALLATION",
      enterpriseId: "E01",
      values: {
        line: "Thanks for meeting, Bob.",
        correct: "",
        choice: "tone",
        day: "2026-10-06",
        hour: "09:30",
        starts: "1791451800",
        person: "U_BOB",
        where: "C_SALES",
        optional: "",
      },
    });
    expect(event.raw).toMatchObject({ view: { state: { values } } });
    expect(botToken).toHaveBeenCalledWith({ teamId: "T_INSTALLATION" });
    expect(slackCalls("views.publish")).toEqual([{ user_id: "U_ALICE" }]);
    expect(onInteraction).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: "close" }, null],
    [{ action: "clear" }, { response_action: "clear" }],
    [
      { action: "errors", errors: { draft: "Enter a follow-up line." } },
      { response_action: "errors", errors: { draft: "Enter a follow-up line." } },
    ],
    [
      { action: "update", view: { type: "modal", blocks: [] } },
      { response_action: "update", view: { type: "modal", blocks: [] } },
    ],
    [
      { action: "push", view: { type: "modal", blocks: [] } },
      { response_action: "push", view: { type: "modal", blocks: [] } },
    ],
  ] satisfies [SlackViewResponse, unknown][])(
    "answers Slack with %o only after the hook finishes",
    async (result, body) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onView = vi.fn(async () => {
        await gate;
        return result;
      });
      let answered = false;
      const pending = firePost(
        slackChannel({ onView }),
        interactionRequest(modalPayload("view_submission")),
      ).then((response) => {
        answered = true;
        return response;
      });

      await vi.waitFor(() => expect(onView).toHaveBeenCalledOnce());
      expect(answered).toBe(false);
      release();
      const response = await pending;
      expect(response.status).toBe(200);
      if (body === null) expect(await response.text()).toBe("");
      else expect(await response.json()).toEqual(body);
    },
  );

  it.each([
    [
      "throws",
      () => {
        throw new Error("CRM token rejected");
      },
    ],
    ["returns an unsupported response", () => ({ response_action: "clear" }) as never],
  ])("keeps the modal open without details when the hook %s", async (_, onView) => {
    const logs = captureLogRecords();

    const response = await firePost(
      slackChannel({ onView }),
      interactionRequest(modalPayload("view_submission")),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Unable to process modal submission");
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "onView failed" }),
    );
  });

  it("closes a custom modal without delivering it when no hook handles it", async () => {
    const onInteraction = vi.fn();
    const onAnswers = vi.fn();
    const send = vi.fn();

    const response = await firePost(
      slackChannel({ onAnswers, onInteraction }),
      interactionRequest(modalPayload("view_submission")),
      send,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(onInteraction).not.toHaveBeenCalled();
    expect(onAnswers).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("delivers a close after answering Slack, and sends no response body", async () => {
    const onView = vi.fn<NonNullable<SlackChannelConfig["onView"]>>(() => ({ action: "clear" }));

    const response = await firePost(
      slackChannel({ onView }),
      interactionRequest(modalPayload("view_closed", { is_cleared: true })),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(onView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "close",
        callbackId: "sales_review",
        privateMetadata: "draft-123",
        isCleared: true,
        installationTeamId: "T_INSTALLATION",
      }),
      expect.objectContaining({ slack: expect.any(Object), waitUntil: expect.any(Function) }),
    );
  });
});

describe("slackChannel ephemeral threading", () => {
  const postEphemeralOnMention = () =>
    slackChannel({
      credentials: { botToken: "xoxb-test" },
      async onAppMention(ctx) {
        await ctx.thread.postEphemeral("U01", "text");
        return null;
      },
    });

  it("omits thread_ts from postEphemeral for a top-level mention", async () => {
    await firePost(postEphemeralOnMention(), mention({ ts: "1700000000.000001" }));

    const ephemeral = slackCalls("chat.postEphemeral");
    expect(ephemeral).toHaveLength(1);
    expect(ephemeral[0]).toMatchObject({ channel: "C01", markdown_text: "text", user: "U01" });
    expect(ephemeral[0]?.thread_ts).toBeUndefined();
  });

  it("keeps thread_ts from postEphemeral for a threaded mention", async () => {
    const rootTs = "1700000000.100000";

    await firePost(
      postEphemeralOnMention(),
      mention({ ts: "1700000000.100001", threadTs: rootTs }),
    );

    const ephemeral = slackCalls("chat.postEphemeral");
    expect(ephemeral).toHaveLength(1);
    expect(ephemeral[0]).toMatchObject({ channel: "C01", markdown_text: "text", user: "U01" });
    expect(ephemeral[0]?.thread_ts).toBe(rootTs);
  });
});

describe("slackChannel inactive prompt press", () => {
  it("retires a HITL card and tells the presser when its session is stranded", async () => {
    const send = vi.fn().mockRejectedValue(new SessionStrandedError({}));

    await firePost(slackChannel({ credentials: { botToken: "xoxb-test" } }), approvalPress(), send);

    const [update] = slackCalls("chat.update");
    expect(update).toMatchObject({ text: "No longer active", ts: "1700000000.000010" });
    const shown = JSON.stringify(update?.blocks);
    expect(shown).toContain("No longer active");
    expect(shown).not.toContain("U_APPROVER");
    expect(slackCalls("chat.postEphemeral")).toEqual([
      expect.objectContaining({
        markdown_text: "This request is no longer active. Send a new message to start again.",
        thread_ts: "1700000000.000001",
        user: "U_APPROVER",
      }),
    ]);
  });
});

describe("slackChannel ephemeral request press", () => {
  const RESPONSE_URL = "https://hooks.slack.com/actions/T01/1/abc";
  const route = "route:C01:1700000000.000001:";

  function ephemeralPress(action: Record<string, unknown>, { inThread = true } = {}): Request {
    const payload = {
      actions: [action],
      channel: { id: "C01" },
      container: {
        channel_id: "C01",
        is_ephemeral: true,
        message_ts: "1700000000.000020",
        ...(inThread && { thread_ts: "1700000000.000001" }),
        type: "message",
      },
      response_url: RESPONSE_URL,
      team: { id: "T01" },
      trigger_id: "trigger-1",
      type: "block_actions",
      user: { id: "U01", name: "alice", team_id: "T01", username: "alice" },
    };
    return signed(
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      "application/x-www-form-urlencoded",
    );
  }

  function responseUrlPosts(): Record<string, unknown>[] {
    return fetchMock.mock.calls
      .filter(([url]) => String(url) === RESPONSE_URL)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
  }

  it.each([
    {
      action: {
        action_id: `${ANSWER_ACTION_PREFIX}${route}q_team`,
        selected_option: { text: { text: "Acme", type: "plain_text" }, value: "team_acme" },
        type: "radio_buttons",
      },
      name: "a picked option",
    },
    {
      action: {
        action_id: `${ANSWER_ACTION_PREFIX}${route}q_team:button:0`,
        block_id: "eve_use:q_team",
        text: { text: "Use Acme", type: "plain_text" },
        type: "button",
        value: "team_acme",
      },
      name: "the kept preselected option",
    },
  ])("replaces the card with $name through its response URL once delivered", async ({ action }) => {
    const send = vi.fn().mockResolvedValue({ id: "s1" });
    const press = ephemeralPress(action);

    await firePost(slackChannel({ credentials: { botToken: "xoxb-test" } }), press, send);

    expect(send).toHaveBeenCalledOnce();
    expect(slackCalls("chat.update")).toEqual([]);
    const [replaced, ...more] = responseUrlPosts();
    expect(more).toEqual([]);
    expect(replaced).toMatchObject({
      replace_original: true,
      text: "Acme",
      thread_ts: "1700000000.000001",
    });
    expect(JSON.stringify(replaced?.blocks)).toContain("Acme");
  });

  async function answerInModal(
    channel: unknown,
    send: ReturnType<typeof vi.fn>,
    { inThread = true } = {},
  ): Promise<void> {
    await firePost(
      channel,
      ephemeralPress(
        { action_id: `eve_input_freeform:${route}q_scope`, type: "button", value: "q_scope" },
        { inThread },
      ),
      send,
    );
    const [opened] = slackCalls("views.open");
    const view = opened?.view as { private_metadata: string };

    const submission = {
      type: "view_submission",
      user: { id: "U01", name: "alice", team_id: "T01", username: "alice" },
      view: {
        callback_id: "eve_input_freeform_submit",
        private_metadata: view.private_metadata,
        state: {
          values: {
            eve_freeform_block: {
              eve_freeform_text: { type: "plain_text_input", value: "The billing migration" },
            },
          },
        },
        team_id: "T01",
      },
    };
    await firePost(
      channel,
      signed(
        new URLSearchParams({ payload: JSON.stringify(submission) }).toString(),
        "application/x-www-form-urlencoded",
      ),
      send,
    );
  }

  it.each([
    {
      answer: (channel: unknown, send: ReturnType<typeof vi.fn>) =>
        firePost(
          channel,
          ephemeralPress(
            {
              action_id: `${ANSWER_ACTION_PREFIX}${route}q_team`,
              selected_option: { text: { text: "Acme", type: "plain_text" }, value: "team_acme" },
              type: "radio_buttons",
            },
            { inThread: false },
          ),
          send,
        ),
      name: "a picked option",
      text: "Acme",
    },
    {
      answer: (channel: unknown, send: ReturnType<typeof vi.fn>) =>
        answerInModal(channel, send, { inThread: false }),
      name: "a typed answer",
      text: "The billing migration",
    },
  ])(
    "keeps a top-level card's replacement with $name out of a thread",
    async ({ answer, text }) => {
      const send = vi.fn().mockResolvedValue({ id: "s1" });

      await answer(slackChannel({ credentials: { botToken: "xoxb-test" } }), send);

      const [replaced] = responseUrlPosts();
      expect(replaced).toMatchObject({ replace_original: true, text });
      expect(replaced?.thread_ts).toBeUndefined();
    },
  );

  it("replaces the card with a typed answer from its modal", async () => {
    const onView = vi.fn();
    const send = vi.fn().mockResolvedValue({ id: "s1" });

    await answerInModal(slackChannel({ credentials: { botToken: "xoxb-test" }, onView }), send);

    expect(send).toHaveBeenCalledOnce();
    expect(slackCalls("chat.update")).toEqual([]);
    const [replaced] = responseUrlPosts();
    expect(replaced).toMatchObject({
      replace_original: true,
      text: "The billing migration",
      thread_ts: "1700000000.000001",
    });
    expect(onView).not.toHaveBeenCalled();
  });
});

describe("slackChannel action token", () => {
  it.each<[string, SlackChannelConfig["onAppMention"]]>([
    ["without a hook", undefined],
    [
      "when a hook calls ctx.send() without explicit auth",
      async (ctx) => {
        await ctx.send("direct");
        return null;
      },
    ],
  ])("adds Slack's action token to the default auth %s", async (_label, onAppMention) => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true, ts: "1700000001.000001" }));
    const channel = slackChannel({ credentials: { botToken: "xoxb-test" }, onAppMention });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const event = {
      assistant_thread: { action_token: "action-token" },
      channel: "C01",
      text: "hello",
      ts: "1700000000.000001",
      type: "app_mention",
      user: "U01",
    };

    await firePost(
      channel,
      signed(JSON.stringify({ event, event_id: "Ev1", team_id: "T01", type: "event_callback" })),
      send,
    );

    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    expect(input.auth?.attributes).toMatchObject({ action_token: "action-token" });
    expect(isCompiledChannel(channel) ? channel.adapter.preserveAuthAttributes : undefined).toEqual(
      ["action_token"],
    );
  });

  it("lets slackChannel() override or disable preserveAuthAttributes", () => {
    const custom = slackChannel({ preserveAuthAttributes: ["custom_token"] });
    const disabled = slackChannel({ preserveAuthAttributes: [] });
    expect(isCompiledChannel(custom) ? custom.adapter.preserveAuthAttributes : undefined).toEqual([
      "custom_token",
    ]);
    expect(
      isCompiledChannel(disabled) ? disabled.adapter.preserveAuthAttributes : undefined,
    ).toBeUndefined();
  });
});

describe("slackChannel messageContext.users", () => {
  it("resolves the author before the mention hook and adds names to the turn", async () => {
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.includes("users.info"))
        return Response.json({
          ok: true,
          user: {
            profile: { display_name: "alice", real_name: "Alice Doe", email: "alice@example.com" },
          },
        });
      if (url.includes("conversations.info"))
        return Response.json({ channel: { is_private: false }, ok: true });
      return Response.json({ ok: true, ts: "1700000001.000001" });
    });
    const onAppMention = vi.fn<NonNullable<SlackChannelConfig["onAppMention"]>>((ctx, message) => ({
      auth: defaultSlackAuth(message, ctx),
    }));
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      messageContext: { users: true },
      onAppMention,
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(channel, mention({ ts: "1700000000.000001" }), send);

    expect(onAppMention.mock.calls[0]?.[1].author).toMatchObject({
      displayName: "alice",
      fullName: "Alice Doe",
    });
    expect(onAppMention.mock.calls[0]?.[1].author?.email).toBeUndefined();
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    const turn = JSON.stringify("message" in input ? input.message : "");
    expect(turn).toContain("id: U01\\ndisplay_name: alice\\nreal_name: Alice Doe\\n</sender>");
    expect(turn).not.toContain("alice@example.com");
    expect(input.auth?.attributes).toMatchObject({ full_name: "Alice Doe" });
  });

  it("starts the session of a mention that starts its thread without looking for one", async () => {
    const channel = slackChannel({ credentials: { botToken: "xoxb-test" } });
    const runtime: Runtime = {
      createSession: vi.fn().mockResolvedValue({ events: new ReadableStream(), sessionId: "s1" }),
      dispatchContinuation: vi.fn().mockResolvedValue({ sessionId: "s1", status: "accepted" }),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      resolveContinuation: vi.fn(),
    };
    const operations = createChannelOperations<SlackChannelState>({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });
    const thread = { continuationToken: "slack:C01:1700000000.000001" };

    await postWith(channel, mention({ ts: "1700000000.000001" }), operations);
    expect(runtime.createSession).toHaveBeenCalledWith(expect.objectContaining(thread));
    expect(runtime.dispatchContinuation).not.toHaveBeenCalled();

    await postWith(
      channel,
      mention({ ts: "1700000000.000002", threadTs: "1700000000.000001" }),
      operations,
    );
    expect(runtime.dispatchContinuation).toHaveBeenCalledWith(expect.objectContaining(thread));
    expect(runtime.createSession).toHaveBeenCalledOnce();
  });

  it("sends a mention to its session while Slack is still confirming the acknowledgement", async () => {
    const acknowledged = Promise.withResolvers<Response>();
    const answer = fetchMock.getMockImplementation() as (
      request: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (request: string | URL | Request, init?: RequestInit) =>
      String(request).endsWith("assistant.threads.setStatus")
        ? await acknowledged.promise
        : await answer(request, init),
    );
    let statusPending = false;
    const send = vi.fn(async () => {
      statusPending = slackCalls("assistant.threads.setStatus").length === 1;
      acknowledged.resolve(Response.json({ ok: true }));
      return { sessionId: "s1" };
    });

    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      mention({ ts: "1700000000.000001" }),
      send,
    );

    expect(send).toHaveBeenCalledOnce();
    expect(statusPending).toBe(true);
  });

  it("uses an authored resolve instead of the built-in users.info cache", async () => {
    const resolve = vi.fn(async ({ userId }: { readonly userId: string }) => ({
      realName: `cached-${userId}`,
      email: "alice@example.com",
    }));
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      messageContext: { users: { email: true, resolve } },
      onAppMention: () => ({ auth: null }),
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(channel, mention({ ts: "1700000000.000001" }), send);

    expect(resolve).toHaveBeenCalledWith({ userId: "U01", teamId: "T01" }, expect.any(Function));
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    expect(JSON.stringify("message" in input ? input.message : "")).toContain(
      "id: U01\\nreal_name: cached-U01\\nemail: alice@example.com\\n</sender>",
    );
    expect(fetchMock.mock.calls.map(([request]) => String(request))).not.toContainEqual(
      expect.stringContaining("users.info"),
    );
  });

  it("looks up no profiles when the option is off", async () => {
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
    });

    await firePost(channel, mention({ ts: "1700000000.000001" }));

    expect(fetchMock.mock.calls.map(([request]) => String(request))).not.toContainEqual(
      expect.stringContaining("users.info"),
    );
  });
});

describe("slackChannel thread history", () => {
  it("adds earlier replies as history when a mention starts the thread's session", async () => {
    const threadTs = "1700000000.000001";
    const currentTs = "1700000000.000004";
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.includes("conversations.replies"))
        return Response.json({
          messages: [
            { text: "Daily report?", thread_ts: threadTs, ts: threadTs, user: "U_ROOT" },
            {
              app_id: "A01",
              bot_id: "B_AGENT",
              text: "Deploys are green.",
              thread_ts: threadTs,
              ts: "1700000000.000002",
              user: "U_BOT",
            },
            { text: "Thanks!", thread_ts: threadTs, ts: "1700000000.000003", user: "U_OTHER" },
            { text: "Any flakes?", thread_ts: threadTs, ts: currentTs, user: "U_CURRENT" },
          ],
          ok: true,
        });
      if (url.includes("conversations.info"))
        return Response.json({ channel: { is_private: false }, ok: true });
      return Response.json({ ok: true, ts: "1700000001.000001" });
    });
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
      threadContext: {},
    });
    const event = {
      channel: "C01",
      event_ts: currentTs,
      text: "Any flakes?",
      thread_ts: threadTs,
      ts: currentTs,
      type: "app_mention",
      user: "U_CURRENT",
    };
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          api_app_id: "A01",
          authorizations: [{ is_bot: true, user_id: "U_BOT" }],
          event,
          event_id: "EvHistory",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
      async () => undefined,
    );

    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    expect(JSON.stringify("message" in input ? input.message : "")).not.toContain(
      "<slack_thread_context>",
    );
    const history = "history" in input ? input.history : undefined;
    expect(history?.map(({ id, role }) => ({ id, role }))).toEqual([
      { id: threadTs, role: "user" },
      { id: "1700000000.000002", role: "assistant" },
      { id: "1700000000.000003", role: "user" },
    ]);
    expect(history?.[0]?.text).toContain("id: U_ROOT");
    expect(history?.[1]?.text).toBe("Deploys are green.");
  });

  it("overlaps conversations.info, conversations.replies, and resolveSession before sending a thread reply", async () => {
    const threadTs = "1700000000.000001";
    const currentTs = "1700000000.000002";
    const info = Promise.withResolvers<Response>();
    const replies = Promise.withResolvers<Response>();
    const session = Promise.withResolvers<undefined>();
    const started: string[] = [];
    const release = () => {
      if (
        started.includes("conversations.info") &&
        started.includes("conversations.replies") &&
        started.includes("resolveSession")
      ) {
        info.resolve(Response.json({ channel: { is_private: false }, ok: true }));
        replies.resolve(
          Response.json({
            messages: [
              { text: "Root question", thread_ts: threadTs, ts: threadTs, user: "U_ROOT" },
              { text: "Follow up", thread_ts: threadTs, ts: currentTs, user: "U_CURRENT" },
            ],
            ok: true,
          }),
        );
        session.resolve(undefined);
      }
    };

    let repliesCount = 0;
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.includes("conversations.info")) {
        started.push("conversations.info");
        release();
        return await info.promise;
      }
      if (url.includes("conversations.replies")) {
        repliesCount += 1;
        started.push("conversations.replies");
        release();
        return await replies.promise;
      }
      return Response.json({ ok: true, ts: "1700000001.000001" });
    });

    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
      threadContext: {},
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          api_app_id: "A01",
          authorizations: [{ is_bot: true, user_id: "U_BOT" }],
          event: {
            channel: "C01",
            event_ts: currentTs,
            text: "Follow up",
            thread_ts: threadTs,
            ts: currentTs,
            type: "app_mention",
            user: "U_CURRENT",
          },
          event_id: "EvOverlap",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
      () => {
        started.push("resolveSession");
        release();
        return session.promise;
      },
    );

    expect(repliesCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]! as [
      string,
      ObservedChannelDelivery<SlackChannelState> & StartsNewAddressOption,
    ];
    expect(input[startsNewAddress]).toBe(true);
    expect(input.state?.audience).toBe("public");
    expect("history" in input ? input.history : undefined).toEqual([
      expect.objectContaining({ id: threadTs, role: "user" }),
    ]);
  });

  it("does not mark a thread reply as starting a new address when resolveSession finds an existing session", async () => {
    const threadTs = "1700000000.000100";
    const replyTs = "1700000000.000200";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/conversations.info")) {
          return Response.json({
            channel: { id: "C01", is_channel: true, is_private: false },
            ok: true,
          });
        }
        if (url.includes("/conversations.replies")) {
          return Response.json({
            messages: [
              { text: "Original", ts: threadTs, user: "U01" },
              { text: "<@UBOT> follow up", ts: replyTs, user: "U01" },
            ],
            ok: true,
          });
        }
        if (url.includes("/users.info")) {
          return Response.json({
            ok: true,
            user: { id: "U01", name: "alice", profile: { display_name: "Alice" } },
          });
        }
        return Response.json({ ok: true });
      }),
    );

    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      threadContext: {},
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          authorizations: [{ user_id: "UBOT" }],
          event: {
            channel: "C01",
            text: "<@UBOT> follow up",
            thread_ts: threadTs,
            ts: replyTs,
            type: "app_mention",
            user: "U01",
          },
          event_id: "EvExistingThread",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
      () => Promise.resolve({ id: "s1" }),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]! as [
      string,
      ObservedChannelDelivery<SlackChannelState> & StartsNewAddressOption,
    ];
    expect(input[startsNewAddress]).toBeUndefined();
  });

  it("deduplicates threadContext since last-agent-reply across rapid and out-of-order deliveries inside deliver()", async () => {
    const threadTs = "1700000000.000001";
    const m2Ts = "1700000000.000002";
    const m3Ts = "1700000000.000003";
    const m4Ts = "1700000000.000004";
    const m5Ts = "1700000000.000005";
    const m6Ts = "1700000000.000006";
    let threadReplies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.includes("conversations.replies")) {
        return Response.json({ messages: threadReplies, ok: true });
      }
      if (url.includes("conversations.info")) {
        return Response.json({ channel: { is_private: false }, ok: true });
      }
      return Response.json({ ok: true, ts: "1700000099.000001" });
    });

    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
      onMessage: () => ({ auth: null }),
      threadContext: { since: "last-agent-reply" },
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel.");
    const sessionState = structuredClone(channel.adapter.state ?? {});
    const deliverIntoSession = async (input: ObservedChannelDelivery<SlackChannelState>) => {
      const result = await channel.adapter.deliver!(
        {
          auth: null,
          message: "message" in input ? input.message : undefined,
          state: input.state,
        },
        {
          ctx: undefined as never,
          session: { auth: { current: null, initiator: null, steeredBy: [] } } as never,
          state: sessionState,
        },
      );
      return result?.message;
    };
    const postEvent = async (
      event: Record<string, unknown>,
      eventId: string,
      existingSession: { id: string } | undefined,
    ) => {
      const send = vi.fn().mockResolvedValue({ id: "s1" });
      await firePost(
        channel,
        signed(
          JSON.stringify({
            api_app_id: "A01",
            authorizations: [{ is_bot: true, user_id: "U_BOT" }],
            event,
            event_id: eventId,
            team_id: "T01",
            type: "event_callback",
          }),
        ),
        send,
        async () => existingSession,
      );
      const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
      return input;
    };

    const m1 = { text: "<@U_BOT> start", thread_ts: threadTs, ts: threadTs, user: "U_ALICE" };
    const m2 = { text: "unmentioned note", thread_ts: threadTs, ts: m2Ts, user: "U_BOB" };
    const m3 = { text: "first follow-up", thread_ts: threadTs, ts: m3Ts, user: "U_ALICE" };
    const m4 = { text: "second follow-up", thread_ts: threadTs, ts: m4Ts, user: "U_ALICE" };
    const m5 = { text: "concurrent five", thread_ts: threadTs, ts: m5Ts, user: "U_ALICE" };
    const m6 = { text: "concurrent six", thread_ts: threadTs, ts: m6Ts, user: "U_ALICE" };

    threadReplies = [m1];
    const in1 = await postEvent({ ...m1, channel: "C01", type: "app_mention" }, "EvM1", undefined);
    const d1 = await deliverIntoSession(in1);
    expect(String(d1)).not.toContain("<slack_thread_context>");

    threadReplies = [m1, m2, m3];
    const in3 = await postEvent({ ...m3, channel: "C01", type: "message" }, "EvM3", { id: "s1" });
    const d3 = await deliverIntoSession(in3);
    expect(String(d3)).toContain("<slack_thread_context>");
    expect(String(d3)).toContain("unmentioned note");
    expect(String(d3)).not.toContain("start");
    expect(Reflect.get(sessionState, "pendingThreadContext")).toBeNull();

    threadReplies = [m1, m2, m3, m4];
    const in4 = await postEvent({ ...m4, channel: "C01", type: "message" }, "EvM4", { id: "s1" });
    const d4 = await deliverIntoSession(in4);
    expect(String(d4)).not.toContain("<slack_thread_context>");
    expect(String(d4)).toContain("second follow-up");

    threadReplies = [m1, m2, m3, m4, m5];
    const in5 = await postEvent({ ...m5, channel: "C01", type: "message" }, "EvM5", { id: "s1" });
    threadReplies = [m1, m2, m3, m4, m5, m6];
    const in6 = await postEvent({ ...m6, channel: "C01", type: "message" }, "EvM6", { id: "s1" });
    const d6 = await deliverIntoSession(in6);
    expect(String(d6)).toContain("<slack_thread_context>");
    expect(String(d6)).toContain("concurrent five");
    expect(String(d6)).not.toContain("second follow-up");
    const d5 = await deliverIntoSession(in5);
    expect(String(d5)).not.toContain("<slack_thread_context>");
    expect(String(d5)).toContain("concurrent five");

    const multipart = await channel.adapter.deliver!(
      {
        auth: null,
        message: [
          { text: "check file", type: "text" },
          { data: "abc", mediaType: "image/png", type: "file" },
        ],
        state: {
          pendingThreadContext: [{ text: "new unseen message", ts: "1700000000.000007" }],
          triggeringMessageTs: "1700000000.000008",
        } as never,
      },
      {
        ctx: undefined as never,
        session: { auth: { current: null, initiator: null, steeredBy: [] } } as never,
        state: sessionState,
      },
    );
    expect(multipart?.message).toEqual([
      {
        text: "<slack_thread_context>\nnew unseen message\n</slack_thread_context>\n\ncheck file",
        type: "text",
      },
      { data: "abc", mediaType: "image/png", type: "file" },
    ]);
  });

  it("passes every send option from a generic event's send", async () => {
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      async onEvent(ctx) {
        await ctx.send("follow up", {
          auth: null,
          context: ["Alice reacted with :eyes:."],
          history: [{ role: "user", text: "Earlier question" }],
          idempotencyKey: "slack:EvReaction",
          outputSchema: { type: "object" },
          target: { channelId: "C01", threadTs: "1700000000.000001" },
          title: "Reaction follow-up",
          turnPolicy: "queue",
        });
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          event: { type: "reaction_added", user: "U01" },
          event_id: "EvReaction",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
    );

    expect(send).toHaveBeenCalledWith(
      "C01:1700000000.000001",
      expect.objectContaining({
        context: ["Alice reacted with :eyes:."],
        history: [{ role: "user", text: "Earlier question" }],
        idempotencyKey: "slack:EvReaction",
        outputSchema: { type: "object" },
        title: "Reaction follow-up",
        turnPolicy: "queue",
      }),
    );
  });

  it.each<{ message: SlackPostInput; expected: Record<string, unknown> }>([
    { message: { markdown: "*Alice's update*" }, expected: { markdown_text: "*Alice's update*" } },
    { message: { text: "Alice's update" }, expected: { text: "Alice's update" } },
    {
      message: {
        text: "Alice's report",
        files: [{ data: Buffer.from("report"), filename: "report.txt" }],
      },
      expected: { text: "Alice's report" },
    },
    {
      message: { blocks: [{ type: "divider" }], text: "Update" },
      expected: { blocks: [{ type: "divider" }], text: "Update" },
    },
    {
      message: { card: Card({ children: [CardText("Update")] }), fallbackText: "Notification" },
      expected: {
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "Update" } }],
        text: "Notification",
      },
    },
  ])(
    "posts an initial $message message and routes the turn under its root",
    async ({ message, expected }) => {
      const channel = slackChannel({
        credentials: { botToken: "xoxb-test" },
        async onEvent(ctx) {
          await ctx.send("follow up", {
            auth: null,
            target: { channelId: "C01", initialMessage: message },
          });
        },
      });
      const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
      await firePost(
        channel,
        signed(
          JSON.stringify({
            event: { type: "reaction_added", user: "U01" },
            event_id: "EvInitial",
            team_id: "T01",
            type: "event_callback",
          }),
        ),
        send,
      );
      expect(slackCalls("chat.postMessage")).toEqual([
        expect.objectContaining({ channel: "C01", ...expected }),
      ]);
      expect(slackCalls("chat.postMessage")[0]).not.toHaveProperty("thread_ts");
      expect(send).toHaveBeenCalledWith("C01:1700000001.000001", expect.anything());
      if (message.files?.length) {
        expect(slackCalls("files.completeUploadExternal")).toEqual([
          expect.objectContaining({ channel_id: "C01", thread_ts: "1700000001.000001" }),
        ]);
        expect(
          fetchMock.mock.calls.findIndex(([url]) => String(url).endsWith("chat.postMessage")),
        ).toBeLessThan(
          fetchMock.mock.calls.findIndex(([url]) =>
            String(url).endsWith("files.getUploadURLExternal"),
          ),
        );
      }
    },
  );

  it("rejects a generic event send's invalid key before posting its initial message", async () => {
    let sendError: unknown;
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      async onEvent(ctx) {
        sendError = await ctx
          .send("follow up", {
            auth: null,
            idempotencyKey: "",
            target: {
              channelId: "C01",
              initialMessage: { card: Card({ children: [CardText("Alice reacted.")] }) },
            },
          })
          .catch((error: unknown) => error);
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          event: { type: "reaction_added", user: "U01" },
          event_id: "EvReaction",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
    );

    expect(sendError).toEqual(
      expect.objectContaining({ message: expect.stringContaining("idempotencyKey") }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("slackChannel attachments", () => {
  it("fills a Slack Connect file stub through files.info before sending the turn", async () => {
    const fileId = "F123ABC456";
    const fileUrl = `https://files.slack.com/files-pri/T01-${fileId}/screenshot.png`;
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.endsWith("files.info")) {
        return Response.json({
          file: { id: fileId, mimetype: "image/png", name: "screenshot.png", url_private: fileUrl },
          ok: true,
        });
      }
      if (url.includes("conversations.info"))
        return Response.json({ channel: { is_private: false }, ok: true });
      return Response.json({ ok: true, ts: "1700000001.000001" });
    });
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      channel,
      signed(
        JSON.stringify({
          api_app_id: "A01",
          authorizations: [{ is_bot: true, user_id: "U_BOT" }],
          event: {
            channel: "C01",
            event_ts: "1700000000.000001",
            files: [
              {
                created: 0,
                file_access: "check_file_info",
                id: fileId,
                mode: "file_access",
                timestamp: 0,
                user: "",
              },
            ],
            text: "what does this screenshot show?",
            ts: "1700000000.000001",
            type: "app_mention",
            user: "U_CURRENT",
          },
          event_id: "EvFileStub",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
      async () => undefined,
    );

    expect(slackCalls("files.info")).toEqual([{ file: fileId }]);
    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    const message = "message" in input ? input.message : [];
    const filePart = Array.isArray(message)
      ? message.find((part) => part.type === "file")
      : undefined;
    expect(filePart).toMatchObject({
      filename: "screenshot.png",
      mediaType: "image/png",
      type: "file",
    });
    if (filePart?.type !== "file") throw new Error("Expected a file part.");
    expect((filePart.data as URL).href).toBe(fileUrl);
  });
});

describe("slackChannel message status and guidance", () => {
  const guidance = "This reply doesn't mention you. Answer only if it's meant for you.";

  function channelMessage(input: { readonly ts: string; readonly threadTs?: string }): Request {
    return signed(
      JSON.stringify({
        api_app_id: "A01",
        authorizations: [{ is_bot: true, user_id: "U_BOT" }],
        event: {
          channel: "C01",
          channel_type: "channel",
          text: "Alice, I can take the rollback.",
          ...(input.threadTs !== undefined && { thread_ts: input.threadTs }),
          ts: input.ts,
          type: "message",
          user: "U_BOB",
        },
        event_id: `Ev${input.ts}`,
        team_id: "T01",
        type: "event_callback",
      }),
    );
  }
  const rootTs = "1700000000.000001";
  const threadReply = () => channelMessage({ ts: "1700000000.000003", threadTs: rootTs });

  it("follows served threads with the documented onMessage hook", async () => {
    const followGuidance =
      "You are part of this Slack thread, so you see replies people send each other. This " +
      "reply doesn't mention you. Answer only if it's meant for you; otherwise call `no_reply`.";
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      async onMessage(ctx, message) {
        if (message.author?.isBot !== false) return null;
        const auth = defaultSlackAuth(message, ctx);
        const isDirectMessage = message.raw.channel_type === "im";
        if (ctx.isBotMentioned() || ctx.slack.codeChannel || isDirectMessage) return { auth };
        if (ctx.edit || (message.threadTs !== message.ts && (await ctx.isSubscribed()))) {
          return { auth, status: "deferred", guidance: followGuidance };
        }
        return null;
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const noSession = async () => undefined;

    await firePost(channel, threadReply(), send);
    await firePost(channel, channelMessage({ ts: "1700000000.000005" }), send);
    await firePost(
      channel,
      channelMessage({ ts: "1700000000.000007", threadTs: "1700000000.000006" }),
      send,
      noSession,
    );
    const root = {
      text: "Who can take the rollback?",
      thread_ts: rootTs,
      ts: rootTs,
      user: "U_BOB",
    };
    await firePost(
      channel,
      signed(
        JSON.stringify({
          api_app_id: "A01",
          authorizations: [{ is_bot: true, user_id: "U_BOT" }],
          event: {
            channel: "C01",
            channel_type: "channel",
            message: { ...root, text: "Who can take the rollback today?", edited: { ts: "1.9" } },
            previous_message: root,
            subtype: "message_changed",
            ts: "1700000000.000009",
            type: "message",
          },
          event_id: "EvRootEdit",
          team_id: "T01",
          type: "event_callback",
        }),
      ),
      send,
    );

    const deliveries = send.mock.calls as [string, ObservedChannelDelivery<SlackChannelState>][];
    expect(deliveries.map(([address]) => address)).toEqual([`C01:${rootTs}`, `C01:${rootTs}`]);
    for (const [, input] of deliveries) {
      expect(input.auth?.principalId).toBe("slack:T01:U_BOB");
      expect("message" in input && input.message).toEqual(
        expect.stringContaining(`<guidance>\n${followGuidance}\n</guidance>`),
      );
    }
    expect("message" in deliveries[1]![1] && deliveries[1]![1].message).toEqual(
      expect.stringContaining("<slack_message_edit>"),
    );
    expect(slackCalls("assistant.threads.setStatus")).toEqual([]);
  });

  it.each<{
    name: string;
    request: () => Request;
    status: "immediate" | "deferred";
    steps?: readonly SlackTurnStep[];
    trace: string;
  }>([
    {
      name: "deferred reply",
      request: threadReply,
      status: "deferred",
      trace: "post turn model tool model:Thinking...",
    },
    {
      name: "immediate reply",
      request: threadReply,
      status: "immediate",
      trace: "post:Thinking... turn:Thinking... model tool:Get weather model",
    },
    {
      name: "deferred mention",
      request: () => mention({ ts: "1700000000.000004", threadTs: "1700000000.000001" }),
      status: "deferred",
      trace: "post:Thinking... turn model tool model:Thinking...",
    },
    {
      name: "deferred reply with a hidden tool",
      request: threadReply,
      status: "deferred",
      steps: ["turn", "model", "hidden", "model", "no_reply", "end"],
      trace: "post turn model hidden model no_reply end:",
    },
    {
      name: "deferred reply with a hidden tool, then a real one",
      request: threadReply,
      status: "deferred",
      steps: ["turn", "model", "hidden", "model", "tool", "model"],
      trace: "post turn model hidden model tool model:Thinking...",
    },
    {
      name: "immediate reply with a hidden tool",
      request: threadReply,
      status: "immediate",
      steps: ["turn", "model", "hidden", "model"],
      trace: "post:Thinking... turn:Thinking... model hidden model",
    },
  ])("$name", async ({ request, status, steps = ["turn", "model", "tool", "model"], trace }) => {
    const edits: unknown[] = [];
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onMessage: (ctx) => {
        edits.push(ctx.edit);
        return { auth: null, guidance, status };
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const statuses = () =>
      slackCalls("assistant.threads.setStatus").map(({ status }) => String(status));

    await firePost(channel, request(), send);
    const observed = [["post", ...statuses()].join(":")];
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    const harness = slackRenderingHarness(channel, {
      channelId: "C01",
      teamId: "T01",
      threadTs: "1700000000.000001",
    });
    await harness.deliver(input);
    for (const step of steps) {
      const before = statuses().length;
      await harness.step(step);
      observed.push([step, ...statuses().slice(before)].join(":"));
    }

    expect(observed.join(" ")).toBe(trace);
    expect(edits).toEqual([undefined]);
    expect("message" in input && input.message).toEqual(
      expect.stringContaining(`<guidance>\n${guidance}\n</guidance>`),
    );
  });

  it("sends a hook's turnPolicy with its message, in place of the channel's", async () => {
    const turnPolicy = { mode: "steer", principal: "retain" } as const;
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(
      slackChannel({
        credentials: { botToken: "xoxb-test" },
        turnPolicy: "queue",
        onAppMention: () => ({ auth: null, turnPolicy }),
      }),
      mention({ ts: "1700000000.000001" }),
      send,
    );

    expect(send.mock.calls[0]![1]).toMatchObject({ turnPolicy });
  });

  it("finishes a channel message's received acknowledgement before sending its turn", async () => {
    const status = Promise.withResolvers<void>();
    const answer = fetchMock.getMockImplementation() as (
      request: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (request: string | URL | Request, init?: RequestInit) => {
      if (String(request).endsWith("assistant.threads.setStatus")) await status.promise;
      return answer(request, init);
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    const posted = firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" }, onMessage: () => ({ auth: null }) }),
      threadReply(),
      send,
    );
    await vi.waitFor(() => expect(slackCalls("assistant.threads.setStatus")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(send).not.toHaveBeenCalled();
    status.resolve();
    await posted;

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("writes a turn's status without holding the turn, and posts the reply after it", async () => {
    const slack = Promise.withResolvers<void>();
    const answer = fetchMock.getMockImplementation() as (
      request: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (request: string | URL | Request, init?: RequestInit) => {
      if (String(request).endsWith("assistant.threads.setStatus")) await slack.promise;
      return answer(request, init);
    });
    const background: Promise<unknown>[] = [];
    const harness = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      { channelId: "C01", teamId: "T01", threadTs: "1700000000.000001" },
      { waitUntil: (promise) => void background.push(promise) },
    );
    const operations = () =>
      fetchMock.mock.calls
        .map(([request]) => String(request).replace("https://slack.com/api/", ""))
        .filter((operation) => operation !== "chat.getPermalink");

    await harness.step("turn");
    await harness.step("model");
    expect(background).toHaveLength(2);
    const replied = harness.event({
      type: "content.completed",
      data: { kind: "text", phase: "reply", value: "Sunny.", runId: "r1", partId: "p1" },
      scope: { runId: "r1", turnId: "t1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(operations()).toEqual(["agents.sessions.setStatus", "assistant.threads.setStatus"]);
    slack.resolve();
    await replied;
    await Promise.all(background);

    expect(operations()).toEqual([
      "agents.sessions.setStatus",
      "assistant.threads.setStatus",
      "chat.postMessage",
    ]);
  });

  it("overlaps chat.getPermalink with an in-flight status write when completing without deltas", async () => {
    const status = Promise.withResolvers<void>();
    const permalink = Promise.withResolvers<void>();
    const answer = fetchMock.getMockImplementation() as (
      request: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    let permalinkStarted = false;
    fetchMock.mockImplementation(async (request: string | URL | Request, init?: RequestInit) => {
      if (String(request).endsWith("assistant.threads.setStatus")) await status.promise;
      if (String(request).endsWith("chat.getPermalink")) {
        permalinkStarted = true;
        permalink.resolve();
      }
      return answer(request, init);
    });
    const background: Promise<unknown>[] = [];
    const harness = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      { channelId: "C01", teamId: "T01", threadTs: "1700000000.000001" },
      { waitUntil: (promise) => void background.push(promise) },
    );

    await harness.step("turn");
    const replied = harness.event({
      type: "content.completed",
      data: { kind: "text", phase: "reply", value: "Sunny.", runId: "r1", partId: "p1" },
      scope: { runId: "r1", turnId: "t1" },
    });
    await permalink.promise;
    expect(permalinkStarted).toBe(true);
    status.resolve();
    await replied;
    await Promise.all(background);

    const permalinks = fetchMock.mock.calls.filter(([request]) =>
      String(request).endsWith("chat.getPermalink"),
    );
    expect(permalinks).toHaveLength(1);
  });

  it.each([
    { name: "off by default", unfurls: undefined, links: "false", media: "false" },
    { name: "link opt-in", unfurls: { unfurlLinks: true }, links: "true", media: "false" },
    { name: "media opt-in", unfurls: { unfurlMedia: true }, links: "false", media: "true" },
  ])(
    "sends Slack preview flags for a completed reply: $name",
    async ({ unfurls, links, media }) => {
      const harness = slackRenderingHarness(
        slackChannel({ credentials: { botToken: "xoxb-test" }, ...(unfurls && { unfurls }) }),
        { channelId: "C01", teamId: "T01", threadTs: "1700000000.000001" },
      );
      const reply = "See https://example.com/report";

      await harness.event({
        type: "content.completed",
        data: { kind: "text", phase: "reply", value: reply, runId: "r1", partId: "p1" },
        scope: { runId: "r1", turnId: "t1" },
      });

      expect(slackCalls("chat.postMessage")).toEqual([
        expect.objectContaining({ markdown_text: reply, unfurl_links: links, unfurl_media: media }),
      ]);
    },
  );

  it("lets a thread post override the configured preview defaults", async () => {
    const harness = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" }, unfurls: { unfurlLinks: true } }),
      { channelId: "C01", teamId: "T01", threadTs: "1700000000.000001" },
    );

    await harness.channel.thread.post({
      markdown: "See https://example.com/image.png",
      unfurlLinks: false,
      unfurlMedia: true,
    });

    expect(slackCalls("chat.postMessage")).toEqual([
      expect.objectContaining({ unfurl_links: "false", unfurl_media: "true" }),
    ]);
  });

  function deleteThreadRoot() {
    const respond = fetchMock.getMockImplementation() as typeof fetch;
    fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) =>
      String(url).endsWith("chat.getPermalink")
        ? Response.json({ ok: false, error: "message_not_found" })
        : respond(url, init),
    );
  }

  it("does not post a failure notice to a deleted thread or block posts elsewhere", async () => {
    deleteThreadRoot();
    const { channel, event } = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      { channelId: "C01", threadTs: "1.0" },
    );
    await channel.slack.request("chat.postMessage", {
      channel: "C02",
      thread_ts: "1.0",
      text: "Elsewhere",
    });
    await event({ type: "turn.settled", data: { outcome: "failed", turnId: "t1" } });

    expect(slackCalls("chat.postMessage")).toEqual([
      { channel: "C02", thread_ts: "1.0", text: "Elsewhere" },
    ]);
    expect(slackCalls("chat.getPermalink")).toEqual([{ channel: "C01", message_ts: "1.0" }]);
  });

  it("does not share files to a missing root after an upload to another thread", async () => {
    const { channel } = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      { channelId: "C01", threadTs: "1.0" },
    );
    const files = [{ filename: "notes.txt", data: Buffer.from("Notes") }];
    await channel.slack.uploadFiles(files, { threadTs: "2.0" });
    deleteThreadRoot();
    await channel.slack.request("files.completeUploadExternal", {
      channel_id: "C01",
      thread_ts: "1.0",
      files: [{ id: "F02" }],
    });
    await channel.thread.post({ text: "Updated notes", files });

    expect(slackCalls("files.getUploadURLExternal")).toHaveLength(1);
    expect(slackCalls("files.completeUploadExternal")).toEqual([
      expect.objectContaining({ thread_ts: "2.0" }),
    ]);
  });

  it.each(["thread.post", "files.completeUploadExternal"])(
    "keeps the final reply threaded when the root is deleted after a file shared via %s",
    async (method) => {
      const { channel, event } = slackRenderingHarness(
        slackChannel({ credentials: { botToken: "xoxb-test" } }),
        { channelId: "C01", threadTs: "1.0" },
      );
      if (method === "thread.post") {
        await channel.thread.post({
          text: "Notes",
          files: [{ filename: "notes.txt", data: Buffer.from("Notes") }],
        });
      } else {
        await channel.slack.request(method, {
          channel_id: "C01",
          thread_ts: "1.0",
          files: [{ id: "F01" }],
        });
      }
      deleteThreadRoot();
      await event({
        type: "content.completed",
        data: { kind: "text", phase: "reply", value: "Done.", runId: "r1", partId: "p1" },
        scope: { runId: "r1", turnId: "t1" },
      });

      expect(slackCalls("files.completeUploadExternal")).toEqual([
        expect.objectContaining({ channel_id: "C01", thread_ts: "1.0" }),
      ]);
      expect(slackCalls("chat.postMessage")).toEqual([
        expect.objectContaining({ markdown_text: "Done.", thread_ts: "1.0" }),
      ]);
      expect(slackCalls("chat.getPermalink")).toHaveLength(1);
    },
  );

  it("prefetches chat.getPermalink on the first text delta and reuses it for that run's final reply", async () => {
    const background: Promise<unknown>[] = [];
    const harness = slackRenderingHarness(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      { channelId: "C01", teamId: "T01", threadTs: "1700000000.000001" },
      { waitUntil: (promise) => void background.push(promise) },
    );

    await harness.event({
      type: "content.delta",
      data: { delta: "Sun", kind: "text", partId: "p1" },
      scope: { runId: "r1", turnId: "t1" },
    });
    const permalinksAfterDelta = fetchMock.mock.calls.filter(([request]) =>
      String(request).endsWith("chat.getPermalink"),
    );
    expect(permalinksAfterDelta).toHaveLength(1);

    await harness.event({
      type: "content.completed",
      data: { kind: "text", phase: "reply", value: "Sunny.", runId: "r1", partId: "p1" },
      scope: { runId: "r1", turnId: "t1" },
    });
    await Promise.all(background);

    const permalinksAfterReply = fetchMock.mock.calls.filter(([request]) =>
      String(request).endsWith("chat.getPermalink"),
    );
    expect(permalinksAfterReply).toHaveLength(1);
    const posts = fetchMock.mock.calls.filter(([request]) =>
      String(request).endsWith("chat.postMessage"),
    );
    expect(posts).toHaveLength(1);
  });
});

describe("slackChannel message edits", () => {
  const rootTs = "1700000000.000001";

  function edited(input: {
    readonly channelType?: "channel" | "im";
    readonly previousText?: string;
    readonly text: string;
  }): Request {
    const message = { text: input.text, thread_ts: rootTs, ts: "1700000000.000002", user: "U01" };
    return signed(
      JSON.stringify({
        api_app_id: "A01",
        authorizations: [{ is_bot: true, user_id: "U_BOT" }],
        event: {
          channel: "C01",
          channel_type: input.channelType ?? "channel",
          message: { ...message, edited: { ts: "1700000000.000009", user: "U01" } },
          ...(input.previousText !== undefined && {
            previous_message: { ...message, text: input.previousText },
          }),
          subtype: "message_changed",
          ts: "1700000000.000009",
          type: "message",
        },
        event_id: `EvEdit:${input.text}`,
        team_id: "T01",
        type: "event_callback",
      }),
    );
  }

  it("sends an edited mention to the thread's session as a diff, showing no status", async () => {
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      edited({ previousText: "<@U_BOT> weather in Pari?", text: "<@U_BOT> weather in Paris?" }),
      send,
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [address, input] = send.mock.calls[0]! as [
      string,
      ObservedChannelDelivery<SlackChannelState>,
    ];
    expect(address).toBe(`C01:${rootTs}`);
    expect(input).toMatchObject({ state: { quiet: true } });
    expect(input).not.toHaveProperty("turnPolicy");
    expect(input).not.toHaveProperty("title");
    expect("message" in input && input.message).toEqual(
      expect.stringContaining(
        "<diff>\n-<@U_BOT> weather in Pari?\n+<@U_BOT> weather in Paris?\n</diff>",
      ),
    );
    expect(slackCalls("assistant.threads.setStatus")).toEqual([]);
  });

  it("ignores an edit in a thread without a session", async () => {
    const send = vi.fn();

    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      edited({ text: "<@U_BOT> weather in Paris?" }),
      send,
      async () => undefined,
    );

    expect(send).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops an edit to a message not addressed to the agent unless onMessageEdited takes it", async () => {
    const request = () => edited({ previousText: "Lunch?", text: "Lunch at noon?" });
    const dropped = vi.fn();
    await firePost(slackChannel({ credentials: { botToken: "xoxb-test" } }), request(), dropped);
    expect(dropped).not.toHaveBeenCalled();

    const onMessageEdited = vi.fn<NonNullable<SlackChannelConfig["onMessageEdited"]>>(() => ({
      auth: null,
    }));
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" }, onMessageEdited }),
      request(),
      send,
    );

    expect(onMessageEdited.mock.calls[0]?.[1]).toMatchObject({
      editedTs: "1700000000.000009",
      message: { text: "Lunch at noon?", ts: "1700000000.000002" },
      previousText: "Lunch?",
    });
    expect(send).toHaveBeenCalledWith(`C01:${rootTs}`, expect.anything());
  });

  it("sends an edit that removes the bot mention, which the model sees as unmentioned", async () => {
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      edited({ previousText: "<@U_BOT> can you review?", text: "<@U_ALICE> can you review?" }),
      send,
    );

    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    expect("message" in input && input.message).toEqual(
      expect.stringContaining("<bot>\nid: U_BOT\nmentioned: false\n</bot>"),
    );
  });

  type MessageHook = "onAppMention" | "onDirectMessage" | "onMessage" | "onMessageEdited";
  const allHooks: readonly MessageHook[] = ["onAppMention", "onDirectMessage", "onMessage"];
  const mentionEdit = { previousText: "<@U_BOT> hi", text: "<@U_BOT> hello" };
  const dmEdit = { channelType: "im", previousText: "hi", text: "hello" } as const;
  const otherEdit = { previousText: "Lunch?", text: "Lunch at noon?" };

  it.each<{
    name: string;
    edit: Parameters<typeof edited>[0];
    hooks: readonly MessageHook[];
    reached: MessageHook | "default" | null;
  }>([
    {
      name: "mention edit to onAppMention",
      edit: mentionEdit,
      hooks: allHooks,
      reached: "onAppMention",
    },
    {
      name: "mention edit to onMessage",
      edit: mentionEdit,
      hooks: ["onDirectMessage", "onMessage"],
      reached: "onMessage",
    },
    {
      name: "mention edit to the default",
      edit: mentionEdit,
      hooks: ["onDirectMessage"],
      reached: "default",
    },
    {
      name: "DM edit to onDirectMessage",
      edit: dmEdit,
      hooks: allHooks,
      reached: "onDirectMessage",
    },
    {
      name: "DM edit to onMessage",
      edit: dmEdit,
      hooks: ["onAppMention", "onMessage"],
      reached: "onMessage",
    },
    { name: "DM edit to the default", edit: dmEdit, hooks: ["onAppMention"], reached: "default" },
    { name: "other edit to onMessage", edit: otherEdit, hooks: allHooks, reached: "onMessage" },
    {
      name: "other edit, ignored",
      edit: otherEdit,
      hooks: ["onAppMention", "onDirectMessage"],
      reached: null,
    },
    {
      name: "DM mention edit to onDirectMessage",
      edit: { ...dmEdit, previousText: "<@U_BOT> hi", text: "<@U_BOT> hello" },
      hooks: allHooks,
      reached: "onDirectMessage",
    },
    {
      name: "onMessageEdited before onMessage",
      edit: mentionEdit,
      hooks: ["onMessage", "onMessageEdited"],
      reached: "onMessageEdited",
    },
  ])("$name", async ({ edit, hooks, reached }) => {
    const calls: string[] = [];
    const hook = (name: MessageHook) =>
      name === "onMessageEdited"
        ? (ctx: SlackInboundMessageContext, decided: SlackMessageEdit) => {
            calls.push(`${name}: ${decided.message.text} @${ctx.edit?.editedTs}`);
            return { auth: null };
          }
        : (ctx: SlackInboundMessageContext, message: SlackMessage) => {
            calls.push(`${name}: ${message.text} @${ctx.edit?.editedTs}`);
            return { auth: null };
          };
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(
      slackChannel({
        credentials: { botToken: "xoxb-test" },
        ...Object.fromEntries(hooks.map((name) => [name, hook(name)])),
      }),
      edited(edit),
      send,
    );

    expect(calls).toEqual(
      reached === null || reached === "default"
        ? []
        : [`${reached}: ${edit.text} @1700000000.000009`],
    );
    expect(send).toHaveBeenCalledTimes(reached === null ? 0 : 1);
    const auth = (send.mock.calls[0]?.[1] as ObservedChannelDelivery<SlackChannelState> | undefined)
      ?.auth;
    if (reached === "default") expect(auth?.principalId).toBe("slack:T01:U01");
  });

  it("sends an edit's guidance from onMessage, ignoring its status, and drops what it drops", async () => {
    const guidance = "This reply doesn't mention you. Answer only if it's meant for you.";
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onMessage: (_ctx, message) =>
        message.text.includes("rollback") ? { auth: null, guidance, status: "immediate" } : null,
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(channel, edited({ previousText: "Lunch?", text: "Lunch at noon?" }), send);
    await firePost(
      channel,
      edited({ previousText: "I can take it", text: "I can take the rollback" }),
      send,
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    expect(input).toMatchObject({ state: { quiet: true } });
    expect("message" in input && input.message).toEqual(
      expect.stringContaining(`<slack_message_edit>`),
    );
    expect("message" in input && input.message).toEqual(
      expect.stringContaining(`<guidance>\n${guidance}\n</guidance>`),
    );
    expect(slackCalls("assistant.threads.setStatus")).toEqual([]);
  });

  it("leaves an edit to an authored onEvent before the hooks it would reach", async () => {
    const onAppMention = vi.fn(() => ({ auth: null }));
    const onMessage = vi.fn(() => ({ auth: null }));
    const onEvent = vi.fn();
    const send = vi.fn();

    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" }, onAppMention, onEvent, onMessage }),
      edited({ previousText: "<@U_BOT> hi", text: "<@U_BOT> hello" }),
      send,
    );

    expect(onEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ subtype: "message_changed" }),
    );
    expect(onAppMention).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("slackChannel Slackbot system notices", () => {
  function slackbotRequest(event: Record<string, unknown>, eventId: string): Request {
    return signed(
      JSON.stringify({
        api_app_id: "A01",
        authorizations: [{ is_bot: true, user_id: "U_BOT" }],
        event,
        event_id: eventId,
        team_id: "T01",
        type: "event_callback",
      }),
    );
  }

  it.each(["USLACK", "USLACKBOT"])(
    "drops %s direct message notices before defaults or message hooks run",
    async (systemUserId) => {
      const dm = (eventId: string) =>
        slackbotRequest(
          {
            channel: "D01",
            channel_type: "im",
            text: "<@U01> deleted the canvas: *Notes*. Only a workspace admin can restore it.",
            ts: "1700000000.000100",
            type: "message",
            user: systemUserId,
          },
          eventId,
        );
      const send = vi.fn();
      const onDirectMessage = vi.fn(() => ({ auth: null }));
      const onMessage = vi.fn(() => ({ auth: null }));

      await firePost(
        slackChannel({ credentials: { botToken: "xoxb-test" } }),
        dm(`EvDefault:${systemUserId}`),
        send,
      );
      await firePost(
        slackChannel({ credentials: { botToken: "xoxb-test" }, onDirectMessage, onMessage }),
        dm(`EvHooks:${systemUserId}`),
        send,
      );

      expect(onDirectMessage).not.toHaveBeenCalled();
      expect(onMessage).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("drops Slackbot notices across channel messages, mentions, code channels, and edits", async () => {
    fetchMock.mockImplementation(async (request: string | URL | Request) =>
      String(request).includes("conversations.info")
        ? Response.json({
            channel: {
              is_private: false,
              properties: { record_channel: { record_type: "agent_channel" } },
            },
            ok: true,
          })
        : Response.json({ ok: true, ts: "1700000001.000001" }),
    );
    const onAppMention = vi.fn(() => ({ auth: null }));
    const onMessage = vi.fn(() => ({ auth: null }));
    const onMessageEdited = vi.fn(() => ({ auth: null }));
    const send = vi.fn();
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention,
      onMessage,
      onMessageEdited,
    });
    const codeChannel = slackChannel({
      codeChannels: true,
      credentials: { botToken: "xoxb-test" },
      onAppMention,
    });

    const cases: ReadonlyArray<
      readonly [ReturnType<typeof slackChannel>, Record<string, unknown>, string]
    > = [
      [
        channel,
        {
          channel: "C01",
          channel_type: "channel",
          text: "System notice",
          ts: "1700000000.000101",
          type: "message",
          user: "USLACK",
        },
        "EvChan:USLACK",
      ],
      [
        channel,
        {
          channel: "C01",
          text: "<@U_BOT> System notice",
          ts: "1700000000.000102",
          type: "app_mention",
          user: "USLACK",
        },
        "EvMention:USLACK",
      ],
      [
        codeChannel,
        {
          channel: "C_CODE_SLACKBOT",
          channel_type: "channel",
          text: "System notice",
          ts: "1700000000.000103",
          type: "message",
          user: "USLACKBOT",
        },
        "EvCode:USLACKBOT",
      ],
      [
        channel,
        {
          channel: "D01",
          channel_type: "im",
          message: {
            edited: { ts: "1700000000.000109", user: "USLACK" },
            text: "Updated notice",
            thread_ts: "1700000000.000100",
            ts: "1700000000.000104",
            user: "USLACK",
          },
          previous_message: {
            text: "System notice",
            thread_ts: "1700000000.000100",
            ts: "1700000000.000104",
            user: "USLACK",
          },
          subtype: "message_changed",
          ts: "1700000000.000109",
          type: "message",
        },
        "EvEdit:USLACK",
      ],
    ];

    for (const [target, event, eventId] of cases) {
      await firePost(target, slackbotRequest(event, eventId), send);
    }

    expect(onAppMention).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageEdited).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves Slackbot notices to an authored onEvent fallback without invoking message hooks", async () => {
    const onDirectMessage = vi.fn(() => ({ auth: null }));
    const onMessage = vi.fn(() => ({ auth: null }));
    const onEvent = vi.fn();
    const send = vi.fn();

    await firePost(
      slackChannel({
        credentials: { botToken: "xoxb-test" },
        onDirectMessage,
        onEvent,
        onMessage,
      }),
      slackbotRequest(
        {
          channel: "D01",
          channel_type: "im",
          text: "<@U01> deleted the canvas: *Notes*.",
          ts: "1700000000.000200",
          type: "message",
          user: "USLACK",
        },
        "EvOnEvent:USLACK",
      ),
      send,
    );

    expect(onDirectMessage).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "message", user: "USLACK" }),
    );
  });

  it("processes an unseen http_timeout retry, keys the mention by its message, and drops duplicates", async () => {
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention: () => ({ auth: null }),
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const body = JSON.stringify({
      authorizations: [{ user_id: "UBOT" }],
      event: {
        channel: "C01",
        text: "<@UBOT> hello after cold start",
        ts: "1700000000.000500",
        type: "app_mention",
        user: "U01",
      },
      event_id: "EvRetryColdStart",
      team_id: "T01",
      type: "event_callback",
    });

    const firstRetry = signed(body);
    firstRetry.headers.set("x-slack-retry-num", "1");
    firstRetry.headers.set("x-slack-retry-reason", "http_timeout");
    const firstResponse = await firePost(channel, firstRetry, send);
    expect(firstResponse.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "C01:1700000000.000500",
      expect.objectContaining({ idempotencyKey: "slack-mention:C01:1700000000.000500" }),
    );

    const duplicateRetry = signed(body);
    duplicateRetry.headers.set("x-slack-retry-num", "2");
    duplicateRetry.headers.set("x-slack-retry-reason", "http_timeout");
    const duplicateResponse = await firePost(channel, duplicateRetry, send);
    expect(duplicateResponse.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  function slackEvent(event: Record<string, unknown>, eventId: string): Request {
    return signed(
      JSON.stringify({
        authorizations: [{ is_bot: true, user_id: "UBOT" }],
        event,
        event_id: eventId,
        team_id: "T01",
        type: "event_callback",
      }),
    );
  }

  function mentionEvents(ts: string): { readonly appMention: Request; readonly message: Request } {
    const event = {
      channel: "C01",
      channel_type: "channel",
      text: "<@UBOT> what happened to the deploy?",
      thread_ts: "1700000000.000800",
      ts,
      user: "U01",
    };
    return {
      appMention: slackEvent({ ...event, type: "app_mention" }, `EvMention${ts}`),
      message: slackEvent({ ...event, type: "message" }, `EvMessage${ts}`),
    };
  }

  it("answers a mention from its message event when the app_mention never arrives", async () => {
    const onAppMention = vi.fn(() => ({ auth: null }));
    const onMessage = vi.fn(() => null);
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention,
      onMessage,
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(channel, mentionEvents("1700000000.000801").message, send);

    expect(onAppMention).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      "C01:1700000000.000800",
      expect.objectContaining({ idempotencyKey: "slack-mention:C01:1700000000.000801" }),
    );
  });

  it.each(["message", "app_mention"] as const)(
    "runs the mention hook once when its %s event reaches the instance first",
    async (first) => {
      const onAppMention = vi.fn(() => ({ auth: null }));
      const channel = slackChannel({
        credentials: { botToken: "xoxb-test" },
        onAppMention,
        onMessage: () => null,
      });
      const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
      const { appMention, message } = mentionEvents(
        first === "message" ? "1700000000.000804" : "1700000000.000805",
      );

      for (const event of first === "message" ? [message, appMention] : [appMention, message]) {
        await firePost(channel, event, send);
      }

      expect(onAppMention).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("gives a mention's message and app_mention events the same delivery key across instances", async () => {
    const instance = () =>
      slackChannel({
        credentials: { botToken: "xoxb-test" },
        onAppMention: () => ({ auth: null }),
        onMessage: () => null,
      });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const { appMention, message } = mentionEvents("1700000000.000802");

    await firePost(instance(), message, send);
    await firePost(instance(), appMention, send);

    const keys = send.mock.calls.map(
      ([, input]) => (input as ObservedChannelDelivery<SlackChannelState>).idempotencyKey,
    );
    expect(keys).toEqual([
      "slack-mention:C01:1700000000.000802",
      "slack-mention:C01:1700000000.000802",
    ]);
  });

  it("sends a mention's message event to onMessage as a mention when there is no onAppMention", async () => {
    const mentioned = vi.fn();
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onMessage: (ctx) => {
        mentioned(ctx.isBotMentioned());
        return { auth: null };
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });

    await firePost(channel, mentionEvents("1700000000.000803").message, send);

    expect(mentioned).toHaveBeenCalledWith(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never answers a DM's message event as a mention, so another bot's DM stays filtered", async () => {
    const onAppMention = vi.fn(() => ({ auth: null }));
    const onDirectMessage = vi.fn(() => ({ auth: null }));
    const onMessage = vi.fn(() => ({ auth: null }));
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention,
      onDirectMessage,
      onMessage,
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const botDm = slackEvent(
      {
        bot_id: "B02",
        channel: "D01",
        channel_type: "im",
        text: "<@UBOT> run the deploy",
        ts: "1700000000.000806",
        type: "message",
        user: "U02",
      },
      "EvBotDm",
    );

    await firePost(channel, botDm, send);

    expect(onAppMention).not.toHaveBeenCalled();
    expect(onDirectMessage).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an older mention inside a shared message",
      {
        attachments: [
          {
            from_url: "https://example.slack.com/archives/C01/p1700000000000100",
            is_share: true,
            text: "<@UBOT> is the deploy broken?",
          },
        ],
        text: "can someone look at this?",
      },
    ],
    ["a user whose ID starts with the bot's", { text: "<@UBOTX> can you check the deploy?" }],
  ])("treats a message with %s as a channel message", async (_name, content) => {
    const onAppMention = vi.fn(() => ({ auth: null }));
    const mentioned = vi.fn();
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onAppMention,
      onMessage: (ctx) => {
        mentioned(ctx.isBotMentioned());
        return null;
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const event = slackEvent(
      {
        ...content,
        channel: "C01",
        channel_type: "channel",
        ts: "1700000000.000807",
        type: "message",
        user: "U01",
      },
      "EvShare",
    );

    await firePost(channel, event, send);

    expect(onAppMention).not.toHaveBeenCalled();
    expect(mentioned).toHaveBeenCalledWith(false);
  });

  it("returns 413 when an inbound Slack webhook exceeds 1 MiB", async () => {
    const channel = slackChannel({ credentials: { botToken: "xoxb-test" } });
    const send = vi.fn();
    const oversized = new Request("https://example.com/eve/v1/slack", {
      body: "{}",
      headers: {
        "content-length": String(1024 * 1024 + 1),
        "content-type": "application/json",
      },
      method: "POST",
    });
    const response = await firePost(channel, oversized, send);
    expect(response.status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it("assigns distinct deterministic idempotency keys when onEvent sends multiple times to one target", async () => {
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onEvent: async (ctx) => {
        const target = { channelId: "C01", threadTs: "1700000000.000700" };
        await ctx.send("first", { auth: null, target });
        await ctx.send("second", { auth: null, target });
      },
    });
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    const body = JSON.stringify({
      authorizations: [{ user_id: "UBOT" }],
      event: {
        channel: "C01",
        item: { channel: "C01", ts: "1700000000.000700", type: "message" },
        reaction: "eyes",
        type: "reaction_added",
        user: "U01",
      },
      event_id: "EvMultiSend",
      team_id: "T01",
      type: "event_callback",
    });

    const response = await firePost(channel, signed(body), send);
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(
      1,
      "C01:1700000000.000700",
      expect.objectContaining({ idempotencyKey: "EvMultiSend" }),
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      "C01:1700000000.000700",
      expect.objectContaining({ idempotencyKey: "EvMultiSend:1" }),
    );
  });

  it("logs rejected onEvent waitUntil tasks and drains nested waitUntil calls", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const events: string[] = [];
    const channel = slackChannel({
      credentials: { botToken: "xoxb-test" },
      onEvent: (ctx) => {
        ctx.waitUntil(Promise.reject(new Error("detached boom")));
        ctx.waitUntil(
          Promise.resolve().then(() => {
            events.push("outer");
            ctx.waitUntil(
              Promise.resolve().then(() => {
                events.push("nested");
              }),
            );
          }),
        );
      },
    });
    const body = JSON.stringify({
      authorizations: [{ user_id: "UBOT" }],
      event: {
        channel: "C01",
        item: { channel: "C01", ts: "1700000000.000700", type: "message" },
        reaction: "eyes",
        type: "reaction_added",
        user: "U01",
      },
      event_id: "EvWaitUntil",
      team_id: "T01",
      type: "event_callback",
    });

    const response = await firePost(channel, signed(body), vi.fn());
    expect(response.status).toBe(200);
    expect(events).toEqual(["outer", "nested"]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("waitUntil work failed"),
      expect.objectContaining({ adapterKind: "slack", eventType: "reaction_added" }),
    );
    errors.mockRestore();
  });
});

describe("slackChannel thread context in the model input", () => {
  const rootTs = "1700000000.000001";
  const replyTs = "1700000000.000005";
  const replyText = "Bob, can you *roll back* `web`?";

  function threadReply(): Request {
    return signed(
      JSON.stringify({
        api_app_id: "A01",
        authorizations: [{ is_bot: true, user_id: "U_BOT" }],
        event: {
          channel: "C01",
          channel_type: "channel",
          text: replyText,
          thread_ts: rootTs,
          ts: replyTs,
          type: "message",
          user: "U_BOB",
        },
        event_id: "EvReply",
        team_id: "T01",
        type: "event_callback",
      }),
    );
  }

  function serveThread(): void {
    fetchMock.mockImplementation(async (request: string | URL | Request) => {
      const url = String(request);
      if (url.includes("conversations.replies"))
        return Response.json({
          messages: [
            { text: "Is the *api* deploy green?", thread_ts: rootTs, ts: rootTs, user: "U_ALICE" },
            {
              app_id: "A01",
              bot_id: "B_AGENT",
              text: "Yes, _all_ checks passed.",
              thread_ts: rootTs,
              ts: "1700000000.000002",
              user: "U_BOT",
            },
            { text: replyText, thread_ts: rootTs, ts: replyTs, user: "U_BOB" },
          ],
          ok: true,
        });
      if (url.includes("conversations.info"))
        return Response.json({ channel: { is_private: false }, ok: true });
      return Response.json({ ok: true, ts: "1700000001.000001" });
    });
  }

  async function delivered(
    onMessage: SlackChannelConfig["onMessage"],
    session: "existing" | "new",
  ): Promise<ObservedChannelDelivery<SlackChannelState>> {
    serveThread();
    const send = vi.fn().mockResolvedValue({ sessionId: "s1" });
    await firePost(
      slackChannel({ credentials: { botToken: "xoxb-test" }, onMessage, threadContext: {} }),
      threadReply(),
      send,
      () => Promise.resolve(session === "existing" ? { id: "s1" } : undefined),
    );
    expect(send).toHaveBeenCalledOnce();
    const [, input] = send.mock.calls[0]! as [string, ObservedChannelDelivery<SlackChannelState>];
    return input;
  }

  const threadContextMessage = [
    "<slack_thread_context>",
    "<slack_message>",
    "<sender>",
    "type: user",
    "id: U_ALICE",
    "</sender>",
    "<thread>",
    `thread_ts: ${rootTs}`,
    `message_ts: ${rootTs}`,
    "</thread>",
    "<content>",
    "Is the **api** deploy green?",
    "</content>",
    "</slack_message>",
    "<slack_message>",
    "<sender>",
    "type: agent",
    "id: U_BOT",
    "</sender>",
    "<thread>",
    `thread_ts: ${rootTs}`,
    "message_ts: 1700000000.000002",
    "</thread>",
    "<content>",
    "Yes, _all_ checks passed.",
    "</content>",
    "</slack_message>",
    "</slack_thread_context>",
    "",
    "<slack_message>",
    "<sender>",
    "type: user",
    "id: U_BOB",
    "</sender>",
    "<bot>",
    "id: U_BOT",
    "mentioned: false",
    "</bot>",
    "<thread>",
    "team_id: T01",
    "channel_id: C01",
    `thread_ts: ${rootTs}`,
    `message_ts: ${replyTs}`,
    "</thread>",
    "<content>",
    "Bob, can you **roll back** `web`?",
    "</content>",
    "</slack_message>",
  ].join("\n");

  it("puts earlier thread messages before a reply to a thread that has a session", async () => {
    const input = await delivered(() => ({ auth: null }), "existing");

    expect(input).toMatchObject({ message: threadContextMessage });
    expect(input).not.toHaveProperty("history");
  });

  it("keeps a hook's history and puts earlier thread messages before the reply", async () => {
    const history = [{ role: "user" as const, text: "Earlier question" }];
    const input = await delivered(() => ({ auth: null, history }), "new");

    expect(input).toMatchObject({ history, message: threadContextMessage });
  });

  it("isolates shared-thread sessions per speaker when sessionKey is speaker", async () => {
    const channel = slackChannel({
      api: { fetch: async () => Response.json({ ok: true }) },
      credentials: { botToken: "xoxb-test", webhookVerifier: () => true },
      onMessage: async () => ({ auth: null }),
      sessionKey: "speaker",
    });

    const deliveredTokens: string[] = [];
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected Slack POST route.");

    for (const user of ["U_ALICE", "U_BOB"]) {
      const waitUntil = vi.fn();
      await post.handler(
        new Request("https://example.com/eve/v1/slack", {
          body: JSON.stringify({
            event: {
              channel: "C01",
              channel_type: "channel",
              text: "<@U_BOT> hi",
              thread_ts: "1700.001",
              ts: user === "U_ALICE" ? "1700.002" : "1700.003",
              type: "app_mention",
              user,
            },
            team_id: "T01",
            type: "event_callback",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        {
          ...mockAgentRouteArgs(),
          attachSession: vi.fn() as never,
          from: ((token: string) => ({
            send: async () => {
              deliveredTokens.push(token);
              return { deliveryId: "d1", sessionId: `s_${user}` };
            },
          })) as never,
          params: {},
          requestIp: null,
          resolveSession: async () => undefined,
          to: vi.fn() as never,
          waitUntil,
        },
      );
      await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    }

    expect(deliveredTokens).toEqual(["C01:1700.001:speaker:U_ALICE", "C01:1700.001:speaker:U_BOB"]);

    const respondedTokens: string[] = [];
    const runInteraction = async (payload: Record<string, unknown>) => {
      const waitUntil = vi.fn();
      await post.handler(
        new Request("https://example.com/eve/v1/slack", {
          body: new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          method: "POST",
        }),
        {
          ...mockAgentRouteArgs(),
          attachSession: vi.fn() as never,
          from: ((token: string) => ({
            respond: async () => {
              respondedTokens.push(token);
              return { deliveryId: "r1", sessionId: "s1" };
            },
          })) as never,
          params: {},
          requestIp: null,
          resolveSession: async () => undefined,
          to: vi.fn() as never,
          waitUntil,
        },
      );
      await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    };

    const aliceTok = "C01:1700.001:speaker:U_ALICE";
    await runInteraction({
      actions: [
        {
          action_id: `eve_input:tok:C01:1700.001:${encodeURIComponent(aliceTok)}:req_1:button:0`,
          value: "yes",
        },
      ],
      channel: { id: "C01" },
      message: { thread_ts: "1700.001", ts: "1700.009" },
      team: { id: "T01" },
      type: "block_actions",
      user: { id: "U_BOB" },
    });
    await runInteraction({
      team: { id: "T01" },
      type: "view_submission",
      user: { id: "U_BOB" },
      view: {
        callback_id: "eve:hitl:freeform:submit",
        private_metadata: JSON.stringify({
          channelId: "C01",
          continuationToken: aliceTok,
          messageTs: "1700.009",
          requestId: "req_1",
          threadTs: "1700.001",
        }),
        state: {
          values: {
            "eve:hitl:freeform:block": {
              "eve:hitl:freeform:input": { value: "injected text" },
            },
          },
        },
      },
    });
    expect(respondedTokens).toEqual([]);

    await runInteraction({
      actions: [
        {
          action_id: `eve_input:tok:C01:1700.001:${encodeURIComponent(aliceTok)}:req_1:button:0`,
          value: "yes",
        },
      ],
      channel: { id: "C01" },
      message: { thread_ts: "1700.001", ts: "1700.009" },
      team: { id: "T01" },
      type: "block_actions",
      user: { id: "U_ALICE" },
    });
    expect(respondedTokens).toEqual([aliceTok]);

    await runInteraction({
      actions: [
        {
          action_id: "eve_input:code:C_CODE:req_2:button:0",
          value: "yes",
        },
      ],
      channel: { id: "C_CODE" },
      message: { thread_ts: "1700.001", ts: "1700.010" },
      team: { id: "T01" },
      type: "block_actions",
      user: { id: "U_BOB" },
    });
    expect(respondedTokens).toEqual([aliceTok, "code:C_CODE"]);
  });

  it("isolates sessions, dedupe keys, and botToken context per Slack app in multiApp mode and fails closed on missing identity", async () => {
    const tokenCalls: Array<{ readonly appId?: string; readonly teamId?: string }> = [];
    const channel = slackChannel({
      api: { fetch: async () => Response.json({ ok: true }) },
      credentials: {
        botToken: (ctx) => {
          tokenCalls.push(ctx);
          return `xoxb-${ctx.appId ?? "none"}-${ctx.teamId ?? "none"}`;
        },
        webhookVerifier: () => true,
      },
      multiApp: true,
      onMessage: async (ctx) => {
        await ctx.slack.request("auth.test", {});
        return { auth: null };
      },
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected Slack POST route.");

    const deliveredTokens: string[] = [];
    const deliveredStates: Array<Record<string, unknown>> = [];

    for (const apiAppId of ["A_SALES", "A_SUPPORT", undefined]) {
      const waitUntil = vi.fn();
      await post.handler(
        new Request("https://example.com/eve/v1/slack", {
          body: JSON.stringify({
            ...(apiAppId !== undefined && { api_app_id: apiAppId }),
            authorizations: [{ team_id: "T_SHARED" }],
            event: {
              channel: "C01",
              channel_type: "channel",
              text: "<@U_BOT> hi",
              thread_ts: "1700.001",
              ts: "1700.002",
              type: "app_mention",
              user: "U_ALICE",
            },
            event_id: "Ev_SAME",
            team_id: "T_SHARED",
            type: "event_callback",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        {
          ...mockAgentRouteArgs(),
          attachSession: vi.fn() as never,
          from: ((token: string) => ({
            send: async (_msg: unknown, opts: { state?: Record<string, unknown> }) => {
              deliveredTokens.push(token);
              if (opts.state) deliveredStates.push(opts.state);
              return { deliveryId: "d1", sessionId: `s_${apiAppId}` };
            },
          })) as never,
          params: {},
          requestIp: null,
          resolveSession: async () => undefined,
          to: vi.fn() as never,
          waitUntil,
        },
      );
      await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    }

    expect(deliveredTokens).toEqual([
      "app:A_SALES:T_SHARED:C01:1700.001",
      "app:A_SUPPORT:T_SHARED:C01:1700.001",
    ]);
    expect(deliveredStates.map((s) => s.appId)).toEqual(["A_SALES", "A_SUPPORT"]);
    expect(tokenCalls).toContainEqual({ appId: "A_SALES", teamId: "T_SHARED" });
    expect(tokenCalls).toContainEqual({ appId: "A_SUPPORT", teamId: "T_SHARED" });

    const receiveFrom = vi.fn(() => ({
      send: vi.fn().mockResolvedValue({ deliveryId: "d2", sessionId: "s2" }),
    }));
    await expect(
      channel.receive!(
        {
          auth: null,
          message: "proactive",
          target: { channelId: "C01", installationTeamId: "T_SHARED", threadTs: "1700.001" },
        },
        { from: receiveFrom as never, resolveSession: vi.fn() },
      ),
    ).rejects.toThrow("requires target.appId and target.installationTeamId");

    await channel.receive!(
      {
        auth: null,
        message: "proactive",
        target: {
          appId: "A_SALES",
          channelId: "C01",
          installationTeamId: "T_SHARED",
          threadTs: "1700.001",
        },
      },
      { from: receiveFrom as never, resolveSession: vi.fn() },
    );
    expect(receiveFrom).toHaveBeenCalledWith("app:A_SALES:T_SHARED:C01:1700.001");
  });

  it("post-wraps custom sessionKey results with multiApp identity and blocks cross-app callbacks", async () => {
    const channel = slackChannel({
      api: { fetch: async () => Response.json({ ok: true }) },
      credentials: { botToken: "xoxb-test", webhookVerifier: () => true },
      multiApp: true,
      onAnswers: async () => ({ auth: null }),
      onMessage: async () => ({ auth: null }),
      sessionKey: ({ message }) => `user:${message.author?.userId ?? "anon"}`,
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected Slack POST route.");

    const deliveredTokens: string[] = [];
    for (const apiAppId of ["A_ONE", "A_TWO"]) {
      const waitUntil = vi.fn();
      await post.handler(
        new Request("https://example.com/eve/v1/slack", {
          body: JSON.stringify({
            api_app_id: apiAppId,
            authorizations: [{ team_id: "T_SHARED" }],
            event: {
              channel: "C01",
              channel_type: "channel",
              text: "<@U_BOT> hi",
              thread_ts: "1700.001",
              ts: "1700.002",
              type: "app_mention",
              user: "U_ALICE",
            },
            event_id: `Ev_${apiAppId}`,
            team_id: "T_SHARED",
            type: "event_callback",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        {
          ...mockAgentRouteArgs(),
          attachSession: vi.fn() as never,
          from: ((token: string) => ({
            send: async () => {
              deliveredTokens.push(token);
              return { deliveryId: "d1", sessionId: `s_${apiAppId}` };
            },
          })) as never,
          params: {},
          requestIp: null,
          resolveSession: async () => undefined,
          to: vi.fn() as never,
          waitUntil,
        },
      );
      await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    }

    expect(deliveredTokens).toEqual([
      "app:A_ONE:T_SHARED:user:U_ALICE",
      "app:A_TWO:T_SHARED:user:U_ALICE",
    ]);

    const respondedTokens: string[] = [];
    const crossAppAction = new URLSearchParams({
      payload: JSON.stringify({
        actions: [
          {
            action_id: `eve_input:tok:C01:1700.001:${encodeURIComponent("app:A_ONE:T_SHARED:user:U_ALICE")}:req_1:button:0`,
            value: "yes",
          },
        ],
        api_app_id: "A_TWO",
        channel: { id: "C01" },
        message: { thread_ts: "1700.001", ts: "1700.009" },
        team: { id: "T_SHARED" },
        type: "block_actions",
        user: { id: "U_ALICE" },
      }),
    });
    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/slack", {
        body: crossAppAction.toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        from: ((token: string) => ({
          respond: async () => {
            respondedTokens.push(token);
            return { deliveryId: "r1", sessionId: "s1" };
          },
        })) as never,
        params: {},
        requestIp: null,
        resolveSession: async () => undefined,
        to: vi.fn() as never,
        waitUntil,
      },
    );
    await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    expect(respondedTokens).toEqual([]);
  });

  it("admits flat slash-command payloads with top-level team_id and api_app_id in multiApp mode", async () => {
    const slashCalls: Array<{ readonly appId?: string; readonly teamId?: string }> = [];
    const channel = slackChannel({
      api: { fetch: async () => Response.json({ ok: true }) },
      credentials: { botToken: "xoxb-test", webhookVerifier: () => true },
      multiApp: true,
      onSlashCommand: async (_cmd, ctx) => {
        slashCalls.push({ appId: ctx.slack.appId, teamId: ctx.slack.installationTeamId });
      },
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected Slack POST route.");

    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/slack", {
        body: new URLSearchParams({
          api_app_id: "A_CMD",
          channel_id: "C01",
          channel_name: "general",
          command: "/ask",
          team_id: "T_SHARED",
          text: "status",
          trigger_id: "trig_1",
          user_id: "U_ALICE",
          user_name: "alice",
        }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        from: vi.fn() as never,
        params: {},
        requestIp: null,
        resolveSession: async () => undefined,
        to: vi.fn() as never,
        waitUntil,
      },
    );
    await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    expect(slashCalls).toEqual([{ appId: "A_CMD", teamId: "T_SHARED" }]);
  });

  it("drops non-slash block_actions with only top-level team_id in multiApp mode", async () => {
    const responded = vi.fn();
    const channel = slackChannel({
      api: { fetch: async () => Response.json({ ok: true }) },
      credentials: { botToken: "xoxb-test", webhookVerifier: () => true },
      multiApp: true,
      onAnswers: async () => ({ auth: null }),
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected Slack POST route.");

    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/slack", {
        body: new URLSearchParams({
          payload: JSON.stringify({
            actions: [{ action_id: "eve_input:req_1:button:0", value: "yes" }],
            api_app_id: "A_ONE",
            channel: { id: "C01" },
            message: { thread_ts: "1700.001", ts: "1700.002" },
            team_id: "T_FLAT",
            type: "block_actions",
            user: { id: "U_ALICE" },
          }),
        }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        from: (() => ({ respond: responded })) as never,
        params: {},
        requestIp: null,
        resolveSession: async () => undefined,
        to: vi.fn() as never,
        waitUntil,
      },
    );
    await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));
    expect(responded).not.toHaveBeenCalled();
  });
});
