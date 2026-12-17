import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Card, CardText } from "#channels/slack/cards.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import {
  buildSlackBinding,
  createSlackThreadCache,
  fetchSlackFileInfo,
  fetchSlackThreadWindow,
  callSlackApi,
  resolveSlackBotToken,
  type SlackBotTokenContext,
} from "#channels/slack/api.js";
import { resolveSlackTransportOptions } from "#channels/slack/transport.js";
import { captureLogRecords } from "#testing/log-records.js";

interface FetchCall {
  url: string;
  body: unknown;
  contentType: string | null;
}

function buildFetchMock(
  threadMessages: readonly Record<string, unknown>[] = [
    {
      text: "Hello from user",
      ts: "1700000000.123456",
      thread_ts: "1700000000.000001",
      user: "U01",
      files: [
        {
          id: "F1",
          name: "report.csv",
          mimetype: "text/csv",
          url_private: "https://files.slack.com/a/b/report.csv",
          size: 128,
        },
      ],
    },
    {
      text: "Hello from bot",
      ts: "1700000001.000000",
      thread_ts: "1700000000.000001",
      bot_id: "B01",
    },
  ],
): { fetch: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
    const parsedBody = decodeSlackApiBody(init?.body, contentType);
    calls.push({ url, body: parsedBody, contentType });

    if (url === "https://slack.com/api/files.getUploadURLExternal") {
      return new Response(
        JSON.stringify({
          ok: true,
          upload_url: "https://files.slack.com/upload/abc",
          file_id: `F${calls.length}`,
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://files.slack.com/upload/")) {
      return new Response("OK", { status: 200 });
    }
    if (url === "https://slack.com/api/files.completeUploadExternal") {
      return new Response(
        JSON.stringify({
          ok: true,
          files: [{ id: "F1", title: "report.csv" }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://slack.com/api/conversations.replies") {
      return new Response(
        JSON.stringify({
          ok: true,
          messages: threadMessages,
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://slack.com/api/conversations.open") {
      return new Response(JSON.stringify({ ok: true, channel: { id: "D777" } }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true, ts: "1700000001.000001" }), {
      headers: { "content-type": "application/json" },
    });
  });

  return { fetch, calls };
}

describe("callSlackApi encoding", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends every Slack API call as application/x-www-form-urlencoded", async () => {
    for (const operation of [
      "conversations.replies",
      "conversations.history",
      "chat.postMessage",
      "chat.postEphemeral",
      "files.getUploadURLExternal",
      "files.completeUploadExternal",
      "assistant.threads.setStatus",
    ]) {
      await callSlackApi({
        botToken: "xoxb-test",
        operation,
        body: { channel: "C01", ts: "1700000000.000001" },
      });
    }

    expect(mock.calls.length).toBeGreaterThanOrEqual(7);
    for (const call of mock.calls) {
      expect(call.contentType).toBe("application/x-www-form-urlencoded");
    }
  });
});

describe("SlackHandle.uploadFiles", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs the 3-step Slack upload flow per file", async () => {
    const { slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: "T01",
    });

    const bytes = new TextEncoder().encode("hello,world\n1,2\n").buffer as ArrayBuffer;

    const result = await slack.uploadFiles(
      [{ data: bytes, filename: "report.csv", mimeType: "text/csv" }],
      { initialComment: "*Report*" },
    );

    expect(result.fileIds).toEqual(["F1"]);

    const urls = mock.calls.map((c) => c.url);
    expect(urls).toEqual([
      "https://slack.com/api/files.getUploadURLExternal",
      "https://files.slack.com/upload/abc",
      "https://slack.com/api/files.completeUploadExternal",
    ]);

    const getUrlBody = mock.calls[0]!.body as { filename: string; length: string };
    expect(getUrlBody.filename).toBe("report.csv");
    expect(getUrlBody.length).toBe(String(bytes.byteLength));

    expect(mock.calls[1]!.contentType).toBe("application/octet-stream");

    const completeBody = mock.calls[2]!.body as {
      channel_id: string;
      thread_ts: string;
      initial_comment: string;
      files: { id: string; title: string }[];
    };
    expect(completeBody.channel_id).toBe("C01");
    expect(completeBody.thread_ts).toBe("1.0");
    expect(completeBody.initial_comment).toBe("*Report*");
    expect(completeBody.files).toEqual([{ id: "F1", title: "report.csv" }]);
  });

  it("returns an empty result for zero files", async () => {
    const { slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const result = await slack.uploadFiles([]);
    expect(result.fileIds).toEqual([]);
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it("accepts options.channelId and options.threadTs overrides", async () => {
    const { slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await slack.uploadFiles([{ data: Buffer.from([1, 2, 3]), filename: "x.bin" }], {
      channelId: "CXYZ",
      threadTs: "9.9",
    });

    const completeBody = mock.calls.at(-1)!.body as {
      channel_id: string;
      thread_ts: string;
    };
    expect(completeBody.channel_id).toBe("CXYZ");
    expect(completeBody.thread_ts).toBe("9.9");
  });

  it("propagates errors from files.getUploadURLExternal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const { slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await expect(
      slack.uploadFiles([{ data: Buffer.from([1]), filename: "x.bin" }]),
    ).rejects.toThrow("rate_limited");
  });
});

describe("SlackThread.post with files", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("{ markdown, files } posts markdown before uploading files", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const posted = await thread.post({
      markdown: [
        "**Report attached**",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        "| Net | +488 |",
      ].join("\n"),
      files: [{ data: Buffer.from([1, 2]), filename: "report.csv", mimeType: "text/csv" }],
    });

    expect(posted.id).toBe("1700000001.000001");

    const post = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage");
    expect(post).toBeDefined();
    expect((post!.body as { markdown_text: string; thread_ts: string }).markdown_text).toContain(
      "| Metric | Value |",
    );
    expect((post!.body as { markdown_text: string; thread_ts: string }).thread_ts).toBe("1.0");

    const complete = mock.calls.find(
      (c) => c.url === "https://slack.com/api/files.completeUploadExternal",
    )!;
    expect((complete.body as { initial_comment?: string }).initial_comment).toBeUndefined();
    expect((complete.body as { channel_id: string; thread_ts: string }).channel_id).toBe("C01");
    expect((complete.body as { channel_id: string; thread_ts: string }).thread_ts).toBe("1.0");
  });

  it("{ text, files } keeps a single Slack upload comment", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.post({
      text: "*Report attached*",
      files: [{ data: Buffer.from([1, 2]), filename: "report.csv", mimeType: "text/csv" }],
    });

    const post = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage");
    expect(post).toBeUndefined();

    const complete = mock.calls.find(
      (c) => c.url === "https://slack.com/api/files.completeUploadExternal",
    )!;
    expect((complete.body as { initial_comment: string }).initial_comment).toBe(
      "*Report attached*",
    );
  });

  it("{ card, files } posts the card via chat.postMessage and uploads files separately", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.post({
      card: Card({ children: [CardText("Here's the data:")] }),
      files: [{ data: Buffer.from([1]), filename: "report.csv", mimeType: "text/csv" }],
    });

    const post = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage");
    expect(post).toBeDefined();
    expect((post!.body as { blocks: unknown[] }).blocks).toBeDefined();

    const complete = mock.calls.find(
      (c) => c.url === "https://slack.com/api/files.completeUploadExternal",
    );
    expect(complete).toBeDefined();
    expect((complete!.body as { initial_comment?: string }).initial_comment).toBeUndefined();
    expect((complete!.body as { channel_id: string; thread_ts: string }).channel_id).toBe("C01");
    expect((complete!.body as { channel_id: string; thread_ts: string }).thread_ts).toBe("1.0");
  });
});

