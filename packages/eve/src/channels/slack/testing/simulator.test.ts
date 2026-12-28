import { describe, expect, it } from "vitest";

import {
  createLocalSlackChannelOptions,
  createSlackSimulator,
  signSlackWebhookBody,
} from "#channels/slack/testing/index.js";
import { verifySlackRequest } from "#channels/slack/verify.js";

describe("createSlackSimulator", () => {
  it("handles core Slack Web API methods, markdown normalization, in-place updates, reactions, and statuses", async () => {
    const sim = createSlackSimulator({
      now: () => 1_798_000_000_000,
      teamId: "T0TEST0001",
    });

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
      team_id: "T0TEST0001",
      user_id: sim.botUserId,
    });

    await expect(sim.invoke("users.info", { user: "U0ALICE001" })).resolves.toMatchObject({
      ok: true,
      user: {
        id: "U0ALICE001",
        name: "alice",
        profile: { display_name: "Alice", email: "alice@example.com" },
        team_id: "T0TEST0001",
      },
    });

    await expect(
      sim.invoke("conversations.info", { channel: "C0PUB00001" }),
    ).resolves.toMatchObject({
      channel: {
        context_team_id: "T0TEST0001",
        id: "C0PUB00001",
        is_channel: true,
        is_private: false,
        name: "eng-platform",
      },
      ok: true,
    });

    const dmOpen = await sim.invoke("conversations.open", { users: "U0ALICE001" });
    expect(dmOpen).toMatchObject({
      channel: { is_im: true, user: "U0ALICE001" },
      ok: true,
    });
    const dmChannelId = (dmOpen.channel as { id: string }).id;
    await expect(sim.invoke("conversations.open", { users: "U0ALICE001" })).resolves.toMatchObject({
      already_open: true,
      channel: { id: dmChannelId },
      ok: true,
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
      message: {
        blocks: [{ type: "section" }],
        text: "Checking **deploy**",
        thread_ts: "1798000000.000050",
      },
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
      ts: postedTs,
    });
    expect(sim.latestReply("C0PUB00001", "1798000000.000050")).toBe("All checks green.");

    await expect(
      sim.invoke("chat.update", {
        channel: "C0PUB00001",
        text: "Missing",
        ts: "1798000000.999999",
      }),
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
    expect(sim.reactions("C0PUB00001", "1798000000.000050")).toEqual([
      { name: "thumbsup", userId: sim.botUserId },
    ]);
    await expect(
      sim.invoke("reactions.remove", {
        channel: "C0PUB00001",
        name: "thumbsup",
        timestamp: "1798000000.000050",
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      sim.invoke("reactions.remove", {
        channel: "C0PUB00001",
        name: "thumbsup",
        timestamp: "1798000000.000050",
      }),
    ).resolves.toEqual({ error: "no_reaction", ok: false });

    await expect(
      sim.invoke("chat.postEphemeral", {
        channel: "C0PUB00001",
        text: "Only for Alice",
        user: "U0ALICE001",
      }),
    ).resolves.toMatchObject({ channel: "C0PUB00001", ok: true });

    await expect(
      sim.invoke("chat.getPermalink", {
        channel: "C0PUB00001",
        message_ts: "1798000000.000050",
      }),
    ).resolves.toEqual({
      channel: "C0PUB00001",
      ok: true,
      permalink: `${sim.origin}/archives/C0PUB00001/p1798000000000050`,
    });

    await expect(
      sim.invoke("chat.delete", { channel: "C0PUB00001", ts: postedTs }),
    ).resolves.toEqual({ channel: "C0PUB00001", ok: true, ts: postedTs });
    await expect(
      sim.invoke("chat.delete", { channel: "C0PUB00001", ts: postedTs }),
    ).resolves.toEqual({ error: "message_not_found", ok: false });
  });

  it("supports code channels, Agent Session statuses, file uploads/downloads, and views", async () => {
    const sim = createSlackSimulator({ now: () => 1_798_000_000_000 });
    sim.seedMessage({
      channelId: "C0SIMCHAN1",
      text: "Root message",
      ts: "1798000000.000010",
      userId: "U0SIMUSER1",
    });

    const created = await sim.invoke("agents.conversations.create", {
      is_private: true,
      name: "Fix flaky test",
    });
    expect(created).toEqual({ channel_id: "C0SIMCODE2", ok: true });
    await expect(
      sim.invoke("conversations.info", { channel: "C0SIMCODE2" }),
    ).resolves.toMatchObject({
      channel: {
        id: "C0SIMCODE2",
        is_private: true,
        name: "Fix flaky test",
        properties: { record_channel: { record_type: "agent_channel" } },
      },
      ok: true,
    });

    await expect(
      sim.invoke("agents.sessions.setStatus", {
        channel_id: "C0SIMCODE2",
        status: "processing",
      }),
    ).resolves.toEqual({ ok: true });
    expect(sim.sessionStatus("C0SIMCODE2")).toBe("processing");

    await expect(
      sim.invoke("agents.conversations.archive", { channel_id: "C0SIMCODE2" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      sim.invoke("conversations.info", { channel: "C0SIMCODE2" }),
    ).resolves.toMatchObject({ channel: { is_archived: true }, ok: true });

    const grant = await sim.invoke("files.getUploadURLExternal", {
      alt_txt: "Chart",
      filename: "report.csv",
      length: 9,
    });
    expect(grant.ok).toBe(true);
    const fileId = grant.file_id as string;
    const uploadUrl = grant.upload_url as string;

    await expect(
      sim.invoke("files.completeUploadExternal", {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId, title: "report.csv" }]),
        thread_ts: "1798000000.000010",
      }),
    ).resolves.toEqual({ error: "file_not_found", ok: false });

    const uploadResponse = await sim.fetch(uploadUrl, { body: "a,b\n1,2\n", method: "POST" });
    expect(uploadResponse.status).toBe(200);
    const replayUpload = await sim.fetch(uploadUrl, { body: "replay", method: "POST" });
    expect(replayUpload.status).toBe(404);

    await expect(
      sim.invoke("files.completeUploadExternal", {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId, title: "report.csv" }]),
        thread_ts: "1798000000.000010",
      }),
    ).resolves.toMatchObject({
      files: [{ id: fileId, name: "report.csv", title: "report.csv" }],
      ok: true,
    });

    const replies = await sim.invoke("conversations.replies", {
      channel: "C0SIMCHAN1",
      ts: "1798000000.000010",
    });
    expect(replies).toMatchObject({
      messages: [
        { text: "Root message", ts: "1798000000.000010" },
        { files: [{ id: fileId, name: "report.csv" }], thread_ts: "1798000000.000010" },
      ],
      ok: true,
    });

    const stored = sim.files("C0SIMCHAN1", "1798000000.000010");
    expect(stored).toHaveLength(1);
    const download = await sim.fetch(stored[0]!.urlPrivate);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("a,b\n1,2\n");
    expect(Buffer.from(sim.readFile(fileId)!).toString("utf8")).toBe("a,b\n1,2\n");

    const openedView = await sim.invoke("views.open", {
      trigger_id: "trig_1",
      view: { callback_id: "review_modal", title: { text: "Review", type: "plain_text" } },
    });
    expect(openedView).toMatchObject({ ok: true, view: { callback_id: "review_modal" } });
    expect(sim.views).toHaveLength(1);
  });

  it("fails closed on unknown methods, enforces strict mode, and supports method overrides", async () => {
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

    await expect(sim.invoke("admin.users.remove", { user_id: "U1" })).resolves.toEqual({
      error: "unknown_method",
      ok: false,
    });
    await expect(sim.invoke("conversations.info", { channel: "C0UNKNOWN1" })).resolves.toEqual({
      error: "channel_not_found",
      ok: false,
    });
    await expect(sim.invoke("users.info", { user: "U0UNKNOWN1" })).resolves.toEqual({
      error: "user_not_found",
      ok: false,
    });

    const rateLimited = await sim.fetch(`${sim.apiBaseUrl}chat.postMessage`, {
      body: JSON.stringify({ channel: "C0SIMCHAN1", text: "hi" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("2");
  });

  it("extracts Block Kit actions, handles response_url callbacks, and signs valid webhook requests", async () => {
    const sim = createSlackSimulator();
    await sim.invoke("chat.postMessage", {
      blocks: [
        {
          block_id: "approval_block",
          elements: [
            {
              action_id: "eve_input:req1:button:0",
              text: { text: "Approve", type: "plain_text" },
              type: "button",
              value: "approve",
            },
            {
              action_id: "eve_input:req1:select",
              options: [
                { text: { text: "Option A", type: "plain_text" }, value: "a" },
                { text: { text: "Option B", type: "plain_text" }, value: "b" },
              ],
              type: "static_select",
            },
          ],
          type: "actions",
        },
      ],
      channel: "C0SIMCHAN1",
      text: "Please choose",
      thread_ts: "1798000000.000001",
    });

    const actions = sim.findActions("C0SIMCHAN1", "1798000000.000001");
    expect(actions.map((action) => action.label)).toEqual(["Approve", "Option A", "Option B"]);

    const [approve] = sim.findActions("C0SIMCHAN1", "1798000000.000001", { label: "Approve" });
    expect(approve).toBeDefined();

    const actionReq = sim.actionRequest({
      action: approve!,
      url: "https://agent.example.com/eve/v1/slack",
      userId: "U0SIMUSER1",
    });
    const verifiedActionBody = await verifySlackRequest(actionReq.clone(), {
      signingSecret: sim.signingSecret,
      webhookVerifier: undefined,
    });
    const payload = JSON.parse(new URLSearchParams(verifiedActionBody).get("payload") ?? "{}") as {
      response_url: string;
    };

    const deleteRes = await sim.fetch(payload.response_url, {
      body: JSON.stringify({ delete_original: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(deleteRes.status).toBe(200);
    expect(sim.messages("C0SIMCHAN1", "1798000000.000001")).toEqual([]);

    const mentionReq = sim.messageRequest({
      files: [{ bytes: "hello", mediaType: "text/plain", name: "note.txt" }],
      text: "Check note",
      url: "https://agent.example.com/eve/v1/slack",
    });
    const verifiedMention = await verifySlackRequest(mentionReq.clone(), {
      signingSecret: sim.signingSecret,
      webhookVerifier: undefined,
    });
    expect(JSON.parse(verifiedMention)).toMatchObject({
      event: {
        files: [{ name: "note.txt" }],
        text: `<@${sim.botUserId}> Check note`,
        type: "app_mention",
      },
      type: "event_callback",
    });

    const editReq = sim.messageRequest({
      editedTs: "1798000000.000099",
      previousText: "old",
      text: "new",
      url: "https://agent.example.com/eve/v1/slack",
    });
    expect(
      JSON.parse(
        await verifySlackRequest(editReq, {
          signingSecret: sim.signingSecret,
          webhookVerifier: undefined,
        }),
      ),
    ).toMatchObject({
      event: { message: { text: "new", ts: "1798000000.000099" }, subtype: "message_changed" },
    });

    const slashReq = sim.slashCommandRequest({
      command: "/status",
      text: "prod",
      url: "https://agent.example.com/eve/v1/slack",
    });
    expect(
      await verifySlackRequest(slashReq, {
        signingSecret: sim.signingSecret,
        webhookVerifier: undefined,
      }),
    ).toContain("command=%2Fstatus");

    const stopReq = sim.stopRequest({
      channelId: "C0SIMCHAN1",
      threadTs: "1798000000.000001",
      url: "https://agent.example.com/eve/v1/slack",
    });
    expect(
      JSON.parse(
        await verifySlackRequest(stopReq, {
          signingSecret: sim.signingSecret,
          webhookVerifier: undefined,
        }),
      ),
    ).toMatchObject({
      event: {
        channel: "C0SIMCHAN1",
        thread_ts: "1798000000.000001",
        type: "agent_session_stopped",
      },
    });
  });

  it("computes Slack v0 signatures and guards createLocalSlackChannelOptions to loopback non-production", () => {
    expect(signSlackWebhookBody("secret", 1_700_000_000, '{"ok":true}')).toMatch(
      /^v0=[a-f0-9]{64}$/u,
    );

    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api",
        botToken: "xoxb-sim",
        env: {},
        signingSecret: "sim-secret",
      }),
    ).toEqual({
      api: {
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        fileBaseUrl: "http://127.0.0.1:41234/files/",
      },
      credentials: { botToken: "xoxb-sim", signingSecret: "sim-secret" },
    });

    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "https://evil.example/api/",
        botToken: "xoxb-sim",
        env: {},
        signingSecret: "sim-secret",
      }),
    ).toBeUndefined();

    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        botToken: "xoxb-sim",
        env: { VERCEL: "1" },
        signingSecret: "sim-secret",
      }),
    ).toBeUndefined();

    expect(
      createLocalSlackChannelOptions({
        apiBaseUrl: "http://127.0.0.1:41234/api/",
        botToken: "xoxb-sim",
        env: { VERCEL_ENV: "production" },
        signingSecret: "sim-secret",
      }),
    ).toBeUndefined();
  });
});
