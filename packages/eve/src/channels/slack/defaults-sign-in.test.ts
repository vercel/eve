import { describe, expect, it, vi } from "vitest";

import type { SignIn } from "#channel/sign-in.js";
import type { InteractionOutcome } from "#channels/slack/connections.js";
import { settleSlackSignIn, showSlackSignIn } from "#channels/slack/defaults.js";

const signIn: SignIn = {
  displayName: "GitHub",
  interactionId: "int_0",
  name: "github",
  principalId: "principal_0",
  turnId: "turn_0",
  url: "https://connect.example.com/authorize/sca_abc",
};

type SlackBody = Record<string, unknown>;
type SlackReply = Record<string, unknown> & { readonly ok: boolean };

function context(input: {
  readonly threadTs: string;
  readonly channelId?: string;
  readonly codeChannel?: boolean;
  readonly reply?: (operation: string, body: SlackBody) => SlackReply | undefined;
}) {
  const channelId = input.channelId ?? "C01";
  const state: Record<string, unknown> = {
    channelId,
    codeChannel: input.codeChannel === true,
    slackUsersByPrincipal: { principal_0: "U777", principal_1: "U888" },
    threadTs: input.threadTs || null,
  };
  let sent = 0;
  const request = vi.fn(async (operation: string, body: SlackBody): Promise<SlackReply> => {
    const override = input.reply?.(operation, body);
    if (override !== undefined) return override;
    if (operation === "chat.postMessage" && String(body.channel).startsWith("U")) {
      sent += 1;
      return {
        channel: `D${String(body.channel).slice(1)}`,
        ok: true,
        ts: `1700000000.00020${sent}`,
      };
    }
    return { ok: true };
  });
  const thread = {
    post: vi.fn(async (_message: string) => ({ id: "1700000000.000100", raw: { ok: true } })),
    postEphemeral: vi.fn(async (_user: string, _message: SlackBody) => ({
      id: "",
      raw: { ok: true },
    })),
    startTyping: vi.fn(async () => undefined),
  };
  const slack = {
    channelId,
    codeChannel: input.codeChannel === true,
    request,
    teamId: undefined,
    threadTs: input.threadTs,
  };
  const channel = { slack, state, thread } as never;
  return { channel, request, state, thread };
}

type Request = ReturnType<typeof context>["request"];

function directMessages(request: Request, user = "U777"): SlackBody[] {
  return request.mock.calls
    .filter(([operation, body]) => operation === "chat.postMessage" && body.channel === user)
    .map(([, body]) => body);
}

function calls(request: Request, operation: string): SlackBody[] {
  return request.mock.calls.filter(([name]) => name === operation).map(([, body]) => body);
}

function settled(interactionId: string, outcome: InteractionOutcome) {
  return { interactionId, outcome };
}

