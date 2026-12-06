import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it, type Mock, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { INACTIVE_REQUEST_NOTICE } from "#channel/inactive-prompt.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import type { Session } from "#channel/session.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import { captureLogRecords } from "#internal/testing/log-records.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { defaultEvents } from "#public/channels/discord/defaults.js";
import type {
  DiscordChannelState,
  DiscordEventContext,
} from "#public/channels/discord/discordChannel.js";
import { renderInteractionComponents } from "#public/channels/discord/hitl.js";
import { discordChannel } from "#public/channels/discord/index.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeyHex = Buffer.from(publicKey.export({ format: "der", type: "spki" }))
  .subarray(-32)
  .toString("hex");

const APPROVAL_COMPONENTS = renderInteractionComponents({
  call: { callId: "call_1", input: {}, name: "deploy" },
  interactionId: "call_1",
  request: {
    kind: "approval",
    options: [
      { id: "approve", label: "Approve", style: "primary" },
      { id: "deny", label: "Deny", style: "danger" },
    ],
    prompt: "Approve?",
  },
  status: "open",
  stepIndex: 0,
  turnId: "turn_0",
});

const APPROVE_CUSTOM_ID = (APPROVAL_COMPONENTS[0] as { components: Array<{ custom_id: string }> })
  .components[0]!.custom_id;

const DENY_CUSTOM_ID = (APPROVAL_COMPONENTS[0] as { components: Array<{ custom_id: string }> })
  .components[1]!.custom_id;