describe("Slack outbound text", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves literal at-prefixed tokens in markdown and text posts", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });
    const mention = thread.mentionUser("U012ABC456");

    expect(mention).toBe("<@U012ABC456>");
    await thread.post({ markdown: `bump @scope/package and ping ${mention}` });
    await thread.post({ text: "email @support or ping <@U012ABC456>" });

    const posts = mock.calls.filter(
      (call) => call.url === "https://slack.com/api/chat.postMessage",
    );
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({
      markdown_text: "bump @scope/package and ping <@U012ABC456>",
    });
    expect(posts[1]!.body).toMatchObject({
      text: "email @support or ping <@U012ABC456>",
    });
  });

  it("preserves literal at-prefixed tokens in file upload comments", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.post({
      text: "report for @scope/package and <@U012ABC456>",
      files: [{ data: Buffer.from([1]), filename: "report.csv", mimeType: "text/csv" }],
    });

    const complete = mock.calls.find(
      (call) => call.url === "https://slack.com/api/files.completeUploadExternal",
    );
    expect(complete?.body).toMatchObject({
      initial_comment: "report for @scope/package and <@U012ABC456>",
    });
  });
});

describe("fetchSlackThreadWindow", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pages to the trigger and keeps the last messages before it", async () => {
    const pages = [
      {
        messages: [
          { text: "a", ts: "1.0" },
          { text: "b", ts: "2.0" },
        ],
        next_cursor: "page2",
      },
      {
        messages: [
          { text: "c", ts: "3.0" },
          { text: "d", ts: "4.0" },
        ],
        next_cursor: "",
      },
    ];
    const bodies: (Record<string, unknown> | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        bodies.push(decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>);
        const page = pages[bodies.length - 1]!;
        return Response.json({
          ok: true,
          messages: page.messages,
          response_metadata: { next_cursor: page.next_cursor },
        });
      }),
    );
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const window = await fetchSlackThreadWindow(thread, "4.0", 3);

    expect(window?.map((message) => message.ts)).toEqual(["2.0", "3.0", "4.0"]);
    expect(bodies[0]).toMatchObject({ inclusive: "true", latest: "4.0", ts: "1.0" });
    expect(bodies[1]).toMatchObject({ cursor: "page2" });
    expect(thread.recentMessages).toEqual([]);
  });
});

describe("fetchSlackFileInfo", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fills a file stub through files.info", async () => {
    const calls: { body: Record<string, unknown> | undefined; url: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        calls.push({
          body: decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>,
          url: String(url),
        });
        return Response.json({
          file: { id: "F123ABC456", url_private: "https://files.slack.com/a/b/shot.png" },
          ok: true,
        });
      }),
    );
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const file = await fetchSlackFileInfo(thread, "F123ABC456");

    expect(file).toMatchObject({
      id: "F123ABC456",
      url_private: "https://files.slack.com/a/b/shot.png",
    });
    expect(calls[0]).toEqual({
      body: { file: "F123ABC456" },
      url: "https://slack.com/api/files.info",
    });
  });

  it("throws when Slack does not return the file", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "file_not_found", ok: false })),
    );
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await expect(fetchSlackFileInfo(thread, "F123ABC456")).rejects.toThrow("file_not_found");
  });
});