describe("showSlackSignIn", () => {
  it("sends the prompt to the person's DM when the session has no thread", async () => {
    const { channel, request, state, thread } = context({ threadTs: "" });

    await showSlackSignIn(signIn, channel);

    expect(thread.post).not.toHaveBeenCalled();
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    const sent = directMessages(request);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(signIn.url);
    expect(JSON.stringify(sent[0]?.blocks)).toContain("This is for your request in <#C01>.");
    expect(state.pendingAuthDirectMessages).toEqual({
      int_0: { channelId: "D777", ts: "1700000000.000201" },
    });
    const dmActions = (
      sent[0]?.blocks as Array<{ type?: string; elements?: Array<Record<string, unknown>> }>
    )?.find((block) => block.type === "actions");
    expect(dmActions?.elements?.[0]).not.toHaveProperty("action_id");
  });

  it("tags the ephemeral Connect button so clicking it removes the ephemeral prompt", async () => {
    const { channel, thread } = context({ threadTs: "1700000000.000001" });

    await showSlackSignIn(signIn, channel);

    expect(thread.postEphemeral).toHaveBeenCalledTimes(1);
    const ephemeral = thread.postEphemeral.mock.calls[0]?.[1];
    const actions = (
      ephemeral?.blocks as Array<{ type?: string; elements?: Array<Record<string, unknown>> }>
    )?.find((block) => block.type === "actions");
    expect(actions?.elements?.[0]).toMatchObject({ action_id: "eve_sign_in:connect" });
  });

  it("sends one DM when the same sign-in opens again", async () => {
    const { channel, request } = context({ threadTs: "" });

    await showSlackSignIn(signIn, channel);
    await showSlackSignIn(signIn, channel);

    expect(directMessages(request)).toHaveLength(1);
  });

  it("sends a new DM for a later sign-in to the same connection", async () => {
    const later: SignIn = {
      ...signIn,
      interactionId: "int_1",
      url: "https://connect.example.com/authorize/sca_def",
    };
    const { channel, request, state } = context({ threadTs: "" });

    await showSlackSignIn(signIn, channel);
    await showSlackSignIn(later, channel);

    const sent = directMessages(request);
    expect(sent.map((body) => body.text)).toEqual([
      expect.stringContaining("sca_abc"),
      expect.stringContaining("sca_def"),
    ]);

    await settleSlackSignIn(signIn, settled("int_0", "declined"), channel);

    expect(calls(request, "chat.update").map((body) => body.ts)).toEqual(["1700000000.000201"]);
    expect(state.pendingAuthDirectMessages).toEqual({
      int_1: { channelId: "D777", ts: "1700000000.000202" },
    });
  });

  it("sends an approval responder's sign-in to that responder's DM", async () => {
    const responder: SignIn = {
      ...signIn,
      interactionId: "int_2",
      principalId: "principal_1",
      responseId: "resp_0",
    };
    const { channel, request, thread } = context({ threadTs: "" });

    await showSlackSignIn(responder, channel);

    expect(directMessages(request, "U777")).toHaveLength(0);
    expect(directMessages(request, "U888")).toHaveLength(1);
    expect(thread.post).not.toHaveBeenCalled();
  });

  it("doesn't name the conversation when the session is already a DM", async () => {
    const { channel, request } = context({ channelId: "D777", threadTs: "" });

    await showSlackSignIn(signIn, channel);

    const sent = directMessages(request);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]?.blocks)).not.toContain("This is for your request in");
  });

  it("falls back to an ephemeral prompt in the channel when the DM can't be sent without posting publicly", async () => {
    const { channel, thread } = context({
      reply: (operation, body) =>
        operation === "chat.postMessage" && body.channel === "U777"
          ? { error: "channel_not_found", ok: false }
          : undefined,
      threadTs: "",
    });

    await showSlackSignIn(signIn, channel);

    expect(thread.postEphemeral).toHaveBeenCalledOnce();
    expect(thread.post).not.toHaveBeenCalled();
  });

  it("keeps the channel quiet when Slack's DM reply has no ts to edit", async () => {
    const { channel, request, state, thread } = context({
      reply: (operation, body) =>
        operation === "chat.postMessage" && body.channel === "U777" ? { ok: true } : undefined,
      threadTs: "",
    });

    await showSlackSignIn(signIn, channel);

    expect(directMessages(request)).toHaveLength(1);
    expect(thread.post).not.toHaveBeenCalled();
    expect(state.pendingAuthDirectMessages).toBeUndefined();
  });

  it("sends only the private ephemeral prompt in a thread and posts no public status or settlement message", async () => {
    const { channel, request, thread } = context({ threadTs: "1700000000.000001" });

    await showSlackSignIn(signIn, channel);

    expect(directMessages(request)).toHaveLength(0);
    expect(thread.postEphemeral).toHaveBeenCalledOnce();
    expect(thread.post).not.toHaveBeenCalled();

    await settleSlackSignIn(signIn, settled("int_0", "accepted"), channel);

    expect(thread.post).not.toHaveBeenCalled();
    expect(calls(request, "chat.update")).toHaveLength(0);
  });

  it("sends only the private ephemeral prompt in a code channel without posting publicly", async () => {
    const { channel, request, thread } = context({ codeChannel: true, threadTs: "" });

    await showSlackSignIn(signIn, channel);

    expect(directMessages(request)).toHaveLength(0);
    expect(thread.postEphemeral).toHaveBeenCalledOnce();
    expect(thread.post).not.toHaveBeenCalled();
  });

  it("posts the public fallback notice only when private ephemeral delivery fails", async () => {
    const { channel, thread } = context({ threadTs: "1700000000.000001" });
    thread.postEphemeral.mockRejectedValueOnce(new Error("channel_not_found"));

    await showSlackSignIn(signIn, channel);

    expect(thread.post).toHaveBeenCalledWith(
      "GitHub needs to be connected to continue, but the sign-in link couldn't be sent privately.",
    );
  });

  it("delivers a second user's private ephemeral prompt without posting a public status", async () => {
    const { channel, state, thread } = context({ threadTs: "1700000000.000001" });
    state.slackUsersByPrincipal = Object.assign({}, state.slackUsersByPrincipal, {
      "slack:T1:U888": "U888",
    });

    await showSlackSignIn(signIn, channel);
    await showSlackSignIn(
      {
        ...signIn,
        interactionId: "int_1",
        principalId: "slack:T1:U888",
        url: "https://connect.example/u888",
      },
      channel,
    );

    expect(thread.post).not.toHaveBeenCalled();
    expect(thread.postEphemeral).toHaveBeenCalledTimes(2);
    expect(thread.postEphemeral).toHaveBeenNthCalledWith(
      1,
      "U777",
      expect.objectContaining({ text: expect.stringContaining(signIn.url!) }),
    );
    expect(thread.postEphemeral).toHaveBeenNthCalledWith(
      2,
      "U888",
      expect.objectContaining({ text: expect.stringContaining("https://connect.example/u888") }),
    );
  });
});

describe("settleSlackSignIn", () => {
  it.each([
    ["accepted", ":white_check_mark: GitHub connected"],
    ["declined", "GitHub sign-in cancelled"],
    ["failed", ":x: GitHub authorization failed"],
  ] as const)("edits the DM prompt in place when the sign-in is %s", async (outcome, text) => {
    const { channel, request, state } = context({ threadTs: "" });
    await showSlackSignIn(signIn, channel);

    await settleSlackSignIn(signIn, settled("int_0", outcome), channel);

    expect(calls(request, "chat.update")).toEqual([
      {
        blocks: [{ text: { text, type: "mrkdwn" }, type: "section" }],
        channel: "D777",
        text,
        ts: "1700000000.000201",
      },
    ]);
    expect(calls(request, "chat.delete")).toHaveLength(0);
    expect(state.pendingAuthDirectMessages).toEqual({});
  });

  it("deletes the DM prompt when Slack refuses the edit", async () => {
    const { channel, request, state } = context({
      reply: (operation) =>
        operation === "chat.update" ? { error: "cant_update_message", ok: false } : undefined,
      threadTs: "",
    });
    await showSlackSignIn(signIn, channel);

    await settleSlackSignIn(signIn, settled("int_0", "accepted"), channel);

    expect(calls(request, "chat.delete")).toEqual([{ channel: "D777", ts: "1700000000.000201" }]);
    expect(state.pendingAuthDirectMessages).toEqual({});
  });
});
