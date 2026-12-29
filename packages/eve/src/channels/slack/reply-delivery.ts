import { replyTextOf } from "#channel/reply.js";
import { createLogger } from "#context/logging.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH, truncateMessageText } from "#channels/slack/limits.js";
import { linkSlackEntityIds } from "#channels/slack/mrkdwn.js";
import { reportUndeliveredReply } from "#channel/undelivered-reply.js";
import { isObject } from "#shared/guards.js";
import type {
  SlackChannelContext,
  SlackChannelInternalEvents,
  SlackChannelState,
  SlackContext,
  SlackHandle,
} from "#channels/slack/types.js";

const log = createLogger("slack.reply");
const LONG_RESPONSE_FILENAME = "eve-response.md";
const LONG_RESPONSE_NOTICE = "Here's a snippet with the full response.";
const FALLBACK_LOG = "Slack refused the final reply; delivering it with a fallback";
const ROOT_GONE_LOG = "Slack thread root was deleted; dropping the final reply";
const precheckedPosts = new WeakSet<SlackHandle>();

const REFUSED_PAYLOAD_ERRORS = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
  "msg_blocks_too_many",
  "msg_too_long",
]);

const BLOCKS_FALLBACK_ERRORS = new Set([...REFUSED_PAYLOAD_ERRORS, "fatal_error"]);

const rawReplyByState = new WeakMap<
  SlackChannelState,
  { readonly linked: string; readonly raw: string }
>();

type ContentCompletedHandler = NonNullable<SlackChannelInternalEvents["content.completed"]>;

/**
 * A completed reply for {@link postCompletedSlackReply}: Markdown alone, or
 * Markdown with the Block Kit blocks to try first. `markdown` is the full
 * reply eve falls back to; `text` is the notification text for the blocks,
 * defaulting to `markdown`.
 */
export type SlackCompletedReply =
  | string
  | {
      readonly markdown: string;
      readonly blocks?: readonly unknown[];
      readonly text?: string;
    };

/**
 * Posts a completed reply to the bound Slack thread with eve's delivery
 * fallbacks, using only the content you pass. eve's default renderer posts
 * its replies through it; an authored renderer opts in by calling it instead
 * of `channel.thread.post`.
 *
 * eve tries, in order:
 *
 * 1. Your `blocks`, when given, with `text` as the notification text.
 * 2. `markdown` as one native Markdown message, when it fits in
 *    {@link SLACK_MARKDOWN_TEXT_MAX_LENGTH} characters. eve moves on from
 *    the blocks only on `fatal_error`, `msg_too_long`, `msg_blocks_too_long`,
 *    `msg_blocks_too_many`, `invalid_blocks`, or `invalid_blocks_format`.
 *    A `fatal_error` may mean the blocks posted, so a reply can appear twice.
 * 3. `markdown` uploaded unchanged as an `eve-response.md` snippet with a
 *    short note, when it is longer or Slack refuses the Markdown message.
 *    This requires the `files:write` bot scope. In a session without a
 *    thread yet, the note posts first and anchors the thread.
 *
 * Before any of that, while eve has not yet posted in the thread, it checks
 * that the bound thread's root still exists. Slack posts a reply to a
 * deleted root as a top-level channel message, so eve drops the reply
 * instead of posting it unthreaded.
 *
 * Any other error, and a failed upload, is thrown so your renderer sees it.
 * eve logs each fallback it takes with Slack's error code, never the reply.
 *
 * @example
 * ```ts
 * import { postCompletedSlackReply } from "eve/channels/slack";
 *
 * await postCompletedSlackReply(channel, {
 *   blocks: [{ type: "markdown", text: reply }, sourcesBlock],
 *   markdown: reply,
 * });
 * ```
 */
export async function postCompletedSlackReply(
  channel: SlackContext,
  reply: SlackCompletedReply,
): Promise<void> {
  await deliverCompletedSlackReply(channel, reply, {});
}

export type SlackReplyDeliveryResult =
  | { readonly kind: "dropped" }
  | { readonly kind: "message"; readonly ts: string }
  | { readonly kind: "snippet"; readonly fileIds: readonly string[]; readonly anchorTs?: string };

export async function deliverCompletedSlackReply(
  channel: SlackContext,
  reply: SlackCompletedReply,
  { rootGone, ...logFields }: { readonly rootGone?: Promise<boolean>; readonly turnId?: string },
): Promise<SlackReplyDeliveryResult> {
  if (await (rootGone ?? checkThreadRootGone(channel))) {
    log.warn(ROOT_GONE_LOG, logFields);
    return { kind: "dropped" };
  }
  precheckedPosts.add(channel.slack);
  try {
    return await postReply(channel, reply, logFields);
  } finally {
    precheckedPosts.delete(channel.slack);
  }
}

