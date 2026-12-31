import { describe, expect, it } from "vitest";

import type { Interaction } from "#channel/interaction-prompts.js";
import {
  HITL_FREEFORM_MODAL_ACTION_ID,
  HITL_FREEFORM_MODAL_BLOCK_ID,
  HITL_FREEFORM_MODAL_CALLBACK_ID,
  renderInteractionBlocks,
} from "#channels/slack/hitl.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH } from "#channels/slack/limits.js";
import { createSlackThreadFacade } from "#channels/slack/thread-facade.js";
import type { SlackFetch } from "#channels/slack/transport.js";

interface RecordedCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

function createFakeSlackFetch(
  overrides?: (
    method: string,
    body: Record<string, unknown>,
  ) => Record<string, unknown> | undefined,
): {
  readonly calls: RecordedCall[];
  readonly fetch: SlackFetch;
  readonly uploadedBytes: Uint8Array[];
} {
  const calls: RecordedCall[] = [];
  const uploadedBytes: Uint8Array[] = [];

  const fetch: SlackFetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith("https://files.slack.test/upload/")) {
      const raw = init?.body;
      if (raw instanceof Uint8Array) {
        uploadedBytes.push(raw);
      } else if (raw instanceof ArrayBuffer) {
        uploadedBytes.push(new Uint8Array(raw));
      } else if (typeof raw === "string") {
        uploadedBytes.push(new TextEncoder().encode(raw));
      } else if (raw instanceof Blob) {
        uploadedBytes.push(new Uint8Array(await raw.arrayBuffer()));
      }
      return new Response("OK", { status: 200 });
    }

    const method = url.replace(/^https:\/\/slack\.com\/api\//u, "");
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        const params = new URLSearchParams(init.body);
        body = Object.fromEntries(params.entries());
      }
    }
    calls.push({ method, body });

    const custom = overrides?.(method, body);
    if (custom !== undefined) {
      return new Response(JSON.stringify(custom), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }

    if (method === "chat.update" && "markdown_text" in body && "text" in body) {
      return new Response(JSON.stringify({ ok: false, error: "markdown_text_conflict" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    if (method === "assistant.threads.setStatus" && !body.thread_ts) {
      return new Response(JSON.stringify({ ok: false, error: "missing_argument" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    if (method === "chat.getPermalink") {
      return new Response(JSON.stringify({ ok: true, permalink: "https://slack.test/p/1" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    if (method === "chat.postMessage") {
      return new Response(
        JSON.stringify({
          ok: true,
          ts: "1700000000.000100",
          message: { ts: "1700000000.000100", thread_ts: body.thread_ts ?? "1700000000.000100" },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (method === "chat.postEphemeral") {
      return new Response(JSON.stringify({ ok: true, message_ts: "1700000000.000200" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    if (method === "files.getUploadURLExternal") {
      return new Response(
        JSON.stringify({
          ok: true,
          file_id: "F_UPLOAD_1",
          upload_url: "https://files.slack.test/upload/F_UPLOAD_1",
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (method === "files.completeUploadExternal") {
      return new Response(
        JSON.stringify({
          ok: true,
          files: [{ id: "F_UPLOAD_1", title: "file" }],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  };

  return { calls, fetch, uploadedBytes };
}

function makeInteraction(overrides?: Partial<Interaction["request"]>): Interaction {
  return {
    interactionId: "req_1",
    turnId: "turn_1",
    stepIndex: 0,
    status: "open",
    request: {
      kind: "question",
      prompt: "Approve deployment?",
      options: [
        { id: "approve", label: "Approve", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
      ...overrides,
    },
  };
}

function makeAttachment(filename = "report.txt") {
  return {
    filename,
    data: new Blob(["summary"], { type: "text/plain" }),
    mimeType: "text/plain",
  };
}

describe("createSlackThreadFacade", () => {
  it("delivers plain markdown via postCompletedSlackReply and returns a message result", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({ text: "Hello **world**" });

    expect(result).toEqual({ kind: "message", ts: "1700000000.000100", fileIds: [] });
    const post = fake.calls.find((call) => call.method === "chat.postMessage");
    expect(post?.body).toMatchObject({
      channel: "C123",
      thread_ts: "1700000000.000001",
      markdown_text: "Hello **world**",
    });
  });

  it("preserves thread_ts when codeChannel is true and threadTs is supplied", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      codeChannel: true,
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({ text: "Reply inside code channel thread" });

    expect(result).toEqual({ kind: "message", ts: "1700000000.000100", fileIds: [] });
    const post = fake.calls.find((call) => call.method === "chat.postMessage");
    expect(post?.body).toMatchObject({
      channel: "C123",
      thread_ts: "1700000000.000001",
      markdown_text: "Reply inside code channel thread",
    });
  });

  it("delivers Block Kit interactions for eve-interaction@1 prompts", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({
      text: "Ready to ship.",
      interactions: [makeInteraction()],
    });

    expect(result).toEqual({ kind: "message", ts: "1700000000.000100", fileIds: [] });
    const post = fake.calls.find((call) => call.method === "chat.postMessage");
    expect(post?.body.channel).toBe("C123");
    const blocks = JSON.parse(String(post?.body.blocks)) as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: "markdown", text: "Ready to ship." });
    expect(JSON.stringify(blocks)).toContain("eve_input:req_1");
  });

  it("surfaces Slack block errors instead of silently stripping interaction controls", async () => {
    const fake = createFakeSlackFetch((method) => {
      if (method === "chat.postMessage") return { ok: false, error: "invalid_blocks" };
      return undefined;
    });
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    await expect(
      facade.deliver({
        text: "Ready to ship.",
        interactions: [makeInteraction()],
      }),
    ).rejects.toThrow("invalid_blocks");

    const posts = fake.calls.filter((call) => call.method === "chat.postMessage");
    expect(posts).toHaveLength(1);
  });

  it("falls back to eve-response.md snippet upload when text exceeds 12k chars and returns a file result", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });
    const longText = "a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH + 50);

    const result = await facade.deliver({ text: longText });

    expect(result).toEqual({ kind: "file", fileIds: ["F_UPLOAD_1"] });
    expect(fake.calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    expect(fake.calls.some((call) => call.method === "files.getUploadURLExternal")).toBe(true);
    expect(fake.calls.some((call) => call.method === "files.completeUploadExternal")).toBe(true);
    const getUrl = fake.calls.find((call) => call.method === "files.getUploadURLExternal");
    expect(getUrl?.body.filename).toBe("eve-response.md");
  });

  it("uploads attachments alongside messages and supports file-only delivery", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const withText = await facade.deliver({
      text: "See attached report.",
      attachments: [makeAttachment()],
    });
    expect(withText).toEqual({
      kind: "message",
      ts: "1700000000.000100",
      fileIds: ["F_UPLOAD_1"],
    });

    const filesOnly = await facade.deliver({
      text: "",
      attachments: [makeAttachment("logs.txt")],
    });
    expect(filesOnly).toEqual({
      kind: "file",
      fileIds: ["F_UPLOAD_1"],
    });

    const freshUploadFake = createFakeSlackFetch();
    const freshUploadFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      threadHasReplies: false,
      teamId: "T123",
      api: { fetch: freshUploadFake.fetch },
    });

    await freshUploadFacade.deliver({
      text: "",
      attachments: [makeAttachment("started-thread.txt")],
    });
    await freshUploadFacade.deliver({
      text: "Follow-up ephemeral inside thread.",
      ephemeralUserId: "U_ALICE",
    });

    const ephemeralAfterUpload = freshUploadFake.calls.find(
      (call) => call.method === "chat.postEphemeral",
    );
    expect(ephemeralAfterUpload?.body).toMatchObject({
      channel: "C123",
      thread_ts: "1700000000.000001",
      user: "U_ALICE",
    });
  });

  it("drops text and skips attachment uploads when the thread root was deleted", async () => {
    const rootGoneOverrides = (method: string) => {
      if (method === "chat.getPermalink") return { ok: false, error: "message_not_found" };
      return undefined;
    };

    const textWithFilesFake = createFakeSlackFetch(rootGoneOverrides);
    const textWithFilesFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: textWithFilesFake.fetch },
    });

    const droppedText = await textWithFilesFacade.deliver({
      text: "Reply with file",
      attachments: [makeAttachment()],
    });
    expect(droppedText).toEqual({ kind: "dropped", fileIds: [] });
    expect(textWithFilesFake.calls.map((call) => call.method)).toEqual(["chat.getPermalink"]);

    const filesOnlyFake = createFakeSlackFetch(rootGoneOverrides);
    const filesOnlyFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: filesOnlyFake.fetch },
    });

    const droppedFiles = await filesOnlyFacade.deliver({
      text: "",
      attachments: [makeAttachment()],
    });
    expect(droppedFiles).toEqual({ kind: "dropped", fileIds: [] });
    expect(filesOnlyFake.calls.map((call) => call.method)).toEqual(["chat.getPermalink"]);

    for (const input of [
      { text: "Code channel threaded reply" },
      { text: "Code channel prompt", interactions: [makeInteraction()] },
      { text: "", attachments: [makeAttachment()] },
    ]) {
      const codeThreadFake = createFakeSlackFetch(rootGoneOverrides);
      const codeThreadFacade = createSlackThreadFacade({
        botToken: "xoxb-test",
        channelId: "C123",
        threadTs: "1700000000.000001",
        codeChannel: true,
        teamId: "T123",
        api: { fetch: codeThreadFake.fetch },
      });

      const dropped = await codeThreadFacade.deliver(input);
      expect(dropped).toEqual({ kind: "dropped", fileIds: [] });
      expect(codeThreadFake.calls.map((call) => call.method)).toEqual(["chat.getPermalink"]);
    }

    const untargetedCodeFake = createFakeSlackFetch(rootGoneOverrides);
    const untargetedCodeFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      codeChannel: true,
      teamId: "T123",
      api: { fetch: untargetedCodeFake.fetch },
    });
    const untargetedResult = await untargetedCodeFacade.deliver({ text: "Channel-wide post" });
    expect(untargetedResult).toEqual({ kind: "message", ts: "1700000000.000100", fileIds: [] });
    expect(untargetedCodeFake.calls.map((call) => call.method)).toEqual(["chat.postMessage"]);
  });

  it("delivers ephemeral messages with distinct result, respects threadHasReplies, and rejects invalid inputs", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({
      text: "Only you can see this.",
      ephemeralUserId: "U_ALICE",
    });

    expect(result).toEqual({
      kind: "ephemeral",
      ephemeralTs: "1700000000.000200",
      fileIds: [],
    });
    const ephemeral = fake.calls.find((call) => call.method === "chat.postEphemeral");
    expect(ephemeral?.body).toMatchObject({
      channel: "C123",
      thread_ts: "1700000000.000001",
      user: "U_ALICE",
      markdown_text: "Only you can see this.",
    });

    const freshRootFake = createFakeSlackFetch();
    const freshRootFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      threadHasReplies: false,
      teamId: "T123",
      api: { fetch: freshRootFake.fetch },
    });

    const freshEphemeralResult = await freshRootFacade.deliver({
      text: "Fresh root ephemeral.",
      ephemeralUserId: "U_ALICE",
      interactions: [makeInteraction()],
    });
    expect(freshEphemeralResult).toEqual({
      kind: "ephemeral",
      ephemeralTs: "1700000000.000200",
      fileIds: [],
    });
    const freshEphemeral = freshRootFake.calls.find((call) => call.method === "chat.postEphemeral");
    expect(freshEphemeral?.body.thread_ts).toBeUndefined();
    const freshActionId = /"action_id":"(eve_input:[^"]+)"/u.exec(
      String(freshEphemeral?.body.blocks),
    )?.[1];
    expect(freshActionId).toBeDefined();

    const freshParsed = freshRootFacade.parseAction({
      type: "block_actions",
      team: { id: "T123" },
      channel: { id: "C123" },
      user: { id: "U_ALICE", username: "alice" },
      container: {
        type: "message",
        message_ts: "1700000000.000200",
        channel_id: "C123",
        is_ephemeral: true,
      },
      actions: [{ action_id: freshActionId, type: "button", value: "approve" }],
    });
    expect(freshParsed?.kind).toBe("answer");
    if (freshParsed?.kind !== "answer") throw new Error("expected answer");
    expect(freshParsed.answer.response).toEqual({
      interactionId: "req_1",
      optionId: "approve",
    });
    expect(freshParsed.answer.route).toEqual({
      channelId: "C123",
      threadTs: "1700000000.000001",
    });
    expect(freshParsed.messageTs).toBe("1700000000.000200");
    expect(freshParsed.auth?.attributes).toMatchObject({
      channel_id: "C123",
      thread_ts: "1700000000.000001",
      user_id: "U_ALICE",
    });

    const threadedEphemeralParsed = facade.parseAction({
      type: "block_actions",
      team: { id: "T123" },
      user: { id: "U_ALICE", username: "alice" },
      container: {
        type: "message",
        message_ts: "1700000000.000250",
        channel_id: "C123",
        thread_ts: "1700000000.000001",
        is_ephemeral: true,
      },
      actions: [{ action_id: "eve_input:req_1:button:0", type: "button", value: "approve" }],
    });
    expect(threadedEphemeralParsed?.kind).toBe("answer");
    if (threadedEphemeralParsed?.kind !== "answer") throw new Error("expected answer");
    expect(threadedEphemeralParsed.channelId).toBe("C123");
    expect(threadedEphemeralParsed.threadTs).toBe("1700000000.000001");
    expect(threadedEphemeralParsed.messageTs).toBe("1700000000.000250");

    const invalidFake = createFakeSlackFetch();
    const invalidFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: invalidFake.fetch },
    });

    await expect(
      invalidFacade.deliver({
        text: "Cannot attach",
        ephemeralUserId: "U_ALICE",
        attachments: [makeAttachment()],
      }),
    ).rejects.toThrow(/ephemeral/i);

    await expect(
      invalidFacade.deliver({
        text: "a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH + 1),
        ephemeralUserId: "U_ALICE",
      }),
    ).rejects.toThrow(/12000/);

    await expect(
      invalidFacade.deliver({
        text: "a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH + 1),
        ephemeralUserId: "U_ALICE",
        interactions: [makeInteraction()],
      }),
    ).rejects.toThrow(/12000/);

    expect(invalidFake.calls).toEqual([]);
  });

  it("updates with exact Slack chat.update body, enforces linked length limit, and deletes messages", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    await facade.update("1700000000.000100", { text: "Updated copy" });
    await facade.update("1700000000.000100", {
      text: "Choose one",
      interactions: [makeInteraction()],
    });
    await facade.delete("1700000000.000100");

    const updates = fake.calls.filter((call) => call.method === "chat.update");
    expect(updates).toHaveLength(2);
    expect(updates[0]?.body).toEqual({
      channel: "C123",
      ts: "1700000000.000100",
      markdown_text: "Updated copy",
    });
    expect(Array.isArray(JSON.parse(String(updates[1]?.body.blocks)))).toBe(true);
    expect(updates[1]?.body.markdown_text).toBeUndefined();

    const deletes = fake.calls.filter((call) => call.method === "chat.delete");
    expect(deletes).toEqual([
      {
        method: "chat.delete",
        body: { channel: "C123", ts: "1700000000.000100" },
      },
    ]);

    const overLimitFake = createFakeSlackFetch();
    const overLimitFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: overLimitFake.fetch },
    });

    await expect(
      overLimitFacade.update("1700000000.000100", {
        text: "a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH + 1),
      }),
    ).rejects.toThrow(/12000/);

    const expandedText = `${"a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH - 11)} @U12345678`;
    expect(expandedText.length).toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_MAX_LENGTH);
    await expect(
      overLimitFacade.update("1700000000.000100", { text: expandedText }),
    ).rejects.toThrow(/12000/);

    expect(overLimitFake.calls).toEqual([]);
  });

  it("adds and removes reactions and ignores idempotent reaction errors", async () => {
    const fake = createFakeSlackFetch((method) => {
      if (method === "reactions.add") return { ok: false, error: "already_reacted" };
      if (method === "reactions.remove") return { ok: false, error: "no_reaction" };
      return undefined;
    });
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    await facade.react("1700000000.000100", ":eyes:");
    await facade.react("1700000000.000100", "eyes", { remove: true });

    expect(fake.calls).toEqual([
      {
        method: "reactions.add",
        body: { channel: "C123", name: "eyes", timestamp: "1700000000.000100" },
      },
      {
        method: "reactions.remove",
        body: { channel: "C123", name: "eyes", timestamp: "1700000000.000100" },
      },
    ]);
  });

  it("sets and clears status for threaded conversations and skips assistant status without a thread", async () => {
    const threadedFake = createFakeSlackFetch();
    const threaded = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: threadedFake.fetch },
    });

    await threaded.setStatus("Working...");
    await threaded.setStatus(null);

    expect(threadedFake.calls).toEqual([
      {
        method: "assistant.threads.setStatus",
        body: {
          channel_id: "C123",
          thread_ts: "1700000000.000001",
          status: "Working...",
          loading_messages: JSON.stringify(["Working..."]),
        },
      },
      {
        method: "assistant.threads.setStatus",
        body: {
          channel_id: "C123",
          thread_ts: "1700000000.000001",
          status: "",
        },
      },
    ]);

    const dmFake = createFakeSlackFetch();
    const dm = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "D999",
      threadTs: "",
      teamId: "T123",
      api: { fetch: dmFake.fetch },
    });

    await dm.setStatus("Thinking...");
    await dm.setStatus(null);

    expect(dmFake.calls).toEqual([]);
  });

  it("validates payload shape, matches bound target or explicit route, and derives auth via buildSlackAuthContext", () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const parsed = facade.parseAction({
      type: "block_actions",
      team: { id: "T123" },
      channel: { id: "C123" },
      user: { id: "U_ALICE", username: "alice", name: "Alice" },
      message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
      actions: [
        {
          action_id: "eve_input:req_1:button:0",
          block_id: "b1",
          type: "button",
          value: "approve",
          text: { type: "plain_text", text: "Approve" },
        },
      ],
    });

    expect(parsed?.kind).toBe("answer");
    if (parsed?.kind !== "answer") throw new Error("expected answer");
    expect(parsed.answer.response).toEqual({
      interactionId: "req_1",
      optionId: "approve",
    });
    expect(parsed.auth?.principalId).toBe("slack:T123:U_ALICE");
    expect(parsed.auth?.attributes).toMatchObject({
      channel_id: "C123",
      thread_ts: "1700000000.000001",
      user_id: "U_ALICE",
    });
    expect(parsed.channelId).toBe("C123");
    expect(parsed.threadTs).toBe("1700000000.000001");
    expect(parsed.messageTs).toBe("1700000000.000100");

    expect(
      facade.parseAction({
        type: "block_actions",
        team: { id: "T123" },
        channel: { id: "C999" },
        user: { id: "U_ALICE" },
        message: { ts: "1700000000.000200", thread_ts: "1700000000.000002" },
        actions: [{ action_id: "eve_input:req_1:button:0", type: "button", value: "approve" }],
      }),
    ).toBeNull();

    const routedBlocks = renderInteractionBlocks(makeInteraction(), {
      channelId: "C123",
      threadTs: "1700000000.000001",
    });
    const routedActionId = /"action_id":"(eve_input:[^"]+)"/u.exec(
      JSON.stringify(routedBlocks),
    )?.[1];
    expect(routedActionId).toBeDefined();

    const routed = facade.parseAction({
      type: "block_actions",
      team: { id: "T123" },
      channel: { id: "D999" },
      user: { id: "U_ALICE", username: "alice" },
      message: { ts: "1700000000.000900", thread_ts: "1700000000.000800" },
      actions: [{ action_id: routedActionId, type: "button", value: "approve" }],
    });
    expect(routed?.kind).toBe("answer");
    if (routed?.kind !== "answer") throw new Error("expected answer");
    expect(routed.answer.route).toEqual({
      channelId: "C123",
      threadTs: "1700000000.000001",
    });
    expect(routed.auth?.attributes).toMatchObject({
      channel_id: "C123",
      thread_ts: "1700000000.000001",
      user_id: "U_ALICE",
    });

    expect(
      facade.parseAction({
        type: "block_actions",
        team: { id: "T123" },
        channel: { id: "C123" },
        message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
        actions: [{ action_id: "eve_input:req_1:button:0", type: "button", value: "approve" }],
      }),
    ).toBeNull();

    expect(
      facade.parseAction({
        type: "block_actions",
        team: { id: "T123" },
        channel: { id: "C123" },
        user: {},
        message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
        actions: [{ action_id: "eve_input:req_1:button:0", type: "button", value: "approve" }],
      }),
    ).toBeNull();

    expect(
      facade.parseAction({
        type: "view_submission",
        team: { id: "T123" },
        channel: { id: "C123" },
        user: { id: "U_ALICE" },
        message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
        actions: [{ action_id: "eve_input:req_1:button:0", type: "button", value: "approve" }],
      }),
    ).toBeNull();

    expect(
      facade.parseAction({
        type: "block_actions",
        team: { id: "T123" },
        channel: { id: "C123" },
        user: { id: "U_ALICE" },
        message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
        actions: [null],
      }),
    ).toBeNull();

    expect(
      facade.parseAction({
        type: "block_actions",
        team: { id: "T123" },
        channel: { id: "C123" },
        user: { id: "U_ALICE" },
        message: { ts: "1700000000.000100", thread_ts: "1700000000.000001" },
        actions: [{ action_id: "other_app:btn", type: "button", value: "x" }],
      }),
    ).toBeNull();
  });

  it("handles freeform question button clicks via openModal and decodes modal view_submission", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      threadHasReplies: false,
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const freeformQuestion = makeInteraction({
      prompt: "What release version should we tag?",
      options: undefined,
    });

    await facade.deliver({
      text: "Need a version number.",
      ephemeralUserId: "U_ALICE",
      interactions: [freeformQuestion],
    });

    const ephemeralCall = fake.calls.find((call) => call.method === "chat.postEphemeral");
    const blocks = JSON.parse(String(ephemeralCall?.body.blocks)) as Array<Record<string, unknown>>;
    const freeformActionId = /"action_id":"(eve_input_freeform:[^"]+)"/u.exec(
      JSON.stringify(blocks),
    )?.[1];
    expect(freeformActionId).toBeDefined();

    const clicked = facade.parseAction({
      type: "block_actions",
      trigger_id: "trig_123",
      team: { id: "T123" },
      user: { id: "U_ALICE", username: "alice" },
      container: {
        type: "message",
        message_ts: "1700000000.000200",
        channel_id: "C123",
        is_ephemeral: true,
      },
      response_url: "https://hooks.slack.com/actions/T123/1/abc",
      actions: [{ action_id: freeformActionId, type: "button", value: "req_1" }],
    });
    expect(clicked?.kind).toBe("freeform");
    if (clicked?.kind !== "freeform") throw new Error("expected freeform");
    expect(clicked.interactionId).toBe("req_1");
    expect(clicked.triggerId).toBe("trig_123");
    expect(clicked.route).toEqual({ channelId: "C123", threadTs: "1700000000.000001" });
    expect(clicked.view.callback_id).toBe(HITL_FREEFORM_MODAL_CALLBACK_ID);

    await clicked.openModal();

    const openCall = fake.calls.find((call) => call.method === "views.open");
    expect(openCall?.body.trigger_id).toBe("trig_123");
    const openedView = JSON.parse(String(openCall?.body.view)) as Record<string, unknown>;
    expect(openedView.callback_id).toBe(HITL_FREEFORM_MODAL_CALLBACK_ID);

    const submitted = facade.parseAction({
      type: "view_submission",
      team: { id: "T123" },
      user: { id: "U_ALICE", username: "alice", team_id: "T123" },
      view: {
        callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
        private_metadata: openedView.private_metadata,
        state: {
          values: {
            [HITL_FREEFORM_MODAL_BLOCK_ID]: {
              [HITL_FREEFORM_MODAL_ACTION_ID]: {
                type: "plain_text_input",
                value: "v2.4.0",
              },
            },
          },
        },
      },
    });
    expect(submitted?.kind).toBe("answer");
    if (submitted?.kind !== "answer") throw new Error("expected answer");
    expect(submitted.answer.response).toEqual({
      interactionId: "req_1",
      text: "v2.4.0",
    });
    expect(submitted.answer.route).toEqual({
      channelId: "C123",
      threadTs: "1700000000.000001",
    });
    expect(submitted.messageTs).toBe("1700000000.000200");
    expect(submitted.auth?.attributes).toMatchObject({
      channel_id: "C123",
      thread_ts: "1700000000.000001",
      user_id: "U_ALICE",
    });

    const otherThreadFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.999999",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });
    expect(
      otherThreadFacade.parseAction({
        type: "view_submission",
        team: { id: "T123" },
        user: { id: "U_ALICE", username: "alice" },
        view: {
          callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
          private_metadata: openedView.private_metadata,
          state: {
            values: {
              [HITL_FREEFORM_MODAL_BLOCK_ID]: {
                [HITL_FREEFORM_MODAL_ACTION_ID]: { value: "v2.4.0" },
              },
            },
          },
        },
      }),
    ).toBeNull();
  });

  it("preserves custom continuationToken and accepts threadless custom routes on freeform submissions", async () => {
    const customRoute = {
      channelId: "C123",
      threadTs: "1700000000.000001",
      continuationToken: "C123:1700000000.000001:speaker:U999",
    };
    const threadedFake = createFakeSlackFetch();
    const threadedFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: threadedFake.fetch },
    });

    const freeformQuestion = makeInteraction({
      prompt: "Provide speaker note",
      options: undefined,
    });
    await threadedFacade.deliver({
      text: "Answer privately.",
      ephemeralUserId: "U999",
      interactions: [freeformQuestion],
      route: customRoute,
    });

    const threadedPost = threadedFake.calls.find((call) => call.method === "chat.postEphemeral");
    const customActionId = /"action_id":"(eve_input_freeform:[^"]+)"/u.exec(
      String(threadedPost?.body.blocks),
    )?.[1];
    expect(customActionId).toBeDefined();

    const threadedClick = threadedFacade.parseAction({
      type: "block_actions",
      trigger_id: "trig_custom",
      team: { id: "T123" },
      user: { id: "U999", username: "bob" },
      container: {
        type: "message",
        message_ts: "1700000000.000300",
        channel_id: "C123",
        thread_ts: "1700000000.000001",
        is_ephemeral: true,
      },
      actions: [{ action_id: customActionId, type: "button", value: "req_1" }],
    });
    expect(threadedClick?.kind).toBe("freeform");
    if (threadedClick?.kind !== "freeform") throw new Error("expected freeform");
    expect(threadedClick.route).toEqual(customRoute);

    const threadedSubmit = threadedFacade.parseAction({
      type: "view_submission",
      team: { id: "T123" },
      user: { id: "U999", username: "bob" },
      view: {
        callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
        private_metadata: threadedClick.view.private_metadata,
        state: {
          values: {
            [HITL_FREEFORM_MODAL_BLOCK_ID]: {
              [HITL_FREEFORM_MODAL_ACTION_ID]: { value: "custom token answer" },
            },
          },
        },
      },
    });
    expect(threadedSubmit?.kind).toBe("answer");
    if (threadedSubmit?.kind !== "answer") throw new Error("expected answer");
    expect(threadedSubmit.answer.response).toEqual({
      interactionId: "req_1",
      text: "custom token answer",
    });
    expect(threadedSubmit.answer.route).toEqual(customRoute);

    const threadlessRoute = {
      channelId: "D123",
      threadTs: "",
      continuationToken: "custom:threadless",
    };
    const dmFake = createFakeSlackFetch();
    const dmFacade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "D123",
      threadTs: "",
      teamId: "T123",
      api: { fetch: dmFake.fetch },
    });

    await dmFacade.deliver({
      text: "DM prompt",
      ephemeralUserId: "U_ALICE",
      interactions: [freeformQuestion],
      route: threadlessRoute,
    });

    const dmPost = dmFake.calls.find((call) => call.method === "chat.postEphemeral");
    const dmActionId = /"action_id":"(eve_input_freeform:[^"]+)"/u.exec(
      String(dmPost?.body.blocks),
    )?.[1];
    expect(dmActionId).toBeDefined();

    const dmClick = dmFacade.parseAction({
      type: "block_actions",
      trigger_id: "trig_dm",
      team: { id: "T123" },
      user: { id: "U_ALICE", username: "alice" },
      container: {
        type: "message",
        message_ts: "1700000000.000400",
        channel_id: "D123",
        is_ephemeral: true,
      },
      actions: [{ action_id: dmActionId, type: "button", value: "req_1" }],
    });
    expect(dmClick?.kind).toBe("freeform");
    if (dmClick?.kind !== "freeform") throw new Error("expected freeform");
    expect(dmClick.route).toEqual(threadlessRoute);

    const dmSubmit = dmFacade.parseAction({
      type: "view_submission",
      team: { id: "T123" },
      user: { id: "U_ALICE", username: "alice" },
      view: {
        callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
        private_metadata: dmClick.view.private_metadata,
        state: {
          values: {
            [HITL_FREEFORM_MODAL_BLOCK_ID]: {
              [HITL_FREEFORM_MODAL_ACTION_ID]: { value: "threadless answer" },
            },
          },
        },
      },
    });
    expect(dmSubmit?.kind).toBe("answer");
    if (dmSubmit?.kind !== "answer") throw new Error("expected answer");
    expect(dmSubmit.answer.response).toEqual({
      interactionId: "req_1",
      text: "threadless answer",
    });
    expect(dmSubmit.answer.route).toEqual(threadlessRoute);
    expect(dmSubmit.auth?.attributes).toMatchObject({
      channel_id: "D123",
      user_id: "U_ALICE",
    });
  });
});
