import { describe, expect, it } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import { renderInteractionBlocks } from "#channels/slack/hitl.js";
import { createSlackSimulator, signSlackWebhookBody } from "#channels/slack/testing/index.js";
import { verifySlackRequest } from "#channels/slack/verify.js";

describe("createSlackSimulator", () => {
  it("posts, updates in place, resolves permalinks, and rejects bot edits on human messages", async () => {
    const sim = createSlackSimulator({ now: () => 1_798_000_000_000 });
    sim.seedMessage({
      channelId: "C0SIMCHAN1",
      text: "Human prompt",
      ts: "1798000000.000050",
      userId: "U0SIMUSER1",
    });

    await expect(
      sim.invoke("chat.update", {
        channel: "C0SIMCHAN1",
        text: "Hijack",
        ts: "1798000000.000050",
      }),
    ).resolves.toEqual({ error: "cant_update_message", ok: false });
    await expect(
      sim.invoke("chat.delete", { channel: "C0SIMCHAN1", ts: "1798000000.000050" }),
    ).resolves.toEqual({ error: "cant_delete_message", ok: false });

    const posted = await sim.invoke("chat.postMessage", {
      channel: "C0SIMCHAN1",
      markdown_text: "Checking **deploy**",
      thread_ts: "1798000000.000050",
    });
    const ts = posted.ts as string;
    await expect(
      sim.invoke("chat.update", { channel: "C0SIMCHAN1", markdown_text: "All green.", ts }),
    ).resolves.toMatchObject({
      message: { text: "All green.", thread_ts: "1798000000.000050", ts },
      ok: true,
    });
    expect(sim.latestReply("C0SIMCHAN1", "1798000000.000050")).toBe("All green.");

    await expect(
      sim.invoke("chat.getPermalink", { channel: "C0SIMCHAN1", message_ts: ts }),
    ).resolves.toMatchObject({ channel: "C0SIMCHAN1", ok: true });
    await expect(sim.invoke("chat.delete", { channel: "C0SIMCHAN1", ts })).resolves.toEqual({
      channel: "C0SIMCHAN1",
      ok: true,
      ts,
    });
    await expect(
      sim.invoke("chat.getPermalink", { channel: "C0SIMCHAN1", message_ts: ts }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });
  });

  it("preserves JSON-looking scalar text through real callSlackApi form encoding", async () => {
    const sim = createSlackSimulator();
    const { api, credentials } = sim.channelOptions();

    await expect(
      callSlackApi({
        api,
        body: { channel: "C0SIMCHAN1", markdown_text: "[1, 2, 3]" },
        botToken: credentials.botToken,
        operation: "chat.postMessage",
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(sim.latestReply("C0SIMCHAN1")).toBe("[1, 2, 3]");
  });

  it("routes chat.postMessage with a user ID to a DM channel and enforces bot auth on API calls", async () => {
    const sim = createSlackSimulator();
    const { api, credentials } = sim.channelOptions();

    const dmPost = await callSlackApi({
      api,
      body: { channel: "U0ALICE001", text: "Direct ping" },
      botToken: credentials.botToken,
      operation: "chat.postMessage",
    });
    expect(dmPost).toMatchObject({ ok: true });
    const dmChannelId = dmPost.channel as string;
    expect(dmChannelId.startsWith("D")).toBe(true);
    expect(sim.latestReply(dmChannelId)).toBe("Direct ping");

    await expect(
      callSlackApi({
        api,
        body: { channel: "C0SIMCHAN1" },
        botToken: "xoxb-wrong",
        operation: "conversations.info",
      }),
    ).resolves.toEqual({ error: "invalid_auth", ok: false });
  });

  it("extracts buttons from default card.actions and ignores freeform HITL prompts in latestReply", async () => {
    const sim = createSlackSimulator();
    const { api, credentials } = sim.channelOptions();

    const multiChoice = renderInteractionBlocks({
      interactionId: "int_1",
      request: {
        kind: "question",
        options: [
          { description: "Safe rollout", id: "staging", label: "Staging" },
          { description: "Live traffic", id: "prod", label: "Production" },
        ],
        prompt: "Which environment?",
      },
      status: "open",
      stepIndex: 0,
      turnId: "turn_0",
    });
    await callSlackApi({
      api,
      body: {
        blocks: JSON.stringify(multiChoice),
        channel: "C0SIMCHAN1",
        text: "Which environment?",
        thread_ts: "1798000000.000001",
      },
      botToken: credentials.botToken,
      operation: "chat.postMessage",
    });
    expect(
      sim
        .findActions({ channelId: "C0SIMCHAN1", threadTs: "1798000000.000001" })
        .map((a) => a.label),
    ).toEqual(["Staging", "Production"]);
    expect(sim.latestReply("C0SIMCHAN1", "1798000000.000001")).toBeUndefined();

    const freeform = renderInteractionBlocks({
      interactionId: "int_2",
      request: { kind: "question", prompt: "What release notes should I include?" },
      status: "open",
      stepIndex: 0,
      turnId: "turn_1",
    });
    await callSlackApi({
      api,
      body: {
        blocks: JSON.stringify(freeform),
        channel: "C0SIMCHAN1",
        text: "What release notes should I include?",
        thread_ts: "1798000000.000002",
      },
      botToken: credentials.botToken,
      operation: "chat.postMessage",
    });
    expect(sim.latestReply("C0SIMCHAN1", "1798000000.000002")).toBeUndefined();
  });

  it("enforces ephemeral card rules, response_url JSON-only callbacks, and excludes ephemerals from reply_count", async () => {
    const sim = createSlackSimulator();
    const { api } = sim.channelOptions();
    sim.seedMessage({
      channelId: "C0SIMCHAN1",
      text: "Root",
      ts: "1798000000.000001",
      userId: "U0ALICE001",
    });

    const eph = await sim.invoke("chat.postEphemeral", {
      blocks: [
        {
          elements: [
            {
              action_id: "eve_input:eph1:button:0",
              text: { text: "Approve", type: "plain_text" },
              type: "button",
              value: "allow",
            },
          ],
          type: "actions",
        },
      ],
      channel: "C0SIMCHAN1",
      text: "Private approval",
      thread_ts: "1798000000.000001",
      user: "U0ALICE001",
    });
    const ephTs = eph.message_ts as string;

    const history = await sim.invoke("conversations.history", { channel: "C0SIMCHAN1" });
    expect((history.messages as Array<{ reply_count?: number }>)[0]?.reply_count).toBeUndefined();

    await expect(
      sim.invoke("chat.update", { channel: "C0SIMCHAN1", text: "nope", ts: ephTs }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });

    const [action] = sim.findActions({
      channelId: "C0SIMCHAN1",
      label: "Approve",
      threadTs: "1798000000.000001",
    });
    const req = sim.actionRequest({ action: action! });
    const verified = await verifySlackRequest(req, {
      signingSecret: sim.signingSecret,
      webhookVerifier: undefined,
    });
    const payload = JSON.parse(new URLSearchParams(verified).get("payload") ?? "{}") as {
      container: { is_ephemeral: boolean; message_ts: string };
      response_url: string;
      user: { id: string };
    };
    expect(payload.container).toMatchObject({ is_ephemeral: true, message_ts: ephTs });
    expect(payload.user.id).toBe("U0ALICE001");

    const formRejected = await api.fetch!(payload.response_url, {
      body: "replace_original=true&text=bad",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    expect(formRejected.status).toBe(400);

    const replaceOk = await api.fetch!(payload.response_url, {
      body: JSON.stringify({ replace_original: true, text: "Approved!" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(replaceOk.status).toBe(200);
    expect(sim.messages("C0SIMCHAN1", "1798000000.000001").find((m) => m.ts === ephTs)?.text).toBe(
      "Approved!",
    );
  });

  it("emits faithful event channel_type values, keeps code-channel thread_ts, and captures edit history", async () => {
    const sim = createSlackSimulator({ now: () => 1_700_000_000_000 });
    sim.upsertChannel({ id: "G0PRIV0001", kind: "private", name: "sec-ops" });
    sim.upsertChannel({ id: "G0MPIM0001", kind: "mpim", name: "group-dm" });

    const mentionBody = JSON.parse(
      await verifySlackRequest(sim.messageRequest({ channelId: "G0PRIV0001", text: "Hi" }), {
        signingSecret: sim.signingSecret,
        webhookVerifier: undefined,
      }),
    ) as { event: Record<string, unknown> };
    expect(mentionBody.event.type).toBe("app_mention");
    expect(mentionBody.event.channel_type).toBeUndefined();

    const privMsg = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({ channelId: "G0PRIV0001", mention: false, text: "Note" }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(privMsg.event.channel_type).toBe("group");

    const mpimMsg = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({ channelId: "G0MPIM0001", mention: false, text: "Note" }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(mpimMsg.event.channel_type).toBe("mpim");

    const codeThread = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          codeChannel: true,
          text: "Reply",
          threadTs: "1700000000.000001",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(codeThread.event.thread_ts).toBe("1700000000.000001");

    sim.seedMessage({
      channelId: "C0SIMCHAN1",
      text: "Before edit",
      threadTs: "1700000000.000010",
      ts: "1700000000.000011",
      userId: "U0SIMUSER1",
    });
    const editBody = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          channelId: "C0SIMCHAN1",
          editedTs: "1700000000.000011",
          text: "After edit",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: { message: { thread_ts: string }; previous_message: { text: string } } };
    expect(editBody.event.previous_message.text).toBe("Before edit");
    expect(editBody.event.message.thread_ts).toBe("1700000000.000010");
  });

  it("validates upload batches atomically, honors method overrides, enforces strict mode, and preserves monotonic counters on reset", async () => {
    expect(signSlackWebhookBody("secret", 1_700_000_000, '{"ok":true}')).toMatch(
      /^v0=[a-f0-9]{64}$/u,
    );

    const first = createSlackSimulator();
    const second = createSlackSimulator();
    expect(first.teamId).not.toBe(second.teamId);

    const sim = createSlackSimulator({
      methods: {
        "chat.postMessage": () =>
          Response.json(
            { error: "ratelimited", ok: false },
            { headers: { "retry-after": "2" }, status: 429 },
          ),
      },
      now: () => 1_798_000_000_000,
      strict: true,
    });
    const { api } = sim.channelOptions();

    await expect(sim.invoke("toString")).resolves.toEqual({ error: "unknown_method", ok: false });
    expect(() => sim.messageRequest({ channelId: "C0UNSEEDED", text: "Hi" })).toThrow(
      /Strict mode/i,
    );

    const rateLimited = await api.fetch!(`${sim.origin}/api/chat.postMessage`, {
      body: JSON.stringify({ channel: "C0SIMCHAN1", text: "hi" }),
      headers: {
        authorization: `Bearer ${sim.botToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("2");

    const grant = await sim.invoke("files.getUploadURLExternal", { filename: "a.txt", length: 4 });
    const fileId = grant.file_id as string;
    const uploadUrl = grant.upload_url as string;
    expect((await api.fetch!(uploadUrl, { body: "12345", method: "POST" })).status).toBe(400);
    expect((await api.fetch!(uploadUrl, { body: "1234", method: "POST" })).status).toBe(200);
    await expect(
      sim.invoke("files.completeUploadExternal", {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId }, { id: "F0MISSING" }]),
      }),
    ).resolves.toEqual({ error: "file_not_found", ok: false });
    expect(sim.files("C0SIMCHAN1")).toHaveLength(0);

    const firstMsgReq = sim.messageRequest({ channelId: "C0SIMCHAN1", text: "Before reset" });
    const firstTs = (JSON.parse(await firstMsgReq.text()) as { event: { ts: string } }).event.ts;
    const waiter = sim.waitForCall((call) => call.method === "never.called", { timeoutMs: 5_000 });
    sim.reset();
    await expect(waiter).rejects.toThrow(/reset/i);

    const afterResetReq = sim.messageRequest({ channelId: "C0SIMCHAN1", text: "After reset" });
    const afterTs = (JSON.parse(await afterResetReq.text()) as { event: { ts: string } }).event.ts;
    expect(afterTs > firstTs).toBe(true);
  });

  it("preserves seeded bot_profile, legacy attachments, and inbound action_token", async () => {
    const sim = createSlackSimulator();
    sim.seedMessage({
      attachments: [{ fallback: "Alert summary", text: "CPU high", title: "Datadog" }],
      botId: "B0ALERT01",
      channelId: "C0SIMCHAN1",
      text: "",
      ts: "1798000000.000090",
      username: "Datadog",
    });

    await expect(
      sim.invoke("conversations.replies", {
        channel: "C0SIMCHAN1",
        inclusive: true,
        limit: 1,
        ts: "1798000000.000090",
      }),
    ).resolves.toMatchObject({
      messages: [
        {
          attachments: [{ text: "CPU high", title: "Datadog" }],
          bot_id: "B0ALERT01",
          bot_profile: { name: "Datadog" },
          ts: "1798000000.000090",
        },
      ],
      ok: true,
    });

    const req = sim.messageRequest({
      actionToken: "act_tok_123",
      channelId: "C0SIMCHAN1",
      text: "Search recent deploy threads",
    });
    const parsed = JSON.parse(
      await verifySlackRequest(req, {
        signingSecret: sim.signingSecret,
        webhookVerifier: undefined,
      }),
    ) as { event: { action_token?: string } };
    expect(parsed.event.action_token).toBe("act_tok_123");
  });

  it("isolates implicit DMs per user, isolates throwing waitForCall predicates, orders latestReply by ts, and avoids stateful regex bugs", async () => {
    const sim = createSlackSimulator();
    const aliceDm = JSON.parse(
      await sim.messageRequest({ dm: true, text: "Hi from Alice", userId: "U0ALICE01" }).text(),
    ) as { event: { channel: string } };
    const bobDm = JSON.parse(
      await sim.messageRequest({ dm: true, text: "Hi from Bob", userId: "U0BOB0001" }).text(),
    ) as { event: { channel: string } };
    expect(aliceDm.event.channel).not.toBe(bobDm.event.channel);

    const badWaiter = sim.waitForCall(() => {
      throw new Error("boom in predicate");
    });
    await expect(sim.invoke("auth.test")).resolves.toMatchObject({ ok: true });
    await expect(badWaiter).rejects.toThrow("boom in predicate");

    sim.seedMessage({
      botId: "B0OTHER01",
      channelId: "C0SIMCHAN1",
      text: "External bot",
      ts: "1798000000.000050",
    });
    const externalBotReplies = await sim.invoke("conversations.replies", {
      channel: "C0SIMCHAN1",
      inclusive: true,
      limit: 1,
      ts: "1798000000.000050",
    });
    expect(externalBotReplies).toMatchObject({
      messages: [{ bot_profile: { id: "B0OTHER01" } }],
      ok: true,
    });
    expect(
      (externalBotReplies.messages as Array<{ bot_profile?: { name?: string } }>)[0]?.bot_profile
        ?.name,
    ).toBeUndefined();

    sim.seedMessage({
      botId: sim.botId,
      channelId: "C0SIMCHAN1",
      text: "Newer reply",
      ts: "1798000000.000200",
      userId: sim.botUserId,
    });
    sim.seedMessage({
      botId: sim.botId,
      channelId: "C0SIMCHAN1",
      text: "Older reply inserted later",
      ts: "1798000000.000100",
      userId: sim.botUserId,
    });
    expect(sim.latestReply("C0SIMCHAN1")).toBe("Newer reply");

    await sim.invoke("chat.postMessage", {
      blocks: [
        {
          elements: [
            {
              action_id: "a1",
              text: { text: "Approve", type: "plain_text" },
              type: "button",
              value: "1",
            },
            {
              action_id: "a2",
              text: { text: "Approve", type: "plain_text" },
              type: "button",
              value: "2",
            },
          ],
          type: "actions",
        },
      ],
      channel: "C0SIMCHAN1",
      text: "Two buttons",
      thread_ts: "1798000000.000300",
    });
    expect(
      sim.findActions({
        channelId: "C0SIMCHAN1",
        label: /Approve/g,
        threadTs: "1798000000.000300",
      }),
    ).toHaveLength(2);
  });
});