async function postReply(
  channel: SlackContext,
  reply: SlackCompletedReply,
  logFields: { readonly turnId?: string },
): Promise<SlackReplyDeliveryResult> {
  const { blocks, markdown, text } = typeof reply === "string" ? { markdown: reply } : reply;
  const rawMarkdown = unlinkedMarkdownForSnippet(channel, markdown);
  let slackError: string | undefined;
  if (blocks !== undefined) {
    try {
      const linkedBlocks = blocks.map(linkMarkdownBlockEntityIds);
      const linkedText =
        text !== undefined
          ? text.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH
            ? linkSlackEntityIds(text)
            : text
          : truncateMessageText(
              markdown.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH
                ? linkSlackEntityIds(markdown)
                : markdown,
            );
      const posted = await channel.thread.post({ blocks: linkedBlocks, text: linkedText });
      return { kind: "message", ts: posted.id };
    } catch (error) {
      slackError = slackErrorCode(error, (code) => BLOCKS_FALLBACK_ERRORS.has(code));
      if (slackError === undefined) throw error;
    }
  }
  const inlineMarkdown =
    markdown.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH ? linkSlackEntityIds(markdown) : undefined;
  if (inlineMarkdown !== undefined && inlineMarkdown.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH) {
    if (slackError !== undefined) {
      log.warn(FALLBACK_LOG, { fallback: "inline", slackError, ...logFields });
    }
    try {
      const posted = await channel.thread.post(inlineMarkdown);
      return { kind: "message", ts: posted.id };
    } catch (error) {
      slackError = refusedPayloadError(error);
      if (slackError === undefined) throw error;
    }
  }
  if (slackError !== undefined) {
    log.warn(FALLBACK_LOG, { fallback: "snippet", slackError, ...logFields });
  }
  return await uploadReplySnippet(channel, rawMarkdown);
}

export async function checkThreadRootGone({
  slack,
  state,
}: {
  readonly slack: SlackHandle;
  readonly state?: SlackChannelState;
}): Promise<boolean> {
  const { channelId, codeChannel, threadTs } = slack;
  if (!channelId || !threadTs || codeChannel || state?.postedInThread) return false;
  if (state?.deletedThreadTs === threadTs) return true;
  if (precheckedPosts.delete(slack)) return false;
  try {
    const response = await slack.request("chat.getPermalink", {
      channel: channelId,
      message_ts: threadTs,
    });
    if (response.ok || response.error !== "message_not_found") return false;
    if (state !== undefined) state.deletedThreadTs = threadTs;
    return true;
  } catch {
    return false;
  }
}

async function uploadReplySnippet(
  channel: SlackContext,
  message: string,
): Promise<SlackReplyDeliveryResult> {
  const file = {
    data: new Blob([message], { type: "text/markdown" }),
    filename: LONG_RESPONSE_FILENAME,
    mimeType: "text/markdown",
  };

  const hasThread = channel.slack.codeChannel || channel.slack.threadTs.length > 0;
  let anchorTs = "";
  if (!hasThread) {
    const anchor = await channel.thread.post(LONG_RESPONSE_NOTICE);
    if (!anchor.id || channel.slack.threadTs.length === 0) {
      throw new Error("Slack did not return a thread timestamp for the long response notice.");
    }
    anchorTs = anchor.id;
  }
  const uploaded = await channel.slack.uploadFiles([file], {
    initialComment: hasThread ? LONG_RESPONSE_NOTICE : undefined,
    snippetType: "markdown",
  });
  if (anchorTs) {
    return {
      kind: "snippet",
      fileIds: uploaded.fileIds,
      anchorTs,
    };
  }
  return {
    kind: "snippet",
    fileIds: uploaded.fileIds,
  };
}

export function isRefusedPayloadCode(code: unknown): code is string {
  return typeof code === "string" && REFUSED_PAYLOAD_ERRORS.has(code);
}

export function refusedPayloadError(error: unknown): string | undefined {
  return slackErrorCode(error, isRefusedPayloadCode);
}

function slackErrorCode(error: unknown, matches: (code: string) => boolean): string | undefined {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const candidate = current as {
      readonly cause?: unknown;
      readonly data?: { readonly error?: unknown };
      readonly response?: { readonly error?: unknown };
    };
    const code = candidate.response?.error ?? candidate.data?.error;
    if (typeof code === "string" && matches(code)) return code;
    current = candidate.cause;
  }
  return undefined;
}

export function withFinalReplyDelivery(
  render: ContentCompletedHandler | undefined,
): ContentCompletedHandler {
  return async (event, ctx) => {
    const reply = replyTextOf(event.data);
    if (reply === undefined) {
      await render?.(event, ctx);
      return;
    }
    const linked =
      reply.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH ? linkSlackEntityIds(reply) : reply;
    const nextEvent =
      linked === reply ? event : { ...event, data: { ...event.data, value: linked } };
    if (linked !== reply) {
      rawReplyByState.set(ctx.channel.state, { linked, raw: reply });
    }
    try {
      await render?.(nextEvent, ctx);
    } catch (error) {
      const { channel } = ctx;
      await reportUndeliveredReply(
        { log, name: "Slack", post: (notice) => channel.thread.post(notice), state: channel.state },
        ctx.session.turn.id,
        error,
      );
    } finally {
      if (linked !== reply) {
        rawReplyByState.delete(ctx.channel.state);
      }
    }
  };
}

function unlinkedMarkdownForSnippet(channel: SlackContext, markdown: string): string {
  const state = (channel as Partial<SlackChannelContext>).state;
  const recorded = state === undefined ? undefined : rawReplyByState.get(state);
  return recorded !== undefined && recorded.linked === markdown ? recorded.raw : markdown;
}

function linkMarkdownBlockEntityIds(block: unknown): unknown {
  if (!isObject(block) || block.type !== "markdown" || typeof block.text !== "string") {
    return block;
  }
  if (block.text.length > SLACK_MARKDOWN_TEXT_MAX_LENGTH) return block;
  const text = linkSlackEntityIds(block.text);
  return text === block.text ? block : { ...block, text };
}
