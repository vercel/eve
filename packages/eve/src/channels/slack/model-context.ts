import { createContextTagNeutralizer } from "#channel/context-block.js";
import { mergeUploadPolicy, type UploadPolicyInput } from "#channel/upload-policy.js";
import type { SlackThreadMessage } from "#channels/slack/api.js";
import { buildSlackTurnMessage, selectSlackFileParts } from "#channels/slack/attachments.js";
import type {
  SlackAttachment,
  SlackAuthor,
  SlackMessage,
  SlackMessageEdit,
} from "#channels/slack/inbound.js";
import { slackMrkdwnToGfm } from "#channels/slack/mrkdwn.js";
import type { SlackUserInfo } from "#channels/slack/user-info.js";
import { diffLines } from "#shared/line-diff.js";
import type { MessageContent } from "#shared/message-content.js";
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
 * Input to {@link slackModelTurn}: a new message, or an edit when `edit` is set. The fields are
 * the parts of eve's Slack types that the model input uses, so a hook's {@link SlackMessage},
 * {@link SlackMessageEdit}, and the {@link SlackThreadMessage} list from `threadContext` fit as
 * they are, and so does a literal with only the fields a test needs.
 */
export type SlackModelTurnOptions = {
  /** The inbound message. For an edit, the message with the edited text. */
  readonly message: Pick<SlackMessage, "channelId" | "text" | "threadTs" | "ts"> &
    Partial<Pick<SlackMessage, "teamId">> & {
      /** The author. eve gives the model `display_name`, `real_name`, and `email` when they are set. */
      readonly author?:
        | (Pick<SlackAuthor, "userId"> &
            Partial<Pick<SlackAuthor, "displayName" | "email" | "fullName">>)
        | undefined;
      /**
       * Files attached to the message, each with the URL Slack gives it. The channel fills an
       * id-only file from `files.info` first; a file without a URL is left out.
       */
      readonly attachments?: readonly SlackAttachment[] | undefined;
    };
  /** Slack user id of the receiving app. */
  readonly botUserId?: string | undefined;
  /** Whether the message mentions the receiving app. */
  readonly isMentioned: boolean;
  /**
   * Whether Slack delivered the message as an `app_mention` event. Only then does the channel look
   * back in `thread.replies` for files.
   */
  readonly isAppMention?: boolean | undefined;
  /** The `guidance` from the message hook's result. */
  readonly guidance?: string | undefined;
  /** The channel's `uploadPolicy`, which decides which files go into `content`. */
  readonly uploadPolicy?: UploadPolicyInput | undefined;
} & (
  | {
      readonly edit?: undefined;
      /** Earlier thread messages, as the channel's `threadContext` option loads them. */
      readonly thread?:
        | {
            /** Messages before the inbound message, oldest first. */
            readonly messages: readonly (Pick<
              SlackThreadMessage,
              "isMe" | "text" | "threadTs" | "ts"
            > &
              Partial<Pick<SlackThreadMessage, "botId" | "user">>)[];
            /** Profile fields of thread message authors, by Slack user id. */
            readonly users?: ReadonlyMap<string, SlackUserInfo> | undefined;
            /**
             * Whether the inbound message starts the thread's session. Without a hook `history`,
             * a new session starts from the earlier messages as history. A message to an existing
             * session, or with a hook `history`, carries them in a `<slack_thread_context>` block
             * before its own block.
             */
            readonly startsSession: boolean;
            /**
             * Where the channel looks for files when an `app_mention` in a thread has none of its
             * own: the thread's messages as `conversations.replies` returns them, oldest first and
             * including the mention, each read with `parseSlackThreadMessage()` so its `raw` keeps
             * Slack's `files`. eve sends the files of the last 10 messages before the mention, back
             * to the previous mention of the app, skipping the app's own messages.
             */
            readonly replies?:
              | readonly Pick<SlackThreadMessage, "isMe" | "raw" | "text" | "ts">[]
              | undefined;
          }
        | undefined;
      /**
       * The `history` from the message hook's result. eve returns it as the history, and the
       * messages in `thread` go into a `<slack_thread_context>` block.
       */
      readonly history?: readonly SessionHistoryMessage[] | undefined;
    }
  | {
      /** The edit. eve adds no thread context, history, or files to an edit. */
      readonly edit: Pick<SlackMessageEdit, "editedTs"> &
        Partial<Pick<SlackMessageEdit, "previousText">>;
      readonly thread?: undefined;
      readonly history?: undefined;
    }
);

