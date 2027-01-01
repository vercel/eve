import { describe, expect, it, vi } from "vitest";
import { postCompletedSlackReply, type SlackContext } from "#channels/slack/index.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH } from "#channels/slack/limits.js";
import { withFinalReplyDelivery } from "#channels/slack/reply-delivery.js";
import type { SlackChannelContext, SlackHandle } from "#channels/slack/types.js";

function slackError(code: string): Error {
  return Object.assign(new Error(`Slack chat.postMessage failed: ${code}`), {
    response: { ok: false, error: code },
  });
}

function channelRejecting(blocksError: string, markdownError?: Error) {
  const posts: unknown[] = [];
  const channel = {
    slack: { channelId: "", threadTs: "1.1", codeChannel: false },
    thread: {
      post: async (message: unknown) => {
        const isBlocks = typeof message === "object" && message !== null && "blocks" in message;
        if (isBlocks) throw slackError(blocksError);
        if (markdownError) throw markdownError;
        posts.push(message);
        return { id: "1.2" };
      },
    },
  } as SlackContext;
  return { channel, posts };
}

const reply = { blocks: [{ type: "markdown", text: "**hi**" }], markdown: "**hi**" };

describe("postCompletedSlackReply", () => {
  it("posts the Markdown when Slack fails the blocks with fatal_error", async () => {
    const { channel, posts } = channelRejecting("fatal_error");

    await postCompletedSlackReply(channel, reply);

    expect(posts).toEqual(["**hi**"]);
  });

  it("throws when the Markdown fallback also fails with fatal_error", async () => {
    const markdownError = slackError("fatal_error");
    const { channel, posts } = channelRejecting("fatal_error", markdownError);

    await expect(postCompletedSlackReply(channel, reply)).rejects.toBe(markdownError);
    expect(posts).toEqual([]);
  });

  it("throws other Slack errors from the blocks without falling back", async () => {
    const { channel, posts } = channelRejecting("not_in_channel");

    await expect(postCompletedSlackReply(channel, reply)).rejects.toThrow(/not_in_channel/u);
    expect(posts).toEqual([]);
  });
});

function makeChannel(
  post = vi.fn(async () => ({ id: "2.0", raw: { ok: true } })),
  uploadFiles = vi.fn<SlackHandle["uploadFiles"]>(async () => ({
    fileIds: ["F1"],
    raw: { ok: true },
  })),
) {
  const channel: SlackChannelContext = {
    slack: {
      channelId: "C012345678",
      codeChannel: false,
      request: vi.fn(async () => ({ ok: true })),
      teamId: "T01",
      threadTs: "1.0",
      uploadFiles,
    },
    state: {
      channelId: "C012345678",
      teamId: "T01",
      threadTs: "1.0",
    },
    thread: {
      listParticipants: vi.fn(async () => []),
      mentionUser: (userId: string) => `<@${userId}>`,
      post,
      postDirectMessage: vi.fn(async () => ({ id: "2.0", raw: { ok: true } })),
      postEphemeral: vi.fn(async () => ({ id: "2.0", raw: { ok: true } })),
      recentMessages: [],
      refresh: vi.fn(async () => {}),
      startTyping: vi.fn(async () => {}),
    },
  };
  return { channel, post, uploadFiles };
}

describe("postCompletedSlackReply entity mention linking", () => {
  it("converts bare user and channel IDs in plain Markdown replies", async () => {
    const { channel, post } = makeChannel();

    await postCompletedSlackReply(channel, "Check with @U01234567 in #C012345678.");

    expect(post).toHaveBeenCalledWith("Check with <@U01234567> in <#C012345678>.");
  });

  it("converts bare IDs in markdown blocks and notification text without touching other blocks", async () => {
    const { channel, post } = makeChannel();
    const contextBlock = {
      elements: [{ text: "footer @U01234567", type: "plain_text" }],
      type: "context",
    };

    await postCompletedSlackReply(channel, {
      blocks: [{ text: "Ask @U01234567 in #C012345678", type: "markdown" }, contextBlock],
      markdown: "Ask @U01234567 in #C012345678",
      text: "Ask @U01234567",
    });

    expect(post).toHaveBeenCalledWith({
      blocks: [{ text: "Ask <@U01234567> in <#C012345678>", type: "markdown" }, contextBlock],
      text: "Ask <@U01234567>",
    });
  });

  it("uploads raw markdown unchanged when falling back to a snippet", async () => {
    const { channel, post, uploadFiles } = makeChannel();
    const longReply = `${"x".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH)} @U01234567 #C012345678`;

    await postCompletedSlackReply(channel, longReply);

    expect(post).not.toHaveBeenCalled();
    expect(uploadFiles).toHaveBeenCalledTimes(1);
    const uploadedBlob = uploadFiles.mock.calls[0]?.[0]?.[0]?.data as Blob;
    await expect(uploadedBlob.text()).resolves.toBe(longReply);
  });
});

