import { createContextTagNeutralizer } from "#channel/context-block.js";
import type { SlackMessage } from "#channels/slack/inbound.js";
import { slackMrkdwnToGfm } from "#channels/slack/mrkdwn.js";
import type { SlackUserInfo } from "#channels/slack/user-info.js";
import { diffLines } from "#shared/line-diff.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

interface SlackModelMessageInput {
  readonly botUserId?: string;
  readonly channelId?: string;
  readonly content: string;
  readonly isMentioned?: boolean;
  readonly senderId?: string;
  readonly senderInfo?: SlackUserInfo;
  readonly senderType: "agent" | "bot" | "unknown" | "user";
  readonly teamId?: string;
  readonly threadTs: string;
  readonly ts: string;
  readonly editLines?: readonly string[];
  readonly guidance?: string;
}

function formatSlackModelMessage(input: SlackModelMessageInput): string {
  const info = input.senderInfo;
  const botLines = [
    ...(input.botUserId ? [`id: ${input.botUserId}`] : []),
    ...(input.isMentioned !== undefined ? [`mentioned: ${input.isMentioned}`] : []),
  ];
  const tag = input.editLines === undefined ? "slack_message" : "slack_message_edit";
  const guidance = input.guidance?.trim();
  return [
    `<${tag}>`,
    "<sender>",
    `type: ${input.senderType}`,
    ...(input.senderId ? [`id: ${input.senderId}`] : []),
    ...(info?.displayName ? [`display_name: ${oneLine(info.displayName)}`] : []),
    ...(info?.realName ? [`real_name: ${oneLine(info.realName)}`] : []),
    ...(info?.email ? [`email: ${oneLine(info.email)}`] : []),
    "</sender>",
    ...(botLines.length > 0 ? ["<bot>", ...botLines, "</bot>"] : []),
    "<thread>",
    ...(input.teamId ? [`team_id: ${input.teamId}`] : []),
    ...(input.channelId ? [`channel_id: ${input.channelId}`] : []),
    `thread_ts: ${input.threadTs}`,
    `message_ts: ${input.ts}`,
    "</thread>",
    ...(input.editLines ?? []),
    ...(guidance ? ["<guidance>", neutralizeBlockTags(guidance), "</guidance>"] : []),
    "<content>",
    neutralizeBlockTags(input.content),
    "</content>",
    `</${tag}>`,
  ].join("\n");
}

const slackTag = createContextTagNeutralizer([
  "slack_message_edit",
  "slack_message",
  "slack_thread_context",
  "sender",
  "bot",
  "thread",
  "edit",
  "diff",
  "guidance",
  "content",
]);

function oneLine(value: string): string {
  return slackTag.field(value);
}

function neutralizeBlockTags(value: string): string {
  return slackTag.block(value);
}

/**
 * An inbound Slack message as {@link slackModelInput} reads it. A {@link SlackMessage} fits.
 */
export interface SlackModelMessage extends Pick<
  SlackMessage,
  "channelId" | "text" | "threadTs" | "ts"
> {
  readonly teamId?: string | undefined;
  /** The author. eve gives the model `display_name`, `real_name`, and `email` when they are set. */
  readonly author?:
    | {
        readonly userId: string;
        readonly displayName?: string | undefined;
        readonly fullName?: string | undefined;
        readonly email?: string | undefined;
      }
    | undefined;
}

/**
 * An earlier message in the Slack thread. A `SlackThreadMessage` from
 * `loadThreadContextMessages()` fits.
 */
export interface SlackModelThreadMessage {
  /** Message text in Slack mrkdwn. */
  readonly text: string;
  readonly ts: string;
  readonly threadTs: string;
  /** Slack user id of a person's message. */
  readonly user?: string | undefined;
  /** Slack bot id of an app's message. */
  readonly botId?: string | undefined;
  /** Whether the agent's own Slack app posted the message. The model reads it as its own reply. */
  readonly isMe: boolean;
}