type SlackModelThreadMessage = NonNullable<SlackModelTurnOptions["thread"]>["messages"][number];

/** What eve's Slack channel gives the model for one inbound message. */
export interface SlackModelTurn {
  /** The turn's message text, ending with the `<slack_message>` or `<slack_message_edit>` block. */
  readonly message: string;
  /**
   * What the channel sends: `message`, followed by file parts for the files eve sends with it.
   * A file part's `data` is the file's Slack URL, which the channel downloads with its bot token.
   */
  readonly content: MessageContent;
  /** History the new session starts from. */
  readonly history?: readonly SessionHistoryMessage[];
}

/**
 * Builds the model input eve's Slack channel sends for one inbound message, without calling
 * Slack. The Slack channel builds every inbound message with this function, so a test or eval
 * can send an agent the same input over another channel.
 *
 * The result leaves out the hook's `context`, which the Slack channel sends beside the message.
 */
export function slackModelTurn(input: SlackModelTurnOptions): SlackModelTurn {
  if (input.edit !== undefined) {
    const message = formatSlackModelMessage(inboundEditModelMessage(input, input.edit));
    return { message, content: message };
  }
  const files = selectSlackFileParts({
    attachments: input.message.attachments ?? [],
    botUserId: input.botUserId,
    isAppMention: input.isAppMention ?? false,
    replies: input.thread?.replies ?? [],
    mention: input.message,
    policy: mergeUploadPolicy(input.uploadPolicy),
  });

  const attributed = formatSlackModelMessage(inboundModelMessage(input));
  const priorMessages = input.thread?.messages ?? [];
  const users = input.thread?.users;
  const seedsHistory =
    priorMessages.length > 0 && input.history === undefined && input.thread?.startsSession === true;
  if (seedsHistory) {
    return {
      message: attributed,
      content: buildSlackTurnMessage(attributed, files),
      history: threadSessionHistory(priorMessages, users),
    };
  }
  const message =
    priorMessages.length === 0
      ? attributed
      : `${formatThreadContext(priorMessages, users)}\n\n${attributed}`;
  const content = buildSlackTurnMessage(message, files);
  return input.history === undefined
    ? { message, content }
    : { message, content, history: input.history };
}

function inboundModelMessage(input: SlackModelTurnOptions): SlackModelMessageInput {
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
  input: SlackModelTurnOptions,
  edit: NonNullable<SlackModelTurnOptions["edit"]>,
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

export interface SlackPendingThreadContextMessage {
  readonly text: string;
  readonly ts: string;
}

export interface SlackThreadContextDeliveryState {
  lastDeliveredMessageTs?: string | null;
  pendingThreadContext?: readonly SlackPendingThreadContextMessage[] | null;
}

export function wrapSlackThreadContext(formattedMessages: readonly string[]): string | undefined {
  if (formattedMessages.length === 0) return undefined;

  return ["<slack_thread_context>", ...formattedMessages, "</slack_thread_context>"].join("\n");
}

function formatThreadContext(
  messages: readonly SlackModelThreadMessage[],
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): string {
  return wrapSlackThreadContext(
    messages.map((message) => formatSlackThreadMessage(message, users)),
  )!;
}

export function formatSlackThreadMessage(
  message: SlackModelThreadMessage,
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): string {
  return formatSlackModelMessage({
    content: slackMrkdwnToGfm(message.text),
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
  messages: readonly SlackModelThreadMessage[],
  users: ReadonlyMap<string, SlackUserInfo> | undefined,
): SessionHistoryMessage[] {
  return messages.flatMap((message): SessionHistoryMessage[] => {
    const markdown = slackMrkdwnToGfm(message.text);
    if (markdown.trim().length === 0) return [];
    if (message.isMe) return [{ id: message.ts, role: "assistant", text: markdown }];
    return [{ id: message.ts, role: "user", text: formatSlackThreadMessage(message, users) }];
  });
}