function press(
  options:
    | string
    | null
    | {
        readonly components?: readonly unknown[];
        readonly content?: string | null;
        readonly customId?: string;
        readonly flags?: number;
        readonly token?: string;
        readonly userId?: string;
      } = "Approve?",
): Request {
  const normalized =
    typeof options === "string" || options === null ? { content: options } : options;
  const userId = normalized.userId ?? "U01";
  const body = JSON.stringify({
    application_id: "APP1",
    channel_id: "C01",
    data: { component_type: 2, custom_id: normalized.customId ?? APPROVE_CUSTOM_ID },
    guild_id: "G01",
    id: `I-${userId}`,
    member: { user: { id: userId, username: userId } },
    message: {
      ...(normalized.components !== undefined && { components: normalized.components }),
      content: normalized.content === undefined ? "Approve?" : normalized.content,
      ...(normalized.flags !== undefined && { flags: normalized.flags }),
      id: "M01",
    },
    token: normalized.token ?? "tok2",
    type: 3,
    version: 1,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("https://example.com/eve/v1/discord", {
    body,
    headers: {
      "content-type": "application/json",
      "x-signature-ed25519": sign(null, Buffer.from(`${timestamp}${body}`), privateKey).toString(
        "hex",
      ),
      "x-signature-timestamp": timestamp,
    },
    method: "POST",
  });
}

function startPost(
  channel: unknown,
  request: Request,
  send: Mock<(...args: any[]) => any>,
  options: { readonly resolveSession?: () => Promise<Session | undefined> } = {},
): { readonly response: Promise<Response>; readonly drain: () => Promise<void> } {
  if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
  const waitUntil = vi.fn();
  const channelOps = mockChannelContext(send);
  const response = Promise.resolve(
    post.handler(request, {
      ...mockAgentRouteArgs(),
      attachSession: vi.fn() as never,
      ...channelOps,
      ...(options.resolveSession !== undefined && { resolveSession: options.resolveSession }),
      to: vi.fn() as never,
      params: {},
      requestIp: null,
      waitUntil,
    }),
  );
  return {
    drain: async () => {
      await response;
      let drained = 0;
      while (drained < waitUntil.mock.calls.length) {
        const pending = waitUntil.mock.calls
          .slice(drained)
          .map(([task]) => task as Promise<unknown>);
        drained = waitUntil.mock.calls.length;
        await Promise.allSettled(pending);
      }
    },
    response,
  };
}

async function firePost(
  channel: unknown,
  request: Request,
  send: Mock<(...args: any[]) => any>,
  options: { readonly resolveSession?: () => Promise<Session | undefined> } = {},
): Promise<Response> {
  const started = startPost(channel, request, send, options);
  await started.drain();
  return started.response;
}

function recordedCalls(fetchMock: Mock) {
  return fetchMock.mock.calls.map(([url, init]) => {
    const requestInit = init as RequestInit | undefined;
    return {
      body:
        requestInit?.body === undefined
          ? undefined
          : (JSON.parse(String(requestInit.body)) as unknown),
      method: requestInit?.method,
      url: String(url),
    };
  });
}

function fakeSession(events: readonly SessionStreamEvent[]): Session {
  return {
    async *stream() {
      for (const event of events) yield event;
    },
  } as never;
}

function eventContext(
  channel: DiscordEventContext,
  facts: readonly SessionEvent[],
): Parameters<NonNullable<(typeof defaultEvents)["interaction.settled"]>>[1] {
  const view = emptySessionView();
  for (const [index, fact] of facts.entries()) {
    foldLine(view, { at: "2026-11-01T00:00:00.000Z", facts: [fact] }, index, {
      retention: "operational",
    });
  }
  return {
    channel,
    position: { index: 0, line: facts.length },
    session: { id: "sess_1" },
    view: snapshotOf(view),
  } as never;
}

function buildAdapterContext(
  channel: unknown,
  state: DiscordChannelState,
): DiscordEventContext & {
  readonly session: { readonly auth: { readonly current: null }; readonly id: string };
} {
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel.");
  return channel.adapter.createAdapterContext!({
    ctx: {} as never,
    session: { auth: { current: null }, id: "sess_1" },
    state,
  } as never) as DiscordEventContext & {
    readonly session: { readonly auth: { readonly current: null }; readonly id: string };
  };
}

function createDiscordHarness(
  config: Parameters<typeof discordChannel>[0] = {},
  fetchImpl?: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetchMock = vi.fn(
    async (url: unknown, init?: RequestInit) =>
      (await fetchImpl?.(String(url), init)) ?? Response.json({ channel_id: "C01", id: "M01" }),
  );
  const channel = discordChannel({
    api: { fetch: fetchMock as typeof fetch },
    credentials: { applicationId: "APP1", botToken: "bot-token", publicKey: publicKeyHex },
    ...config,
  });
  return { calls: () => recordedCalls(fetchMock), channel, fetchMock };
}

describe("discordChannel component answer lifecycle", () => {
  const notActive = () => vi.fn().mockRejectedValue(new SessionNotActiveError());
  const pendingApproveEdit = {
    body: {
      allowed_mentions: { parse: [] },
      components: [
        {
          components: [
            {
              custom_id: APPROVE_CUSTOM_ID,
              disabled: true,
              label: "Approving…",
              style: 2,
              type: 2,
            },
          ],
          type: 1,
        },
      ],
      content: "Approve?",
    },
    method: "PATCH",
    url: "https://discord.com/api/v10/channels/C01/messages/M01",
  };
  const dismissOriginal = {
    body: undefined,
    method: "DELETE",
    url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
  };
  const retiredPrompt = {
    body: {
      allowed_mentions: { parse: [] },
      components: [],
      content: "Approve?\n\nNo longer active",
    },
    method: "PATCH",
    url: "https://discord.com/api/v10/channels/C01/messages/M01",
  };
  const inactiveFollowup = {
    body: { allowed_mentions: { parse: [] }, content: INACTIVE_REQUEST_NOTICE, flags: 64 },
    method: "POST",
    url: "https://discord.com/api/v10/webhooks/APP1/tok2",
  };

  it("keeps Discord's private loading response while authorization is pending and confirms disabled controls before delivery", async () => {
    captureLogRecords();
    let resolveAuth!: (value: { readonly auth: null }) => void;
    let resolvePendingEdit!: () => void;
    const events: string[] = [];
    const { channel, fetchMock } = createDiscordHarness(
      {
        onAnswers: () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          }),
      },
      async (url, init) => {
        if (init?.method === "PATCH" && url.includes("/channels/C01/messages/M01")) {
          events.push("pending-edit:start");
          await new Promise<void>((resolve) => {
            resolvePendingEdit = resolve;
          });
          events.push("pending-edit:confirmed");
        }
        return Response.json({ channel_id: "C01", id: "M01" });
      },
    );
    const send = vi.fn(async () => {
      events.push("respond");
    });

    const started = startPost(channel, press({ components: APPROVAL_COMPONENTS }), send);
    const response = await started.response;
    expect(await response.json()).toEqual({ data: { flags: 64 }, type: 5 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    resolveAuth({ auth: null });
    await vi.waitFor(() => expect(events).toEqual(["pending-edit:start"]));
    expect(send).not.toHaveBeenCalled();

    resolvePendingEdit();
    await started.drain();

    expect(events).toEqual(["pending-edit:start", "pending-edit:confirmed", "respond"]);
    expect(recordedCalls(fetchMock)).toEqual([
      {
        body: {
          allowed_mentions: { parse: [] },
          components: [
            {
              components: [
                {
                  custom_id: APPROVE_CUSTOM_ID,
                  disabled: true,
                  label: "Approving…",
                  style: 1,
                  type: 2,
                },
                {
                  custom_id: DENY_CUSTOM_ID,
                  disabled: true,
                  label: "Deny",
                  style: 4,
                  type: 2,
                },
              ],
              type: 1,
            },
          ],
          content: "Approve?",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/channels/C01/messages/M01",
      },
      dismissOriginal,
    ]);
  });

  it("labels non-approve presses Submitting… and disables every control on the prompt", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();

    await firePost(
      channel,
      press({ components: APPROVAL_COMPONENTS, customId: DENY_CUSTOM_ID }),
      vi.fn(),
    );

    expect(calls()[0]).toEqual({
      body: {
        allowed_mentions: { parse: [] },
        components: [
          {
            components: [
              {
                custom_id: APPROVE_CUSTOM_ID,
                disabled: true,
                label: "Approve",
                style: 1,
                type: 2,
              },
              {
                custom_id: DENY_CUSTOM_ID,
                disabled: true,
                label: "Submitting…",
                style: 4,
                type: 2,
              },
            ],
            type: 1,
          },
        ],
        content: "Approve?",
      },
      method: "PATCH",
      url: "https://discord.com/api/v10/channels/C01/messages/M01",
    });
  });

  it("retires the pressed prompt and tells only the presser when the session is inactive", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();

    await firePost(channel, press(), notActive());

    expect(calls()).toEqual([pendingApproveEdit, dismissOriginal, retiredPrompt, inactiveFollowup]);
  });

  it("only tells the presser when an inactive press carries no prompt to keep", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();

    await firePost(channel, press(null), notActive());

    expect(calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: INACTIVE_REQUEST_NOTICE },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);
  });

  it("reports uncertainty without restoring stale controls when delivery fails", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();

    await firePost(channel, press(), vi.fn().mockRejectedValue(new Error("boom")));

    expect(calls()).toEqual([
      pendingApproveEdit,
      dismissOriginal,
      {
        body: {
          allowed_mentions: { parse: [] },
          content: expect.stringMatching(/could not confirm/iu),
          flags: 64,
        },
        method: "POST",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2",
      },
    ]);
  });

  it("reports uncertainty without delivering when confirming the pending edit fails", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness({}, (url, init) => {
      if (init?.method === "PATCH" && url.includes("/channels/C01/messages/M01")) {
        return new Response("error", { status: 500 });
      }
      return Response.json({ channel_id: "C01", id: "M01" });
    });
    const send = vi.fn();

    await firePost(channel, press(), send);

    expect(send).not.toHaveBeenCalled();
    expect(calls()).toEqual([
      pendingApproveEdit,
      {
        body: {
          allowed_mentions: { parse: [] },
          content: expect.stringMatching(/could not confirm/iu),
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);
  });

  it("updates only the private response when onAnswers drops or throws", async () => {
    captureLogRecords();
    const dropped = createDiscordHarness({ onAnswers: () => null });
    const sendDropped = vi.fn();
    await firePost(dropped.channel, press(), sendDropped);
    expect(sendDropped).not.toHaveBeenCalled();
    expect(dropped.calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: "Response ignored." },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);

    const customDropped = createDiscordHarness({
      onAnswers: async (ctx) => {
        await ctx.discord.editOriginalResponse("Admins only.");
        return null;
      },
    });
    await firePost(customDropped.channel, press(), vi.fn());
    expect(customDropped.calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: "Admins only." },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);

    const threw = createDiscordHarness({
      onAnswers: () => {
        throw new Error("auth down");
      },
    });
    const sendThrew = vi.fn();
    await firePost(threw.channel, press(), sendThrew);
    expect(sendThrew).not.toHaveBeenCalled();
    expect(threw.calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: "Could not process your response." },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);
  });

  it("skips the pending edit on duplicate clicks for an already-settled interaction", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();
    const send = vi.fn();
    const settledEvent: SessionStreamEvent = {
      data: { interactionId: "call_1", outcome: "accepted" },
      meta: { at: "2026-11-01T00:00:00.000Z", position: { index: 0, line: 0 } },
      type: "interaction.settled",
    };

    await firePost(channel, press({ components: APPROVAL_COMPONENTS }), send, {
      resolveSession: async () => fakeSession([settledEvent]),
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(calls()).toEqual([dismissOriginal]);
  });

  it("uses the fresh answer token without bot-authenticated channel edits for ephemeral prompts", async () => {
    captureLogRecords();
    const events: string[] = [];
    const { channel, calls } = createDiscordHarness({}, (url, init) => {
      if (init?.method === "PATCH" && url.includes("/webhooks/APP1/tok2/messages/@original")) {
        events.push("ephemeral-pending-edit");
      }
      return Response.json({ channel_id: "C01", flags: 64, id: "M01" });
    });
    const send = vi.fn(async () => {
      events.push("respond");
    });

    const response = await firePost(
      channel,
      press({ components: APPROVAL_COMPONENTS, flags: 64 }),
      send,
    );

    expect(await response.json()).toEqual({ data: { flags: 64 }, type: 5 });
    expect(events).toEqual(["ephemeral-pending-edit", "respond"]);
    expect(calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: "Approving…" },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);

    const inactive = createDiscordHarness();
    await firePost(inactive.channel, press({ flags: 64 }), notActive());
    expect(inactive.calls()).toEqual([
      {
        body: { allowed_mentions: { parse: [] }, content: "Approving…" },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
      {
        body: { allowed_mentions: { parse: [] }, content: INACTIVE_REQUEST_NOTICE },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/tok2/messages/@original",
      },
    ]);
  });

  it("settles ephemeral prompts via source webhook and falls back to the fresh answer token when expired", async () => {
    captureLogRecords();
    const runScenario = async (sourceExpired: boolean) => {
      let expired = false;
      const { channel, calls } = createDiscordHarness({}, (url, init) => {
        if (
          expired &&
          url.includes("/webhooks/APP1/source-tok/messages/@original") &&
          init?.method === "PATCH"
        ) {
          return new Response("expired", { status: 401 });
        }
        return Response.json({ channel_id: "C01", flags: 64, id: "M_EPH" });
      });
      if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel.");
      const state: DiscordChannelState = {
        applicationId: "APP1",
        channelId: "C01",
        conversationId: "I_CMD",
        ephemeral: true,
        guildId: "G01",
        hasMessageAnchor: false,
        initialResponseSent: false,
        interactionToken: "source-tok",
        usersByPrincipal: { "discord:G01:U01": "U01" },
      };
      const ctxChannel = buildAdapterContext(channel, state);

      const opened: SessionEvent = {
        data: {
          interactionId: "call_1",
          request: {
            kind: "approval",
            options: [
              { id: "approve", label: "Approve", style: "primary" },
              { id: "deny", label: "Deny", style: "danger" },
            ],
            prompt: "Approve?",
          },
          subject: { callId: "call_1" },
        },
        type: "interaction.opened",
      };
      await defaultEvents["interaction.opened"]!(opened, eventContext(ctxChannel, [opened]));
      expired = sourceExpired;

      await channel.adapter.deliver!(
        {
          answers: [{ interactionId: "call_1", optionId: "approve" }],
          auth: {
            attributes: {},
            authenticator: "discord-interaction",
            issuer: "discord:G01",
            principalId: "discord:G01:U01",
            principalType: "user",
          },
          state: {
            incomingAnswer: {
              applicationId: "APP1",
              ephemeralPrompt: true,
              interactionIds: ["call_1"],
              pendingPromptEdited: false,
              token: "answer-tok",
            },
            triggeringUserId: "U01",
          },
        } as never,
        { ...ctxChannel, session: { auth: { current: null }, id: "sess_1" } } as never,
      );

      const delivered: SessionEvent = {
        data: {
          deliveryId: "del_1",
          principal: { id: "discord:G01:U01", issuer: "discord:G01", type: "user" },
        },
        type: "delivery.admitted",
      };
      const submitted: SessionEvent = {
        data: {
          deliveryId: "del_1",
          interactionId: "call_1",
          responseId: "resp_1",
          value: { optionId: "approve" },
        },
        type: "response.submitted",
      };
      const settled: SessionEvent = {
        data: {
          cause: { responseId: "resp_1" },
          interactionId: "call_1",
          outcome: "accepted",
          response: { optionId: "approve" },
        },
        type: "interaction.settled",
      };

      await defaultEvents["interaction.settled"]!(
        settled,
        eventContext(ctxChannel, [opened, delivered, submitted, settled]),
      );

      return calls().slice(1);
    };

    expect(await runScenario(false)).toEqual([
      {
        body: {
          allowed_mentions: { parse: [] },
          components: [],
          content: "Approve?\n\nApproved by <@U01>",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/source-tok/messages/@original",
      },
      {
        body: undefined,
        method: "DELETE",
        url: "https://discord.com/api/v10/webhooks/APP1/answer-tok/messages/@original",
      },
    ]);

    expect(await runScenario(true)).toEqual([
      {
        body: {
          allowed_mentions: { parse: [] },
          components: [],
          content: "Approve?\n\nApproved by <@U01>",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/source-tok/messages/@original",
      },
      {
        body: {
          allowed_mentions: { parse: [] },
          components: [],
          content: "Approve?\n\nApproved by <@U01>",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/webhooks/APP1/answer-tok/messages/@original",
      },
    ]);
  });

  it("restores enabled controls and notifies the responder on a confirmed policy refusal", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel.");
    const state: DiscordChannelState = {
      applicationId: "APP1",
      channelId: "C01",
      conversationId: "M01",
      guildId: "G01",
      hasMessageAnchor: true,
      initialResponseSent: true,
      interactionToken: null,
    };
    const ctxChannel = buildAdapterContext(channel, state);

    const opened: SessionEvent = {
      data: {
        interactionId: "call_1",
        request: {
          kind: "approval",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ],
          prompt: "Approve?",
        },
        subject: { callId: "call_1" },
      },
      type: "interaction.opened",
    };
    await defaultEvents["interaction.opened"]!(opened, eventContext(ctxChannel, [opened]));

    await channel.adapter.deliver!(
      {
        answers: [{ interactionId: "call_1", optionId: "approve" }],
        auth: {
          attributes: {},
          authenticator: "discord-interaction",
          issuer: "discord:G01",
          principalId: "discord:G01:U_BOB",
          principalType: "user",
        },
        state: {
          incomingAnswer: {
            applicationId: "APP1",
            ephemeralPrompt: false,
            interactionIds: ["call_1"],
            pendingPromptEdited: true,
            token: "tok-bob",
          },
          triggeringUserId: "U_BOB",
        },
      } as never,
      { ...ctxChannel, session: { auth: { current: null }, id: "sess_1" } } as never,
    );

    const delivered: SessionEvent = {
      data: {
        deliveryId: "del_bob",
        principal: { id: "discord:G01:U_BOB", issuer: "discord:G01", type: "user" },
      },
      type: "delivery.admitted",
    };
    const submitted: SessionEvent = {
      data: {
        deliveryId: "del_bob",
        interactionId: "call_1",
        responseId: "resp_bob",
        value: { optionId: "approve" },
      },
      type: "response.submitted",
    };
    const refused: SessionEvent = {
      data: {
        outcome: "refused",
        reason: "Only the person who asked can respond.",
        responseId: "resp_bob",
      },
      type: "response.settled",
    };

    await defaultEvents["response.settled"]!(
      refused,
      eventContext(ctxChannel, [opened, delivered, submitted, refused]),
    );

    expect(calls().slice(1)).toEqual([
      {
        body: {
          allowed_mentions: { parse: [] },
          content: "Only the person who asked can respond.",
          flags: 64,
        },
        method: "POST",
        url: "https://discord.com/api/v10/webhooks/APP1/tok-bob",
      },
      {
        body: {
          allowed_mentions: { parse: [] },
          components: APPROVAL_COMPONENTS,
          content: "Approve?",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/channels/C01/messages/M01",
      },
    ]);
  });

  it("re-applies settled state when a concurrent duplicate click arrives after settlement", async () => {
    captureLogRecords();
    const { channel, calls } = createDiscordHarness();
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel.");
    const state: DiscordChannelState = {
      applicationId: "APP1",
      channelId: "C01",
      conversationId: "M01",
      guildId: "G01",
      hasMessageAnchor: true,
      initialResponseSent: true,
      interactionToken: null,
      settledHitlPrompts: {
        call_1: {
          content: "Approve?",
          label: "Approved by <@U01>",
          messageId: "M01",
        },
      },
    };
    const ctxChannel = buildAdapterContext(channel, state);

    await channel.adapter.deliver!(
      {
        answers: [{ interactionId: "call_1", optionId: "approve" }],
        auth: null,
        state: {
          incomingAnswer: {
            applicationId: "APP1",
            ephemeralPrompt: false,
            interactionIds: ["call_1"],
            pendingPromptEdited: true,
            token: "tok-dup",
          },
          triggeringUserId: "U01",
        },
      } as never,
      { ...ctxChannel, session: { auth: { current: null }, id: "sess_1" } } as never,
    );

    expect(calls()).toEqual([
      {
        body: {
          allowed_mentions: { parse: [] },
          components: [],
          content: "Approve?\n\nApproved by <@U01>",
        },
        method: "PATCH",
        url: "https://discord.com/api/v10/channels/C01/messages/M01",
      },
    ]);
  });
});
