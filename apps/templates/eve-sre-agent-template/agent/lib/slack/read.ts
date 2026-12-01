import { callSlackApi } from "eve/channels/slack";
import type { SlackUserAuthLike } from "#lib/auth.ts";
import { authorizeSlackRead } from "./authorize-read.ts";
import {
  compactSlackMessage,
  normalizeSlackChannelId,
  normalizeSlackTimestamp,
} from "./parse.ts";

type BotToken = Parameters<typeof callSlackApi>[0]["botToken"];

interface SlackConversationReadBody {
  channel: string;
  cursor?: string;
  latest?: string;
  limit: number;
  oldest?: string;
  ts?: string;
}

/**
 * One page of a Slack conversation read, in the shape both Slack read tools accept.
 */
export interface SlackConversationRead {
  channelId: string;
  cursor?: string;
  latest?: string;
  limit: number;
  /** Parent message timestamp; set it to read a thread instead of channel history. */
  messageTs?: string;
  oldest?: string;
}

/**
 * Reads one page of Slack channel history or thread replies for the current caller.
 *
 * @param auth - The caller's session auth; the read is refused unless it belongs to a member.
 * @param botToken - Bot token for the installation serving the conversation.
 * @param operation - `conversations.history` for a channel, or `conversations.replies` for a thread.
 * @param input - The validated tool input.
 * @returns The normalized channel, compact messages, and pagination state.
 * @throws When the caller is not a member, or Slack returns an error.
 */
export async function readSlackConversation(
  auth: SlackUserAuthLike | null | undefined,
  botToken: BotToken,
  operation: "conversations.history" | "conversations.replies",
  input: SlackConversationRead
) {
  const channel = normalizeSlackChannelId(input.channelId);
  await authorizeSlackRead(auth, channel, botToken);
  const ts =
    input.messageTs === undefined
      ? undefined
      : normalizeSlackTimestamp(input.messageTs, "messageTs");
  const body: SlackConversationReadBody = {
    channel,
    cursor: input.cursor?.trim() || undefined,
    latest: input.latest?.trim() || undefined,
    limit: input.limit,
    oldest: input.oldest?.trim() || undefined,
  };
  if (ts !== undefined) body.ts = ts;
  const response = await callSlackApi({
    body,
    botToken,
    operation,
  });

  if (!response.ok) {
    throw new Error(
      `Slack ${operation} failed: ${response.error ?? "unknown_error"}`
    );
  }

  const messages = (Array.isArray(response.messages) ? response.messages : [])
    .map(compactSlackMessage)
    .filter((message) => message !== undefined);

  return {
    channelId: channel,
    messageCount: messages.length,
    messages,
    paging: {
      hasMore: response.has_more === true,
      nextCursor: response.response_metadata?.next_cursor,
    },
  };
}
