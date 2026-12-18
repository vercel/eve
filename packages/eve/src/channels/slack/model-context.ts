import { createContextTagNeutralizer } from "#channel/context-block.js";
import type {
  SlackAuthor,
  SlackInboundContext,
  SlackMessage,
  SlackMessageEdit,
} from "#channels/slack/inbound.js";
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

export function formatSlackInboundMessage(
  context: SlackInboundContext,
  message: InboundMessageInput,
): string {
  return formatSlackModelMessage(inboundModelMessage(context, message));
}

export function formatSlackInboundMessageEdit(
  context: SlackInboundContext,
  edit: InboundMessageInput & {
    readonly previousText: string | undefined;
    readonly editedTs: string;
  },
): string {
  const content = slackModelContent(edit.text);
  const diff =
    edit.previousText === undefined
      ? undefined
      : changedLines(slackModelContent(edit.previousText), content);
  const reason =
    edit.previousText === undefined
      ? "unavailable, Slack did not include the text before the edit"
      : "omitted, the message is too long to compare";
  return formatSlackModelMessage({
    ...inboundModelMessage(context, edit),
    content,
    editLines: [
      "<edit>",
      `edited_ts: ${edit.editedTs}`,
      ...(diff === undefined ? [`diff: ${reason}`] : []),
      "</edit>",
      ...(diff === undefined ? [] : ["<diff>", neutralizeBlockTags(diff), "</diff>"]),
    ],
  });
}

interface InboundMessageInput {
  readonly text: string;
  readonly ts: string;
  readonly guidance?: string;
}