describe("SlackThread.refresh", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hydrates recent messages with the eve-owned Slack thread shape", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1700000000.000001",
      teamId: undefined,
    });

    await thread.refresh();

    const repliesCall = mock.calls.find(
      (call) => call.url === "https://slack.com/api/conversations.replies",
    );
    expect(repliesCall?.contentType).toBe("application/x-www-form-urlencoded");

    expect(thread.recentMessages).toHaveLength(2);
    expect(thread.recentMessages[0]).toMatchObject({
      text: "Hello from user",
      markdown: "Hello from user",
      user: "U01",
      botId: undefined,
      ts: "1700000000.123456",
      threadTs: "1700000000.000001",
      isMe: false,
      raw: { files: [{ id: "F1" }] },
    });
    expect(thread.recentMessages[1]).toMatchObject({
      text: "Hello from bot",
      botId: "B01",
      ts: "1700000001.000000",
      threadTs: "1700000000.000001",
      isMe: false,
    });

    const firstMessage = thread.recentMessages[0]!;
    expect("id" in firstMessage).toBe(false);
    expect("attachments" in firstMessage).toBe(false);
    expect("author" in firstMessage).toBe(false);
    expect("metadata" in firstMessage).toBe(false);
  });

  it("extracts Block Kit and legacy attachment content for text-less replies", async () => {
    vi.unstubAllGlobals();
    mock = buildFetchMock([
      {
        text: "",
        ts: "1700000000.123456",
        thread_ts: "1700000000.000001",
        bot_id: "B01",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "*Alert:* Service latency is high" } },
          { type: "section", fields: [{ type: "mrkdwn", text: "Region: us-east-1" }] },
        ],
        attachments: [{ title: "Runbook", text: "Restart the pods." }],
      },
    ]);
    vi.stubGlobal("fetch", mock.fetch);

    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1700000000.000001",
      teamId: undefined,
    });

    await thread.refresh();

    const message = thread.recentMessages[0]!;
    expect(message.markdown).toContain("Service latency is high");
    expect(message.markdown).toContain("Region: us-east-1");
    expect(message.markdown).toContain("Runbook");
    expect(message.markdown).toContain("Restart the pods.");
  });

  it("survives rich_text links whose URLs contain Slack control characters", async () => {
    vi.unstubAllGlobals();
    mock = buildFetchMock([
      {
        text: "plain reply",
        ts: "1700000000.123456",
        thread_ts: "1700000000.000001",
        user: "U01",
      },
      {
        text: "",
        ts: "1700000000.123457",
        thread_ts: "1700000000.000001",
        bot_id: "B01",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "link", url: "https://example.com/?q=a|b", text: "incident link" },
                ],
              },
            ],
          },
        ],
      },
    ]);
    vi.stubGlobal("fetch", mock.fetch);

    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1700000000.000001",
      teamId: undefined,
    });

    await thread.refresh();

    expect(thread.recentMessages).toHaveLength(2);
    expect(thread.recentMessages[0]?.markdown).toBe("plain reply");
    expect(thread.recentMessages[1]?.markdown).toContain("incident link");
    expect(thread.recentMessages[1]?.markdown).toContain("https://example.com/?q=a|b");
  });

  it("shares one conversations.replies request across overlapping refreshes", async () => {
    let resolveReplies!: (response: Response) => void;
    const replies = new Promise<Response>((resolve) => {
      resolveReplies = resolve;
    });
    mock.fetch.mockImplementation(async (input: string | URL | Request) => {
      if (String(input) === "https://slack.com/api/conversations.replies") {
        return replies;
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const first = thread.refresh();
    const second = thread.refresh();

    expect(second).toBe(first);
    await vi.waitFor(() => {
      expect(mock.fetch).toHaveBeenCalledTimes(1);
    });

    resolveReplies(
      new Response(
        JSON.stringify({
          ok: true,
          messages: [{ text: "loaded once", ts: "1.0", user: "U01" }],
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    await Promise.all([first, second]);

    expect(thread.recentMessages).toHaveLength(1);
  });

  it("starts a new request after the previous refresh completes", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.refresh();
    const firstSnapshot = thread.recentMessages;
    await thread.refresh();

    expect(
      mock.calls.filter((call) => call.url === "https://slack.com/api/conversations.replies"),
    ).toHaveLength(2);
    expect(thread.recentMessages).not.toBe(firstSnapshot);
    expect(firstSnapshot).toHaveLength(2);
  });

  it("preserves loaded messages when a later refresh fails", async () => {
    const logs = captureLogRecords();
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });
    await thread.refresh();
    const loadedMessages = [...thread.recentMessages];
    mock.fetch.mockRejectedValueOnce(new Error("Slack unavailable"));

    await thread.refresh();

    expect(thread.recentMessages).toEqual(loadedMessages);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "refresh threw — swallowed" }),
    );
  });

  it("marks only replies from the bound Slack app as mine", async () => {
    mock.fetch.mockImplementation(async (input: string | URL | Request) => {
      if (String(input) === "https://slack.com/api/conversations.replies") {
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [
              {
                app_id: "A_SELF",
                bot_id: "B_SELF",
                text: "own user-attributed reply",
                ts: "1.1",
                user: "U_SELF",
              },
              {
                app_id: "A_OTHER",
                bot_id: "B_OTHER",
                text: "other bot reply",
                ts: "1.2",
                user: "U_OTHER",
              },
              {
                app_id: "A_SELF",
                bot_id: "B_SELF",
                text: "own app-attributed reply",
                ts: "1.3",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { thread } = buildSlackBinding({
      appId: "A_SELF",
      botToken: "xoxb-test",
      botUserId: "U_SELF",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.refresh();

    expect(thread.recentMessages.map((message) => message.isMe)).toEqual([true, false, true]);
  });

  it("paginates conversations.replies and keeps the newest 50 messages", async () => {
    const bodies: (Record<string, unknown> | undefined)[] = [];
    const totalPages = 4;
    const pageSize = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        bodies.push(decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>);
        const pageIndex = bodies.length - 1;
        const start = pageIndex * pageSize + 1;
        const pageMessages = Array.from({ length: pageSize }, (_, offset) => ({
          text: `msg ${start + offset}`,
          ts: `${start + offset}.0`,
          user: "U01",
        }));
        const nextCursor = pageIndex + 1 < totalPages ? `cursor-${pageIndex + 2}` : "";
        return Response.json({
          messages: pageMessages,
          ok: true,
          response_metadata: { next_cursor: nextCursor },
        });
      }),
    );
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.refresh();

    expect(bodies).toHaveLength(4);
    expect(bodies[0]).toMatchObject({ channel: "C01", limit: "200", ts: "1.0" });
    expect(bodies[1]).toMatchObject({ cursor: "cursor-2" });
    expect(bodies[3]).toMatchObject({ cursor: "cursor-4" });
    expect(thread.recentMessages).toHaveLength(50);
    expect(thread.recentMessages[0]?.ts).toBe("751.0");
    expect(thread.recentMessages.at(-1)?.ts).toBe("800.0");
  });

  it("stops paging at the 12-page cap and keeps the last 50 messages read", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        const start = (calls - 1) * 200 + 1;
        const pageMessages = Array.from({ length: 200 }, (_, offset) => ({
          text: `msg ${start + offset}`,
          ts: `${start + offset}.0`,
          user: "U01",
        }));
        return Response.json({
          messages: pageMessages,
          ok: true,
          response_metadata: { next_cursor: `cursor-${calls + 1}` },
        });
      }),
    );
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.refresh();

    expect(calls).toBe(12);
    expect(thread.recentMessages).toHaveLength(50);
    expect(thread.recentMessages[0]?.ts).toBe("2351.0");
    expect(thread.recentMessages.at(-1)?.ts).toBe("2400.0");
  });

  it("preserves previously loaded messages when a later pagination page throws", async () => {
    const logs = captureLogRecords();
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });
    await thread.refresh();
    const loadedMessages = [...thread.recentMessages];

    mock.fetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [{ text: "page 1", ts: "1.0", user: "U01" }],
            ok: true,
            response_metadata: { next_cursor: "page-2" },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
      .mockRejectedValueOnce(new Error("Slack unavailable on page 2"));

    await thread.refresh();

    expect(thread.recentMessages).toEqual(loadedMessages);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "refresh threw — swallowed" }),
    );
  });

  it("keeps the partial window when a later page is rate-limited on a cold binding", async () => {
    const logs = captureLogRecords();
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    mock.fetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              { text: "msg 1", ts: "1.0", user: "U01" },
              { text: "msg 2", ts: "2.0", user: "U02" },
            ],
            ok: true,
            response_metadata: { next_cursor: "page-2" },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "ratelimited", ok: false }), {
          headers: { "content-type": "application/json", "retry-after": "60" },
          status: 429,
        }),
      );

    await thread.refresh();

    expect(thread.recentMessages.map((message) => message.ts)).toEqual(["1.0", "2.0"]);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "refresh page threw — keeping partial window",
      }),
    );
  });

  it("preserves previously loaded messages when a later page is rate-limited on a warm binding", async () => {
    const logs = captureLogRecords();
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });
    await thread.refresh();
    const loadedMessages = [...thread.recentMessages];

    mock.fetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [{ text: "older page 1", ts: "1.0", user: "U01" }],
            ok: true,
            response_metadata: { next_cursor: "page-2" },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "ratelimited", ok: false }), {
          headers: { "content-type": "application/json", "retry-after": "60" },
          status: 429,
        }),
      );

    await thread.refresh();

    expect(thread.recentMessages).toEqual(loadedMessages);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "refresh threw — swallowed" }),
    );
  });

  it("uses cached windowStartTs on subsequent refreshes and reflects edits and deletions immediately", async () => {
    const bodies: (Record<string, unknown> | undefined)[] = [];
    const threadCache = createSlackThreadCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        const body = decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>;
        bodies.push(body);
        if (body.oldest === "751.0") {
          const liveWindow = Array.from({ length: 51 }, (_, offset) => {
            const num = 751 + offset;
            return {
              text: num === 760 ? "msg 760 edited" : `msg ${num}`,
              ts: `${num}.0`,
              user: num === 801 ? "U02" : "U01",
            };
          }).filter((entry) => entry.ts !== "755.0");
          return Response.json({
            messages: [{ text: "root", ts: "1.0", user: "U01" }, ...liveWindow],
            ok: true,
            response_metadata: { next_cursor: "" },
          });
        }
        const pageIndex = bodies.length - 1;
        const start = pageIndex * 200 + 1;
        const pageMessages = Array.from({ length: 200 }, (_, offset) => ({
          text: `msg ${start + offset}`,
          ts: `${start + offset}.0`,
          user: "U01",
        }));
        return Response.json({
          messages: pageMessages,
          ok: true,
          response_metadata: { next_cursor: pageIndex < 3 ? `cursor-${pageIndex + 2}` : "" },
        });
      }),
    );

    const first = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadCache,
      threadTs: "1.0",
      teamId: "T01",
    }).thread;
    await first.refresh();

    expect(bodies).toHaveLength(4);
    expect(first.recentMessages).toHaveLength(50);
    expect(first.recentMessages[0]?.ts).toBe("751.0");
    expect(first.recentMessages.at(-1)?.ts).toBe("800.0");

    const second = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadCache,
      threadTs: "1.0",
      teamId: "T01",
    }).thread;
    await second.refresh();

    expect(bodies).toHaveLength(5);
    expect(bodies[4]).toMatchObject({
      channel: "C01",
      inclusive: "true",
      limit: "200",
      oldest: "751.0",
      ts: "1.0",
    });
    expect(second.recentMessages).toHaveLength(50);
    expect(second.recentMessages.some((m) => m.ts === "755.0")).toBe(false);
    expect(second.recentMessages.find((m) => m.ts === "760.0")?.text).toBe("msg 760 edited");
    expect(second.recentMessages.at(-1)?.ts).toBe("801.0");
  });

  it("falls back to a full refresh when deletions shrink the cached window below 50 messages", async () => {
    const bodies: (Record<string, unknown> | undefined)[] = [];
    const threadCache = createSlackThreadCache();
    const deleted = new Set<string>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        const body = decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>;
        bodies.push(body);
        const all = Array.from({ length: 80 }, (_, offset) => ({
          text: `msg ${offset + 1}`,
          ts: `${offset + 1}.0`,
          user: "U01",
        })).filter((entry) => !deleted.has(entry.ts));
        const oldest = typeof body.oldest === "string" ? Number(body.oldest) : undefined;
        const returned =
          oldest === undefined
            ? all
            : [all[0]!, ...all.filter((entry) => Number(entry.ts) >= oldest)];
        return Response.json({
          messages: returned,
          ok: true,
          response_metadata: { next_cursor: "" },
        });
      }),
    );

    const makeThread = () =>
      buildSlackBinding({
        botToken: "xoxb-test",
        channelId: "C01",
        threadCache,
        threadTs: "1.0",
        teamId: "T01",
      }).thread;

    await makeThread().refresh();
    expect(bodies).toHaveLength(1);

    deleted.add("40.0");
    deleted.add("41.0");
    const second = makeThread();
    await second.refresh();

    expect(bodies).toHaveLength(3);
    expect(bodies[1]?.oldest).toBe("31.0");
    expect(bodies[2]?.oldest).toBeUndefined();
    expect(second.recentMessages).toHaveLength(50);
    expect(second.recentMessages[0]?.ts).toBe("29.0");
    expect(second.recentMessages.some((m) => m.ts === "40.0" || m.ts === "41.0")).toBe(false);
  });

  it("keeps the fresh cursor window when a deletion-triggered backfill fails", async () => {
    const logs = captureLogRecords();
    const threadCache = createSlackThreadCache();
    const all = Array.from({ length: 80 }, (_, offset) => ({
      text: `msg ${offset + 1}`,
      ts: `${offset + 1}.0`,
      user: "U01",
    }));
    const deleted = new Set<string>();
    let backfillMode: "none" | "fail-page-1" | "fail-page-2" = "none";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        const body = decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>;
        const live = all.filter((entry) => !deleted.has(entry.ts));
        if (typeof body.oldest === "string") {
          const oldest = Number(body.oldest);
          return Response.json({
            messages: live.filter((entry) => Number(entry.ts) >= oldest),
            ok: true,
            response_metadata: { next_cursor: "" },
          });
        }
        if (backfillMode === "fail-page-1") {
          throw new Error("backfill page 1 failed");
        }
        if (backfillMode === "fail-page-2") {
          if (body.cursor === "page-2") {
            throw new Error("backfill page 2 failed");
          }
          return Response.json({
            messages: live.slice(0, 20),
            ok: true,
            response_metadata: { next_cursor: "page-2" },
          });
        }
        return Response.json({
          messages: live,
          ok: true,
          response_metadata: { next_cursor: "" },
        });
      }),
    );

    const makeThread = () =>
      buildSlackBinding({
        botToken: "xoxb-test",
        channelId: "C01",
        threadCache,
        threadTs: "1.0",
        teamId: "T01",
      }).thread;

    const reused = makeThread();
    await reused.refresh();
    expect(reused.recentMessages).toHaveLength(50);

    deleted.add("50.0");
    deleted.add("51.0");
    backfillMode = "fail-page-1";
    await reused.refresh();
    expect(reused.recentMessages).toHaveLength(48);
    expect(reused.recentMessages.some((m) => m.ts === "50.0" || m.ts === "51.0")).toBe(false);
    expect(reused.recentMessages.at(-1)?.ts).toBe("80.0");

    backfillMode = "none";
    await makeThread().refresh();
    deleted.add("52.0");
    backfillMode = "fail-page-2";
    const cold = makeThread();
    await cold.refresh();
    expect(cold.recentMessages).toHaveLength(49);
    expect(cold.recentMessages.some((m) => m.ts === "52.0")).toBe(false);
    expect(cold.recentMessages.at(-1)?.ts).toBe("80.0");
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "refresh backfill threw — keeping cursor window",
      }),
    );
  });

  it("never regresses windowStartTs or undoes edits when a slow refresh finishes late", async () => {
    let now = 1_000;
    const threadCache = createSlackThreadCache({ now: () => now, ttlMs: 5_000 });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let callCount = 0;
    let edited = false;
    const bodies: (Record<string, unknown> | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        callCount += 1;
        const thisCall = callCount;
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        const body = decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>;
        bodies.push(body);
        if (thisCall === 1) {
          await slowGate;
          return Response.json({
            messages: Array.from({ length: 60 }, (_, offset) => ({
              text: `original ${offset + 1}`,
              ts: `${offset + 1}.0`,
              user: "U01",
            })),
            ok: true,
            response_metadata: { next_cursor: "" },
          });
        }
        const total = edited ? 62 : 60;
        const all = Array.from({ length: total }, (_, offset) => ({
          text: edited && offset + 1 === 25 ? "corrected 25" : `msg ${offset + 1}`,
          ts: `${offset + 1}.0`,
          user: "U01",
        }));
        const oldest = typeof body.oldest === "string" ? Number(body.oldest) : undefined;
        const returned =
          oldest === undefined
            ? all
            : [all[0]!, ...all.filter((entry) => Number(entry.ts) >= oldest)];
        return Response.json({
          messages: returned,
          ok: true,
          response_metadata: { next_cursor: "" },
        });
      }),
    );

    const makeThread = () =>
      buildSlackBinding({
        botToken: "xoxb-test",
        channelId: "C01",
        threadCache,
        threadTs: "1.0",
        teamId: "T01",
      }).thread;

    const slowRefresh = makeThread().refresh();
    edited = true;
    const fast = makeThread();
    await fast.refresh();
    expect(fast.recentMessages.find((m) => m.ts === "25.0")?.text).toBe("corrected 25");

    releaseSlow();
    await slowRefresh;

    const next = makeThread();
    await next.refresh();
    expect(bodies.at(-1)?.oldest).toBe("13.0");
    expect(next.recentMessages.find((m) => m.ts === "25.0")?.text).toBe("corrected 25");

    now += 6_000;
    const afterExpiry = makeThread();
    await afterExpiry.refresh();
    expect(bodies.at(-1)?.oldest).toBeUndefined();
  });
});

