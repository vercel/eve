import type { SlackThreadMessage } from "#public/channels/slack/api.js";
import type { SlackInboundContext } from "#public/channels/slack/inbound.js";
import { slackMrkdwnToGfm } from "#public/channels/slack/mrkdwn.js";
import type { SlackUserInfo } from "#public/channels/slack/user-info.js";
import { diffLines } from "#shared/line-diff.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

const BLOCK_TAG =
  /<(?=\s*\/?\s*(?:slack_message_edit|slack_message|slack_thread_context|sender|bot|thread|edit|diff|guidance|content)\b)/giu;
const neutralize = (v: string) => v.replace(BLOCK_TAG, "&lt;");
const oneLine = (v: string) => neutralize(v.replace(/[\r\n]+/gu, " "));

interface SlackModelMessageInput {
  readonly botUserId?: string;
  readonly channelId?: string;
  readonly content: string;
  readonly editLines?: readonly string[];
  readonly guidance?: string;
  readonly isMentioned?: boolean;
  readonly senderId?: string;
  readonly senderInfo?: SlackUserInfo;
  readonly senderType: "agent" | "bot" | "unknown" | "user";
  readonly teamId?: string;
  readonly threadTs: string;
  readonly ts: string;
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
    ...(botLines.length ? ["<bot>", ...botLines, "</bot>"] : []),
    "<thread>",
    ...(input.teamId ? [`team_id: ${input.teamId}`] : []),
    ...(input.channelId ? [`channel_id: ${input.channelId}`] : []),
    `thread_ts: ${input.threadTs}`,
    `message_ts: ${input.ts}`,
    "</thread>",
    ...(input.editLines ?? []),
    ...(guidance ? ["<guidance>", neutralize(guidance), "</guidance>"] : []),
    "<content>",
    neutralize(input.content),
    "</content>",
    `</${tag}>`,
  ].join("\n");
}

function inboundInput(
  context: SlackInboundContext,
  message: { readonly guidance?: string; readonly text: string; readonly ts: string },
): SlackModelMessageInput {
  return {
    botUserId: context.botUserId,
    channelId: context.channelId,
    content: slackModelContent(message.text),
    guidance: message.guidance,
    isMentioned: context.isMentioned,
    senderId: context.userId || undefined,
    senderInfo: {
      ...(context.displayName && { displayName: context.displayName }),
      ...(context.fullName && { realName: context.fullName }),
      ...(context.email && { email: context.email }),
    },
    senderType: context.userId ? "user" : "unknown",
    teamId: context.teamId,
    threadTs: context.threadTs,
    ts: message.ts,
  };
}

export function formatSlackInboundMessage(
  context: SlackInboundContext,
  message: { readonly guidance?: string; readonly text: string; readonly ts: string },
): string {
  return formatSlackModelMessage(inboundInput(context, message));
}

export function formatSlackInboundMessageEdit(
  context: SlackInboundContext,
  edit: {
    readonly editedTs: string;
    readonly guidance?: string;
    readonly previousText: string | undefined;
    readonly text: string;
    readonly ts: string;
  },
): string {
  const content = slackModelContent(edit.text);
  const diff =
    edit.previousText === undefined
      ? undefined
      : diffLines(slackModelContent(edit.previousText).split("\n"), content.split("\n"))
          ?.flatMap(({ kind, text }) => (kind ? [`${kind === "added" ? "+" : "-"}${text}`] : []))
          .join("\n");
  const reason =
    edit.previousText === undefined
      ? "unavailable, Slack did not include the text before the edit"
      : "omitted, the message is too long to compare";
  return formatSlackModelMessage({
    ...inboundInput(context, edit),
    content,
    editLines: [
      "<edit>",
      `edited_ts: ${edit.editedTs}`,
      ...(diff === undefined ? [`diff: ${reason}`] : []),
      "</edit>",
      ...(diff === undefined ? [] : ["<diff>", neutralize(diff), "</diff>"]),
    ],
  });
}

function slackModelContent(input: string): string {
  const mentions: string[] = [];
  let prefix = "\uE000eve_slack_user_mention_";
  while (input.includes(prefix)) prefix += "_";
  let md = slackMrkdwnToGfm(
    input.replace(/<@[A-Z0-9_]+(?:\|[^>\r\n]+)?>/giu, (m) => {
      mentions.push(m);
      return `${prefix}${mentions.length - 1}\uE001`;
    }),
  );
  mentions.forEach((m, i) => {
    md = md.replaceAll(`${prefix}${i}\uE001`, m);
  });
  return md;
}

function formatThreadMsg(
  message: SlackThreadMessage,
  users?: ReadonlyMap<string, SlackUserInfo>,
): string {
  return formatSlackModelMessage({
    content: message.markdown,
    senderId: message.user ?? message.botId,
    senderInfo: message.user ? users?.get(message.user) : undefined,
    senderType: message.isMe ? "agent" : message.botId ? "bot" : message.user ? "user" : "unknown",
    threadTs: message.threadTs,
    ts: message.ts,
  });
}

export function formatSlackThreadContext(
  messages: readonly SlackThreadMessage[],
  users?: ReadonlyMap<string, SlackUserInfo>,
): string | undefined {
  if (messages.length === 0) return undefined;
  return [
    "<slack_thread_context>",
    ...messages.map((m) => formatThreadMsg(m, users)),
    "</slack_thread_context>",
  ].join("\n");
}

export function slackThreadSessionHistory(
  messages: readonly SlackThreadMessage[],
  users?: ReadonlyMap<string, SlackUserInfo>,
): SessionHistoryMessage[] {
  return messages.flatMap((m): SessionHistoryMessage[] =>
    !m.markdown.trim()
      ? []
      : m.isMe
        ? [{ id: m.ts, role: "assistant", text: m.markdown }]
        : [{ id: m.ts, role: "user", text: formatThreadMsg(m, users) }],
  );
}