/** Earlier messages in the thread of an inbound message. */
export interface SlackModelThread {
  /** Messages before the inbound message, oldest first. */
  readonly messages: readonly SlackModelThreadMessage[];
  /** Profile fields of thread message authors, by Slack user id. */
  readonly users?: ReadonlyMap<string, SlackUserInfo> | undefined;
  /**
   * Whether the inbound message starts the thread's session. Without a hook `history`, a new
   * session starts from the earlier messages as history. A message to an existing session, or
   * with a hook `history`, carries them in a `<slack_thread_context>` block before its own block.
   */
  readonly startsSession: boolean;
}

/** Input to {@link slackModelInput} for a new message. */
export interface SlackModelInputOptions {
  /** The inbound message. */
  readonly message: SlackModelMessage;
  /** Slack user id of the receiving app. */
  readonly botUserId?: string | undefined;
  /** Whether the message mentions the receiving app. */
  readonly isMentioned: boolean;
  /** The `guidance` from the message hook's result. */
  readonly guidance?: string | undefined;
  readonly edit?: undefined;
  /** Earlier thread messages, as the channel's `threadContext` option loads them. */
  readonly thread?: SlackModelThread | undefined;
  /**
   * The `history` from the message hook's result. eve returns it as the history, and the
   * messages in {@link thread} go into a `<slack_thread_context>` block.
   */
  readonly history?: readonly SessionHistoryMessage[] | undefined;
}

/**
 * Input to {@link slackModelInput} for an edit. `message` holds the edited text. eve adds
 * neither thread context nor history to an edit.
 */
export interface SlackModelInputEditOptions extends Omit<
  SlackModelInputOptions,
  "edit" | "history" | "thread"
> {
  readonly edit: {
    /** Slack ts of the edit. */
    readonly editedTs: string;
    /** The text before the edit (mrkdwn). Omit it when Slack didn't include it. */
    readonly previousText?: string | undefined;
  };
  readonly thread?: undefined;
  readonly history?: undefined;
}

/** What eve's Slack channel gives the model for one inbound message. */
export interface SlackModelInput {
  /** The turn's message text, ending with the `<slack_message>` or `<slack_message_edit>` block. */
  readonly message: string;
  /** History the new session starts from. */
  readonly history?: readonly SessionHistoryMessage[];
}

/**
 * Builds the model input eve's Slack channel sends for one inbound message, without calling
 * Slack. The Slack channel builds every inbound message with this function, so a test or eval
 * can send an agent the same input over another channel.
 *
 * The result leaves out the message's attached files and the hook's `context`, which the Slack
 * channel sends beside the message.
 */
export function slackModelInput(
  input: SlackModelInputOptions | SlackModelInputEditOptions,
): SlackModelInput {
  if (input.edit !== undefined) {
    return { message: formatSlackModelMessage(inboundEditModelMessage(input, input.edit)) };
  }

  const attributed = formatSlackModelMessage(inboundModelMessage(input));
  const priorMessages = (input.thread?.messages ?? []).map(threadModelMessage);
  const users = input.thread?.users;
  const seedsHistory =
    priorMessages.length > 0 && input.history === undefined && input.thread?.startsSession === true;
  if (seedsHistory) {
    return { message: attributed, history: threadSessionHistory(priorMessages, users) };
  }
  const message =
    priorMessages.length === 0
      ? attributed
      : `${formatThreadContext(priorMessages, users)}\n\n${attributed}`;
  return input.history === undefined ? { message } : { message, history: input.history };
}