describe("SlackThread.listParticipants", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns unique human user ids in first-appearance order", async () => {
    const mock = buildFetchMock([
      { text: "root", ts: "1.0", user: "U01" },
      { text: "bot reply", ts: "1.1", thread_ts: "1.0", user: "UAPP", bot_id: "B01" },
      { text: "second person", ts: "1.2", thread_ts: "1.0", user: "U02" },
      { text: "starter again", ts: "1.3", thread_ts: "1.0", user: "U01" },
      { text: "system message", ts: "1.4", thread_ts: "1.0" },
    ]);
    vi.stubGlobal("fetch", mock.fetch);
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await expect(thread.listParticipants()).resolves.toEqual(["U01", "U02"]);

    expect(thread.recentMessages).toHaveLength(5);
    expect(
      mock.calls.filter((call) => call.url === "https://slack.com/api/conversations.replies"),
    ).toHaveLength(1);
  });

  it("preserves the human thread starter first when another user posts 50+ replies", async () => {
    const threadCache = createSlackThreadCache();
    const all = [
      { text: "root by starter", ts: "1.0", user: "U_STARTER" },
      ...Array.from({ length: 60 }, (_, offset) => ({
        text: `reply ${offset + 1}`,
        thread_ts: "1.0",
        ts: `${offset + 2}.0`,
        user: "U_OTHER",
      })),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
        const body = decodeSlackApiBody(init?.body, contentType) as Record<string, unknown>;
        const oldest = typeof body.oldest === "string" ? Number(body.oldest) : undefined;
        const messages =
          oldest === undefined ? all : all.filter((entry) => Number(entry.ts) >= oldest);
        return Response.json({
          messages,
          ok: true,
          response_metadata: { next_cursor: "" },
        });
      }),
    );

    const first = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadCache,
      threadTs: "1.0",
      teamId: "T01",
    }).thread;
    await expect(first.listParticipants()).resolves.toEqual(["U_STARTER", "U_OTHER"]);

    const second = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadCache,
      threadTs: "1.0",
      teamId: "T01",
    }).thread;
    await expect(second.listParticipants()).resolves.toEqual(["U_STARTER", "U_OTHER"]);
  });
});