describe("withFinalReplyDelivery entity mention linking", () => {
  it("passes linked reply text to custom content.completed renderers", async () => {
    const received: unknown[] = [];
    const wrapped = withFinalReplyDelivery(async (event) => {
      received.push(event.data.value);
    });

    await wrapped(
      {
        data: {
          kind: "text",
          partId: "p1",
          phase: "reply",
          runId: "r1",
          value: "Looping in @U01234567 from #C012345678 (`@U99999999`)",
        },
        type: "content.completed",
      } as never,
      {
        channel: { state: {}, thread: { post: vi.fn() } },
        session: { turn: { id: "t1" } },
      } as never,
    );

    expect(received).toEqual(["Looping in <@U01234567> from <#C012345678> (`@U99999999`)"]);
  });

  it("skips linking replies longer than the inline Markdown limit", async () => {
    const received: unknown[] = [];
    const wrapped = withFinalReplyDelivery(async (event) => {
      received.push(event.data.value);
    });
    const longReply = `${"a".repeat(SLACK_MARKDOWN_TEXT_MAX_LENGTH)} @U01234567`;

    await wrapped(
      {
        data: {
          kind: "text",
          partId: "p1",
          phase: "reply",
          runId: "r1",
          value: longReply,
        },
        type: "content.completed",
      } as never,
      {
        channel: { state: {}, thread: { post: vi.fn() } },
        session: { turn: { id: "t1" } },
      } as never,
    );

    expect(received).toEqual([longReply]);
  });

  it("restores raw markdown if a linked inline reply is refused and falls back to snippet upload", async () => {
    const refusedPost = vi.fn(async () => {
      throw Object.assign(new Error("msg_too_long"), { data: { error: "msg_too_long" } });
    });
    const { channel, uploadFiles } = makeChannel(refusedPost);
    const wrapped = withFinalReplyDelivery(async (event, ctx) => {
      await postCompletedSlackReply(ctx.channel, event.data.value as string);
    });
    const rawReply = "Ping @U01234567 in #C012345678";

    await wrapped(
      {
        data: {
          kind: "text",
          partId: "p1",
          phase: "reply",
          runId: "r1",
          value: rawReply,
        },
        type: "content.completed",
      } as never,
      {
        channel,
        session: { turn: { id: "t1" } },
      } as never,
    );

    expect(refusedPost).toHaveBeenCalledWith("Ping <@U01234567> in <#C012345678>");
    expect(uploadFiles).toHaveBeenCalledTimes(1);
    const uploadedBlob = uploadFiles.mock.calls[0]?.[0]?.[0]?.data as Blob;
    await expect(uploadedBlob.text()).resolves.toBe(rawReply);
  });

  it("leaves narration text untouched", async () => {
    const received: unknown[] = [];
    const wrapped = withFinalReplyDelivery(async (event) => {
      received.push(event.data.value);
    });

    await wrapped(
      {
        data: {
          kind: "text",
          partId: "p1",
          phase: "narration",
          runId: "r1",
          value: "Checking @U01234567",
        },
        type: "content.completed",
      } as never,
      {
        channel: { state: {}, thread: { post: vi.fn() } },
        session: { turn: { id: "t1" } },
      } as never,
    );

    expect(received).toEqual(["Checking @U01234567"]);
  });
});