function inboundModelMessage(
  input: SlackModelInputOptions | SlackModelInputEditOptions,
): SlackModelMessageInput {
  const { message } = input;
  const { author } = message;
  const senderInfo: SlackUserInfo = {
    ...(author?.displayName && { displayName: author.displayName }),
    ...(author?.fullName && { realName: author.fullName }),
    ...(author?.email && { email: author.email }),
  };
  return {
    botUserId: input.botUserId,
    channelId: message.channelId,
    content: slackModelContent(message.text),
    guidance: input.guidance,
    isMentioned: input.isMentioned,
    senderId: author?.userId || undefined,
    senderInfo,
    senderType: author?.userId ? "user" : "unknown",
    teamId: message.teamId,
    threadTs: message.threadTs,
    ts: message.ts,
  };
}

function inboundEditModelMessage(
  input: SlackModelInputEditOptions,
  edit: SlackModelInputEditOptions["edit"],
): SlackModelMessageInput {
  const model = inboundModelMessage(input);
  const diff =
    edit.previousText === undefined
      ? undefined
      : changedLines(slackModelContent(edit.previousText), model.content);
  const reason =
    edit.previousText === undefined
      ? "unavailable, Slack did not include the text before the edit"
      : "omitted, the message is too long to compare";
  return {
    ...model,
    editLines: [
      "<edit>",
      `edited_ts: ${edit.editedTs}`,
      ...(diff === undefined ? [`diff: ${reason}`] : []),
      "</edit>",
      ...(diff === undefined ? [] : ["<diff>", neutralizeBlockTags(diff), "</diff>"]),
    ],
  };
}

function changedLines(before: string, after: string): string | undefined {
  return diffLines(before.split("\n"), after.split("\n"))
    ?.flatMap(({ kind, text }) =>
      kind === undefined ? [] : [`${kind === "added" ? "+" : "-"}${text}`],
    )
    .join("\n");
}

function slackModelContent(input: string): string {
  const mentions: string[] = [];
  let markerPrefix = "\uE000eve_slack_user_mention_";
  while (input.includes(markerPrefix)) markerPrefix += "_";

  const protectedInput = input.replace(/<@[A-Z0-9_]+(?:\|[^>\r\n]+)?>/giu, (mention) => {
    const marker = `${markerPrefix}${mentions.length}\uE001`;
    mentions.push(mention);
    return marker;
  });
  let markdown = slackMrkdwnToGfm(protectedInput);
  for (const [index, mention] of mentions.entries()) {
    markdown = markdown.replaceAll(`${markerPrefix}${index}\uE001`, mention);
  }
  return markdown;
}

interface ThreadModelMessage {
  readonly message: SlackModelThreadMessage;
  readonly markdown: string;
}

function threadModelMessage(message: SlackModelThreadMessage): ThreadModelMessage {
  return { message, markdown: slackMrkdwnToGfm(message.text) };
}

function formatThreadContext(
  messages: readonly ThreadModelMessage[],
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): string {
  return [
    "<slack_thread_context>",
    ...messages.map((message) => formatThreadMessage(message, users)),
    "</slack_thread_context>",
  ].join("\n");
}

function formatThreadMessage(
  { message, markdown }: ThreadModelMessage,
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): string {
  return formatSlackModelMessage({
    content: markdown,
    senderId: message.user ?? message.botId,
    senderInfo: message.user ? users?.get(message.user) : undefined,
    senderType: threadSenderType(message),
    threadTs: message.threadTs,
    ts: message.ts,
  });
}

function threadSenderType(message: SlackModelThreadMessage): SlackModelMessageInput["senderType"] {
  if (message.isMe) return "agent";
  if (message.botId) return "bot";
  if (message.user) return "user";
  return "unknown";
}

function threadSessionHistory(
  messages: readonly ThreadModelMessage[],
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): SessionHistoryMessage[] {
  return messages.flatMap((entry): SessionHistoryMessage[] => {
    if (entry.markdown.trim().length === 0) return [];
    if (entry.message.isMe)
      return [{ id: entry.message.ts, role: "assistant", text: entry.markdown }];
    return [{ id: entry.message.ts, role: "user", text: formatThreadMessage(entry, users) }];
  });
}