describe("SlackThread.postEphemeral", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts via chat.postEphemeral with user / channel / thread_ts", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.postEphemeral("U99", { text: "psst" });

    const call = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postEphemeral");
    expect(call).toBeDefined();
    const body = call!.body as { user: string; channel: string; thread_ts: string; text: string };
    expect(body.user).toBe("U99");
    expect(body.channel).toBe("C01");
    expect(body.thread_ts).toBe("1.0");
    expect(body.text).toBe("psst");
  });

  function ephemeralThreadTs(): (string | undefined)[] {
    return mock.calls
      .filter((c) => c.url === "https://slack.com/api/chat.postEphemeral")
      .map((c) => (c.body as { thread_ts?: string }).thread_ts);
  }

  it("threads under a message without replies only after replying to it", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      threadHasReplies: false,
      teamId: undefined,
    });

    await thread.postEphemeral("U99", "before");
    await thread.post("reply");
    await thread.postEphemeral("U99", "after");

    expect(ephemeralThreadTs()).toEqual([undefined, "1.0"]);
  });

  it("does not thread under its own top-level anchor post", async () => {
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
    });

    await thread.post("anchor");
    await thread.postEphemeral("U99", "before");
    await thread.post("reply");
    await thread.postEphemeral("U99", "after");

    expect(ephemeralThreadTs()).toEqual([undefined, slack.threadTs]);
  });
});

