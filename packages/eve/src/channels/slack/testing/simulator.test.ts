import { afterEach, describe, expect, it, vi } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import { renderInteractionBlocks } from "#channels/slack/hitl.js";
import { createLocalSlackChannelOptions } from "#channels/slack/testing/local-options.js";
import { createSlackSimulator, signSlackWebhookBody } from "#channels/slack/testing/index.js";
import { verifySlackRequest } from "#channels/slack/verify.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createSlackSimulator Web API & parity", () => {
  it("handles messages, markdown normalization, in-place updates, reactions, and strict permalink checks", async () => {
    const sim = createSlackSimulator({ now: () => 1_798_000_000_000 });
    sim.seed({
      channels: [{ id: "C0PUB00001", name: "eng-platform" }],
      messages: [
        {
          channelId: "C0PUB00001",
          text: "Deploy looks green",
          ts: "1798000000.000050",
          userId: "U0ALICE001",
        },
      ],
      users: [
        { displayName: "Alice", email: "alice@example.com", id: "U0ALICE001", name: "alice" },
      ],
    });

    await expect(sim.invoke("auth.test")).resolves.toMatchObject({
      bot_id: sim.botId,
      ok: true,
      team_id: sim.teamId,
      user_id: sim.botUserId,
    });

    await expect(
      sim.invoke("assistant.threads.setStatus", {
        channel_id: "C0PUB00001",
        status: "Thinking...",
        thread_ts: "1798000000.000050",
      }),
    ).resolves.toEqual({ ok: true });
    expect(sim.threadStatus("C0PUB00001", "1798000000.000050")).toBe("Thinking...");

    const posted = await sim.invoke("chat.postMessage", {
      blocks: JSON.stringify([{ text: { text: "Checking", type: "mrkdwn" }, type: "section" }]),
      channel: "C0PUB00001",
      markdown_text: "Checking **deploy**",
      thread_ts: "1798000000.000050",
    });
    expect(posted).toMatchObject({
      channel: "C0PUB00001",
      message: { text: "Checking **deploy**", thread_ts: "1798000000.000050" },
      ok: true,
    });
    expect(sim.threadStatus("C0PUB00001", "1798000000.000050")).toBeUndefined();
    const postedTs = posted.ts as string;

    await expect(
      sim.invoke("chat.update", {
        channel: "C0PUB00001",
        markdown_text: "All checks green.",
        ts: postedTs,
      }),
    ).resolves.toMatchObject({
      message: { text: "All checks green.", thread_ts: "1798000000.000050", ts: postedTs },
      ok: true,
      text: "All checks green.",
    });
    expect(sim.latestReply("C0PUB00001", "1798000000.000050")).toBe("All checks green.");

    await expect(
      sim.invoke("chat.getPermalink", { channel: "C0PUB00001", message_ts: postedTs }),
    ).resolves.toEqual({
      channel: "C0PUB00001",
      ok: true,
      permalink: `${sim.origin}/archives/C0PUB00001/p${postedTs.replace(".", "")}`,
    });
    await expect(
      sim.invoke("chat.getPermalink", { channel: "C0PUB00001", message_ts: "1798000000.999999" }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });

    await expect(
      sim.invoke("reactions.add", {
        channel: "C0PUB00001",
        name: "thumbsup",
        timestamp: "1798000000.000050",
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      sim.invoke("reactions.add", {
        channel: "C0PUB00001",
        name: "thumbsup",
        timestamp: "1798000000.000050",
      }),
    ).resolves.toEqual({ error: "already_reacted", ok: false });
    await expect(
      sim.invoke("reactions.remove", {
        channel: "C0PUB00001",
        name: "thumbsup",
        timestamp: "1798000000.000050",
      }),
    ).resolves.toEqual({ ok: true });

    await expect(
      sim.invoke("chat.delete", { channel: "C0PUB00001", ts: postedTs }),
    ).resolves.toEqual({ channel: "C0PUB00001", ok: true, ts: postedTs });
    await expect(
      sim.invoke("chat.getPermalink", { channel: "C0PUB00001", message_ts: postedTs }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });
  });

  it("preserves JSON-looking scalar text through real callSlackApi form encoding and routes DM posts to user IDs", async () => {
    const sim = createSlackSimulator();
    const { api, credentials } = sim.channelOptions();

    const jsonReply = await callSlackApi({
      api,
      body: { channel: "C0SIMCHAN1", markdown_text: "[1, 2, 3]" },
      botToken: credentials.botToken,
      operation: "chat.postMessage",
    });
    expect(jsonReply).toMatchObject({ ok: true });
    expect(sim.latestReply("C0SIMCHAN1")).toBe("[1, 2, 3]");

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

    const badAuth = await callSlackApi({
      api,
      body: { channel: "C0SIMCHAN1" },
      botToken: "xoxb-wrong",
      operation: "conversations.info",
    });
    expect(badAuth).toEqual({ error: "invalid_auth", ok: false });
  });

  it("extracts buttons from default card.actions HITL blocks and enforces ephemeral container & response_url rules", async () => {
    const sim = createSlackSimulator();
    const { api, credentials } = sim.channelOptions();
    const renderedBlocks = renderInteractionBlocks({
      interactionId: "int_1",
      request: {
        kind: "question",
        options: [
          { description: "Safe rollout", id: "staging", label: "Staging" },
          { description: "Live traffic", id: "prod", label: "Production" },
        ],
        prompt: "Which environment should I deploy?",
      },
      status: "open",
      stepIndex: 0,
      turnId: "turn_0",
    });

    await callSlackApi({
      api,
      body: {
        blocks: JSON.stringify(renderedBlocks),
        channel: "C0SIMCHAN1",
        text: "Which environment should I deploy?",
        thread_ts: "1798000000.000001",
      },
      botToken: credentials.botToken,
      operation: "chat.postMessage",
    });

    const cardActions = sim.findActions({ channelId: "C0SIMCHAN1", threadTs: "1798000000.000001" });
    expect(cardActions.map((a) => a.label)).toEqual(["Staging", "Production"]);
    expect(sim.latestReply("C0SIMCHAN1", "1798000000.000001")).toBeUndefined();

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

    await expect(
      sim.invoke("chat.update", { channel: "C0SIMCHAN1", text: "nope", ts: ephTs }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });
    await expect(sim.invoke("chat.delete", { channel: "C0SIMCHAN1", ts: ephTs })).resolves.toEqual({
      error: "message_not_found",
      ok: false,
    });

    const [ephAction] = sim.findActions({
      channelId: "C0SIMCHAN1",
      label: "Approve",
      threadTs: "1798000000.000001",
    });
    expect(ephAction?.isEphemeral).toBe(true);
    expect(ephAction?.ephemeralUserId).toBe("U0ALICE001");

    const actionReq = sim.actionRequest({
      action: ephAction!,
      url: "https://agent.example.com/eve/v1/slack",
    });
    const verifiedBody = await verifySlackRequest(actionReq.clone(), {
      signingSecret: sim.signingSecret,
      webhookVerifier: undefined,
    });
    const payload = JSON.parse(new URLSearchParams(verifiedBody).get("payload") ?? "{}") as {
      container: { is_ephemeral: boolean; message_ts: string };
      response_url: string;
      user: { id: string };
    };
    expect(payload.container).toMatchObject({ is_ephemeral: true, message_ts: ephTs });
    expect(payload.user.id).toBe("U0ALICE001");

    const replaceRes = await api.fetch!(payload.response_url, {
      body: JSON.stringify({ replace_original: true, text: "Approved!" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(replaceRes.status).toBe(200);
    expect(sim.messages("C0SIMCHAN1", "1798000000.000001").find((m) => m.ts === ephTs)?.text).toBe(
      "Approved!",
    );

    const ephemeralReply = await api.fetch!(payload.response_url, {
      body: JSON.stringify({ text: "Ephemeral follow-up" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(ephemeralReply.status).toBe(200);
    const followUp = sim
      .messages("C0SIMCHAN1", "1798000000.000001")
      .find((m) => m.text === "Ephemeral follow-up");
    expect(followUp?.ephemeralUserId).toBe("U0ALICE001");

    const deleteRes = await api.fetch!(payload.response_url, {
      body: JSON.stringify({ delete_original: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(deleteRes.status).toBe(200);
    const deleteAgain = await api.fetch!(payload.response_url, {
      body: JSON.stringify({ delete_original: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(deleteAgain.status).toBe(404);
  });

  it("emits faithful event channel_type values, preserves code-channel thread_ts, and captures edit history", async () => {
    const sim = createSlackSimulator({ now: () => 1_700_000_000_000 });
    sim.upsertChannel({ id: "G0PRIV0001", kind: "private", name: "secret-team" });
    sim.upsertChannel({ id: "G0MPIM0001", kind: "mpim", name: "group-dm" });

    const mentionReq = sim.messageRequest({
      channelId: "G0PRIV0001",
      text: "Check status",
      url: "https://agent.example.com/eve/v1/slack",
    });
    const mentionBody = JSON.parse(
      await verifySlackRequest(mentionReq, {
        signingSecret: sim.signingSecret,
        webhookVerifier: undefined,
      }),
    ) as { event: Record<string, unknown> };
    expect(mentionBody.event.type).toBe("app_mention");
    expect(mentionBody.event.channel_type).toBeUndefined();

    const privMsg = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          channelId: "G0PRIV0001",
          mention: false,
          text: "Private note",
          url: "https://agent.example.com/eve/v1/slack",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(privMsg.event.channel_type).toBe("group");

    const mpimMsg = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          channelId: "G0MPIM0001",
          mention: false,
          text: "Group DM note",
          url: "https://agent.example.com/eve/v1/slack",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(mpimMsg.event.channel_type).toBe("mpim");

    const codeThreadMsg = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          codeChannel: true,
          text: "Reply in thread",
          threadTs: "1700000000.000001",
          url: "https://agent.example.com/eve/v1/slack",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: Record<string, unknown> };
    expect(codeThreadMsg.event.thread_ts).toBe("1700000000.000001");

    sim.seedMessage({
      channelId: "C0SIMCHAN1",
      text: "Original message",
      threadTs: "1700000000.000010",
      ts: "1700000000.000011",
      userId: "U0SIMUSER1",
    });
    const editBody = JSON.parse(
      await verifySlackRequest(
        sim.messageRequest({
          channelId: "C0SIMCHAN1",
          editedTs: "1700000000.000011",
          text: "Edited message",
          url: "https://agent.example.com/eve/v1/slack",
        }),
        { signingSecret: sim.signingSecret, webhookVerifier: undefined },
      ),
    ) as { event: { message: { thread_ts: string }; previous_message: { text: string } } };
    expect(editBody.event.previous_message.text).toBe("Original message");
    expect(editBody.event.message.thread_ts).toBe("1700000000.000010");
  });

  it("validates file upload batches atomically, enforces strict mode, isolates default workspace IDs, and supports method overrides", async () => {
    const first = createSlackSimulator();
    const second = createSlackSimulator();
    expect(first.teamId).not.toBe(second.teamId);
    expect(first.appId).not.toBe(second.appId);

    const sim = createSlackSimulator({
      methods: {
        "chat.postMessage": () =>
          Response.json(
            { error: "ratelimited", ok: false },
            { headers: { "retry-after": "2" }, status: 429 },
          ),
      },
      strict: true,
    });
    const { api } = sim.channelOptions();

    await expect(sim.invoke("toString")).resolves.toEqual({ error: "unknown_method", ok: false });
    await expect(sim.invoke("conversations.info", { channel: "C0UNKNOWN1" })).resolves.toEqual({
      error: "channel_not_found",
      ok: false,
    });
    await expect(
      sim.invoke("conversations.invite", { channel: "C0SIMCHAN1", users: "U0UNKNOWN1" }),
    ).resolves.toEqual({ error: "user_not_found", ok: false });

    const grant = await sim.invoke("files.getUploadURLExternal", {
      filename: "data.csv",
      length: 4,
    });
    const fileId = grant.file_id as string;
    const uploadUrl = grant.upload_url as string;

    const wrongLength = await api.fetch!(uploadUrl, { body: "12345", method: "POST" });
    expect(wrongLength.status).toBe(400);
    const rightLength = await api.fetch!(uploadUrl, { body: "1234", method: "POST" });
    expect(rightLength.status).toBe(200);

    await expect(
      sim.invoke("files.completeUploadExternal", {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId }, { id: "F0MISSING" }]),
      }),
    ).resolves.toEqual({ error: "file_not_found", ok: false });
    expect(sim.files("C0SIMCHAN1")).toHaveLength(0);

    await expect(
      sim.invoke("files.completeUploadExternal", {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId, title: "data.csv" }]),
      }),
    ).resolves.toMatchObject({ files: [{ id: fileId, name: "data.csv" }], ok: true });
    expect(sim.files("C0SIMCHAN1")).toHaveLength(1);

    const fileUrl = sim.files("C0SIMCHAN1")[0]!.urlPrivate;
    expect((await api.fetch!(fileUrl)).status).toBe(401);
    const download = await api.fetch!(fileUrl, {
      headers: { authorization: `Bearer ${sim.botToken}` },
    });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("1234");

    const beforeResetCount = sim.calls.at(-1)!.index;
    sim.reset();
    await sim.invoke("auth.test");
    expect(sim.calls[0]!.index).toBeGreaterThan(beforeResetCount);
  });

  it("guards createLocalSlackChannelOptions against hosted deployments and invalid local inputs", () => {
    expect(signSlackWebhookBody("secret", 1_700_000_000, '{"ok":true}')).toMatch(
      /^v0=[a-f0-9]{64}$/u,
    );

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("VERCEL_REGION", "");
    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api",
        botToken: "xoxb-sim",
        signingSecret: "sim-secret",
      }),
    ).toEqual({
      api: {
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        fileBaseUrl: "http://127.0.0.1:41234/files/",
      },
      credentials: { botToken: "xoxb-sim", signingSecret: "sim-secret" },
    });

    expect(() =>
      createLocalSlackChannelOptions({
        apiBaseUrl: "https://evil.example/api/",
        botToken: "xoxb-sim",
        signingSecret: "sim-secret",
      }),
    ).toThrow(/http:/i);

    expect(() =>
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://user:pass@127.0.0.1:41234/api/",
        botToken: "xoxb-sim",
        signingSecret: "sim-secret",
      }),
    ).toThrow(/credentials/i);

    expect(() =>
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        botToken: "  ",
        signingSecret: "sim-secret",
      }),
    ).toThrow(/botToken/i);

    vi.stubEnv("VERCEL_ENV", "production");
    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        botToken: "xoxb-sim",
        signingSecret: "sim-secret",
      }),
    ).toBeUndefined();

    vi.stubEnv("VERCEL_ENV", "preview");
    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        botToken: "xoxb-sim",
        signingSecret: "sim-secret",
      }),
    ).toBeUndefined();
  });
});
