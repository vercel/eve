import { describe, expect, it } from "vitest";

import type { Interaction } from "#channel/interaction-prompts.js";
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

describe("createSlackThreadFacade", () => {
  it("delivers plain markdown via postCompletedSlackReply and returns ts", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({ text: "Hello **world**" });

    expect(result).toEqual({ ts: "1700000000.000100" });
    const post = fake.calls.find((call) => call.method === "chat.postMessage");
    expect(post?.body).toMatchObject({
      channel: "C123",
      thread_ts: "1700000000.000001",
      markdown_text: "Hello **world**",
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

    expect(result).toEqual({ ts: "1700000000.000100" });
    const post = fake.calls.find((call) => call.method === "chat.postMessage");
    expect(post?.body.channel).toBe("C123");
    const blocks = JSON.parse(String(post?.body.blocks)) as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: "markdown", text: "Ready to ship." });
    expect(JSON.stringify(blocks)).toContain("eve_input:req_1");
  });

  it("falls back to eve-response.md snippet upload when text exceeds 12k chars", async () => {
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

    expect(result.ts).toBe("F_UPLOAD_1");
    expect(fake.calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    expect(fake.calls.some((call) => call.method === "files.getUploadURLExternal")).toBe(true);
    expect(fake.calls.some((call) => call.method === "files.completeUploadExternal")).toBe(true);
    const getUrl = fake.calls.find((call) => call.method === "files.getUploadURLExternal");
    expect(getUrl?.body.filename).toBe("eve-response.md");
  });

  it("uploads attachments via Slack external upload flow", async () => {
    const fake = createFakeSlackFetch();
    const facade = createSlackThreadFacade({
      botToken: "xoxb-test",
      channelId: "C123",
      threadTs: "1700000000.000001",
      teamId: "T123",
      api: { fetch: fake.fetch },
    });

    const result = await facade.deliver({
      text: "See attached report.",
      attachments: [
        {
          filename: "report.txt",
          data: new Blob(["summary"], { type: "text/plain" }),
          mimeType: "text/plain",
        },
      ],
    });

    expect(result).toEqual({ ts: "1700000000.000100" });
    expect(fake.calls.some((call) => call.method === "chat.postMessage")).toBe(true);
    expect(fake.calls.some((call) => call.method === "files.getUploadURLExternal")).toBe(true);
    expect(fake.calls.some((call) => call.method === "files.completeUploadExternal")).toBe(true);
  });

  it("delivers ephemeral messages when ephemeralUserId is provided", async () => {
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

    expect(result).toEqual({ ts: "1700000000.000200" });
    const ephemeral = fake.calls.find((call) => call.method === "chat.postEphemeral");
    expect(ephemeral?.body).toMatchObject({
      channel: "C123",
      user: "U_ALICE",
      markdown_text: "Only you can see this.",
    });
  });

  it("updates and deletes messages via chat.update and chat.delete", async () => {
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
    expect(updates[0]?.body).toMatchObject({
      channel: "C123",
      ts: "1700000000.000100",
      markdown_text: "Updated copy",
    });
    expect(Array.isArray(JSON.parse(String(updates[1]?.body.blocks)))).toBe(true);

    const deletes = fake.calls.filter((call) => call.method === "chat.delete");
    expect(deletes).toEqual([
      {
        method: "chat.delete",
        body: { channel: "C123", ts: "1700000000.000100" },
      },
    ]);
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

  it("sets and clears status for both threaded conversations and top-level DMs without threadTs", async () => {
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

    expect(dmFake.calls).toEqual([
      {
        method: "assistant.threads.setStatus",
        body: {
          channel_id: "D999",
          status: "Thinking...",
          loading_messages: JSON.stringify(["Thinking..."]),
        },
      },
      {
        method: "assistant.threads.setStatus",
        body: {
          channel_id: "D999",
          status: "",
        },
      },
    ]);
  });

  it("parses inbound block_actions payloads via answerFromSlackAction and defaultSlackAuth", () => {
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

    expect(parsed).not.toBeNull();
    expect(parsed?.answer.response).toEqual({
      interactionId: "req_1",
      optionId: "approve",
    });
    expect(parsed?.auth?.principalId).toBe("slack:T123:U_ALICE");
    expect(parsed?.channelId).toBe("C123");
    expect(parsed?.threadTs).toBe("1700000000.000001");
    expect(parsed?.messageTs).toBe("1700000000.000100");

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
});