describe("SlackThread.postDirectMessage", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens the IM conversation and posts to it without a thread_ts", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    const posted = await thread.postDirectMessage("U99", { text: "for your eyes only" });

    const open = mock.calls.find((c) => c.url === "https://slack.com/api/conversations.open");
    expect(open).toBeDefined();
    expect((open!.body as { users: string }).users).toBe("U99");

    const post = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage");
    expect(post).toBeDefined();
    const body = post!.body as { channel: string; thread_ts?: string; text: string };
    expect(body.channel).toBe("D777");
    expect(body.thread_ts).toBeUndefined();
    expect(body.text).toBe("for your eyes only");
    expect(posted.id).toBe("1700000001.000001");
  });
});

describe("auto-anchor on first post", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("first chat.postMessage on an unanchored binding adopts its own ts as the thread root", async () => {
    const anchors: string[] = [];
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    expect(slack.threadTs).toBe("");

    const first = await thread.post("first reply");

    expect(first.id).toBe("1700000001.000001");
    expect(anchors).toEqual(["1700000001.000001"]);
    expect(slack.threadTs).toBe("1700000001.000001");

    const firstCall = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage")!;
    expect((firstCall.body as { thread_ts?: string }).thread_ts).toBeUndefined();
  });

  it("subsequent posts thread under the anchored ts", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
    });

    await thread.post("first");
    await thread.post("second");
    await thread.post("third");

    const postCalls = mock.calls.filter((c) => c.url === "https://slack.com/api/chat.postMessage");
    expect(postCalls).toHaveLength(3);
    expect((postCalls[0]!.body as { thread_ts?: string }).thread_ts).toBeUndefined();
    expect((postCalls[1]!.body as { thread_ts: string }).thread_ts).toBe("1700000001.000001");
    expect((postCalls[2]!.body as { thread_ts: string }).thread_ts).toBe("1700000001.000001");
  });

  it("does not anchor when the binding already has a threadTs", async () => {
    const anchors: string[] = [];
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1700000000.000999",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    await thread.post("hello");

    expect(anchors).toEqual([]);
    expect(slack.threadTs).toBe("1700000000.000999");
  });

  it("does not anchor on postEphemeral", async () => {
    const anchors: string[] = [];
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    await thread.postEphemeral("U99", { text: "psst" });

    expect(anchors).toEqual([]);
    expect(slack.threadTs).toBe("");
  });

  it("anchors before uploading files for a markdown post", async () => {
    const anchors: string[] = [];
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    await thread.post({
      markdown: "**Report attached**",
      files: [{ data: Buffer.from([1]), filename: "report.csv", mimeType: "text/csv" }],
    });

    expect(anchors).toEqual(["1700000001.000001"]);
    expect(slack.threadTs).toBe("1700000001.000001");

    const post = mock.calls.find((c) => c.url === "https://slack.com/api/chat.postMessage")!;
    expect((post.body as { thread_ts?: string }).thread_ts).toBeUndefined();

    const complete = mock.calls.find(
      (c) => c.url === "https://slack.com/api/files.completeUploadExternal",
    )!;
    expect((complete.body as { thread_ts: string }).thread_ts).toBe("1700000001.000001");
  });

  it("does not anchor on an upload-only text/file post", async () => {
    const anchors: string[] = [];
    const { thread, slack } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    await thread.post({
      text: "*Report attached*",
      files: [{ data: Buffer.from([1]), filename: "report.csv", mimeType: "text/csv" }],
    });

    expect(anchors).toEqual([]);
    expect(slack.threadTs).toBe("");
  });

  it("enables startTyping after a post anchors the thread", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
    });

    await thread.startTyping("Pre-anchor");
    expect(
      mock.calls.find((c) => c.url === "https://slack.com/api/assistant.threads.setStatus"),
    ).toBeUndefined();

    await thread.post("anchor");
    await thread.startTyping("Post-anchor");

    const setStatus = mock.calls.find(
      (c) => c.url === "https://slack.com/api/assistant.threads.setStatus",
    );
    expect(setStatus).toBeDefined();
    expect((setStatus!.body as { thread_ts: string }).thread_ts).toBe("1700000001.000001");
  });

  it("sends assistant status as plain text", async () => {
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "1.0",
      teamId: undefined,
    });

    await thread.startTyping("**Considering turbo tasks**");

    const setStatus = mock.calls.find(
      (c) => c.url === "https://slack.com/api/assistant.threads.setStatus",
    );
    expect(setStatus?.body).toMatchObject({
      status: "Considering turbo tasks",
      loading_messages: ["Considering turbo tasks"],
    });
  });

  it("sets and renames Agent Session titles with dedupe, deferral, truncation, and assistant fallback", async () => {
    let applied: string | undefined;
    let deferred: string | undefined;
    const seen: Array<{ readonly body: Record<string, unknown>; readonly method: string }> = [];
    let renameResponse: Record<string, unknown> = { ok: true };
    const { thread } = buildSlackBinding({
      api: {
        async fetch(url, init) {
          const method = String(url).split("/").at(-1)!;
          const body = decodeSlackApiBody(
            init?.body,
            new Headers(init?.headers).get("content-type"),
          ) as Record<string, unknown>;
          seen.push({ body, method });
          return Response.json(method === "agents.sessions.rename" ? renameResponse : { ok: true });
        },
      },
      botToken: "xoxb-test",
      channelId: "C01",
      sessionTitle: {
        get: () => applied,
        onApplied: (title) => {
          applied = title;
        },
        onDeferred: (title) => {
          deferred = title;
        },
      },
      teamId: "T01",
      threadTs: "1.0",
    });

    await thread.setTitle("   ");
    expect(seen).toHaveLength(0);

    await thread.setTitle("  Incident\n  triage  ");
    await thread.setTitle("Incident triage");
    expect(seen.filter((c) => c.method === "agents.sessions.rename")).toHaveLength(1);
    expect(applied).toBe("Incident triage");

    renameResponse = { ok: false, error: "session_not_found" };
    await thread.setTitle("Deferred title");
    expect(deferred).toBe("Deferred title");

    renameResponse = { ok: false, error: "feature_disabled" };
    await thread.setTitle("Legacy title");
    expect(seen.find((c) => c.method === "assistant.threads.setTitle")?.body).toEqual({
      channel_id: "C01",
      thread_ts: "1.0",
      title: "Legacy title",
    });

    renameResponse = { ok: true };
    await thread.setTitle("a".repeat(250));
    const renameBody = seen.filter((c) => c.method === "agents.sessions.rename").at(-1)?.body as {
      title: string;
    };
    expect(renameBody.title.length).toBeLessThanOrEqual(200);
  });

  it("invokes onThreadTsChanged exactly once even on concurrent first-posts", async () => {
    const anchors: string[] = [];
    const { thread } = buildSlackBinding({
      botToken: "xoxb-test",
      channelId: "C01",
      threadTs: "",
      teamId: undefined,
      onThreadTsChanged(ts) {
        anchors.push(ts);
      },
    });

    await Promise.all([thread.post("a"), thread.post("b"), thread.post("c")]);

    expect(anchors).toHaveLength(1);
  });
});