function inboundModelMessage(
  context: SlackInboundContext,
  message: InboundMessageInput,
): SlackModelMessageInput {
  const senderInfo: SlackUserInfo = {
    ...(context.displayName && { displayName: context.displayName }),
    ...(context.fullName && { realName: context.fullName }),
    ...(context.email && { email: context.email }),
  };
  return {
    botUserId: context.botUserId,
    channelId: context.channelId,
    content: slackModelContent(message.text),
    guidance: message.guidance,
    isMentioned: context.isMentioned,
    senderId: context.userId || undefined,
    senderInfo,
    senderType: context.userId ? "user" : "unknown",
    teamId: context.teamId,
    threadTs: context.threadTs,
    ts: message.ts,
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

export function formatSlackThreadContext(
  messages: readonly SlackModelThreadMessage[],
  users?: ReadonlyMap<string, SlackUserInfo>,
): string | undefined {
  if (messages.length === 0) return undefined;

  return [
    "<slack_thread_context>",
    ...messages.map((message) => formatSlackThreadMessage(message, users)),
    "</slack_thread_context>",
  ].join("\n");
}

function formatSlackThreadMessage(
  message: SlackModelThreadMessage,
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): string {
  return formatSlackModelMessage({
    content: slackMrkdwnToGfm(message.text),
    senderId: message.user ?? message.botId,
    senderInfo: message.user ? users?.get(message.user) : undefined,
    senderType: slackThreadSenderType(message),
    threadTs: message.threadTs,
    ts: message.ts,
  });
}

function slackThreadSenderType(
  message: SlackModelThreadMessage,
): SlackModelMessageInput["senderType"] {
  if (message.isMe) return "agent";
  if (message.botId) return "bot";
  if (message.user) return "user";
  return "unknown";
}

function slackThreadSessionHistory(
  messages: readonly SlackModelThreadMessage[],
  users?: ReadonlyMap<string, SlackUserInfo>,
): SessionHistoryMessage[] {
  return messages.flatMap((message) => slackThreadHistoryMessage(message, users) ?? []);
}

function slackThreadHistoryMessage(
  message: SlackModelThreadMessage,
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): SessionHistoryMessage | undefined {
  const markdown = slackMrkdwnToGfm(message.text);
  if (markdown.trim().length === 0) return undefined;
  if (message.isMe) return { id: message.ts, role: "assistant", text: markdown };
  return { id: message.ts, role: "user", text: formatSlackThreadMessage(message, users) };
}

/**
 * An inbound Slack message as {@link slackModelInput} reads it. A {@link SlackMessage} from a
 * message hook fits.
 */
export interface SlackModelMessage extends Pick<
  SlackMessage,
  "channelId" | "text" | "threadTs" | "ts"
> {
  readonly teamId?: string;
  /** The author. eve gives the model `display_name`, `real_name`, and `email` when they are set. */
  readonly author?: Pick<SlackAuthor, "displayName" | "email" | "userId"> & {
    readonly fullName?: string;
  };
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
  readonly user?: string;
  /** Slack bot id of an app's message. */
  readonly botId?: string;
  /** Whether the agent's own Slack app posted the message. The model reads it as its own reply. */
  readonly isMe: boolean;
}

/** Earlier messages in the thread of an inbound message. */
export interface SlackModelThread {
  /** Messages before the inbound message, oldest first. */
  readonly messages: readonly SlackModelThreadMessage[];
  /** Profile fields of thread message authors, by Slack user id. */
  readonly users?: ReadonlyMap<string, SlackUserInfo>;
  /**
   * Whether the inbound message starts the thread's session. A new session starts from the
   * earlier messages as history. A message to an existing session carries them in a
   * `<slack_thread_context>` block before its own block.
   */
  readonly startsSession: boolean;
}

/** Input to {@link slackModelInput} for a new message. */
export interface SlackModelInputOptions {
  /** The inbound message. */
  readonly message: SlackModelMessage;
  /** Slack user id of the receiving app. */
  readonly botUserId?: string;
  /** Whether the message mentions the receiving app. */
  readonly isMentioned: boolean;
  /** The `guidance` from the message hook's result. */
  readonly guidance?: string;
  readonly edit?: undefined;
  /** Earlier thread messages, as the channel's `threadContext` option loads them. */
  readonly thread?: SlackModelThread;
  /** The `history` from the message hook's result. Replaces the history from {@link thread}. */
  readonly history?: readonly SessionHistoryMessage[];
}

/**
 * Input to {@link slackModelInput} for an edit. `message` holds the edited text. eve adds
 * neither thread context nor history to an edit.
 */
export interface SlackModelInputEditOptions extends Omit<
  SlackModelInputOptions,
  "edit" | "history" | "thread"
> {
  readonly edit: Pick<SlackMessageEdit, "editedTs" | "previousText">;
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
  const { message } = input;
  const context: SlackInboundContext = {
    botUserId: input.botUserId,
    channelId: message.channelId,
    displayName: message.author?.displayName,
    email: message.author?.email,
    fullName: message.author?.fullName,
    isMentioned: input.isMentioned,
    teamId: message.teamId,
    threadTs: message.threadTs,
    userId: message.author?.userId ?? "",
  };
  if (input.edit !== undefined) {
    return {
      message: formatSlackInboundMessageEdit(context, {
        editedTs: input.edit.editedTs,
        guidance: input.guidance,
        previousText: input.edit.previousText,
        text: message.text,
        ts: message.ts,
      }),
    };
  }

  const attributed = formatSlackInboundMessage(context, {
    guidance: input.guidance,
    text: message.text,
    ts: message.ts,
  });
  const priorMessages = input.thread?.messages ?? [];
  const users = input.thread?.users;
  const seedsHistory =
    priorMessages.length > 0 && input.history === undefined && input.thread?.startsSession === true;
  const threadContext = seedsHistory ? undefined : formatSlackThreadContext(priorMessages, users);
  const history =
    input.history ?? (seedsHistory ? slackThreadSessionHistory(priorMessages, users) : undefined);
  return {
    message: threadContext === undefined ? attributed : `${threadContext}\n\n${attributed}`,
    ...(history !== undefined && { history }),
  };
}