describe("Slack bot token context", () => {
  let mock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    mock = buildFetchMock();
    vi.stubGlobal("fetch", mock.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes explicit identity to a context-aware token provider", async () => {
    const botToken = vi.fn((context: SlackBotTokenContext) => {
      expect(context).toEqual({ teamId: "T01" });
      return "xoxb-team-one";
    });

    await callSlackApi({
      botToken,
      context: { teamId: "T01" },
      operation: "auth.test",
      body: {},
    });

    expect(botToken).toHaveBeenCalledTimes(1);
  });

  it("keeps zero-argument token providers supported", async () => {
    const botToken = vi.fn(() => "xoxb-legacy");

    const token = await resolveSlackBotToken(botToken, { teamId: "T01" });

    expect(token).toBe("xoxb-legacy");
    expect(botToken).toHaveBeenCalledTimes(1);
  });
});

describe("api transport options", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const okFetch = () => vi.fn<typeof fetch>(async () => Response.json({ ok: true }));

  it("calls Slack's own host when api is omitted", async () => {
    const globalFetch = okFetch();
    vi.stubGlobal("fetch", globalFetch);

    await callSlackApi({ body: {}, botToken: "xoxb-test", operation: "auth.test" });

    expect(String(globalFetch.mock.calls[0]?.[0])).toBe("https://slack.com/api/auth.test");
  });

  it("checks and resolves a base it is handed directly", async () => {
    const globalFetch = okFetch();
    vi.stubGlobal("fetch", globalFetch);
    const apiFetch = okFetch();

    await callSlackApi({
      api: { apiBaseUrl: "http://localhost:3000/api/slack", fetch: apiFetch },
      body: {},
      botToken: "xoxb-test",
      operation: "auth.test",
    });

    expect(String(apiFetch.mock.calls[0]?.[0])).toBe("http://localhost:3000/api/slack/auth.test");
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("confines a fetch it is handed directly", async () => {
    const globalFetch = okFetch();
    vi.stubGlobal("fetch", globalFetch);
    const apiFetch = okFetch();
    const api = { apiBaseUrl: "http://localhost:3000/api/slack", fetch: apiFetch };

    await callSlackApi({ api, body: {}, botToken: "xoxb-test", operation: "auth.test" });
    await (resolveSlackTransportOptions(api)?.fetch ?? fetch)("https://files.slack.com/upload/abc");

    expect(globalFetch.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://files.slack.com/upload/abc",
    ]);
  });

  it("names the option a base it cannot reach belongs to", async () => {
    await expect(
      callSlackApi({
        api: { apiBaseUrl: "/api/slack" },
        body: {},
        botToken: "xoxb-test",
        operation: "auth.test",
      }),
    ).rejects.toThrow(/api\.apiBaseUrl must be an absolute http or https URL/);
  });
});
