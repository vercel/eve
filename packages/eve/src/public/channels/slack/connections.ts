import { displayProperName } from "#protocol/session-projection/display-name.js";
import type { InteractionOutcome } from "#protocol/session-events/families/interaction.js";
import { signInEnding } from "#protocol/session-projection/reader.js";
import { truncatePlainText } from "#public/channels/slack/limits.js";
import {
  SIGN_IN_CANCEL_ACTION_ID,
  type SignInCancelTarget,
} from "#public/channels/slack/sign-in-cancel.js";

export type { InteractionOutcome };

export function formatConnectionDisplayName(connectionName: string): string {
  return displayProperName(connectionName);
}

export function buildAuthRequiredPublicText(input: {
  readonly displayName: string;
  readonly recipientUserId: string | null;
}): string {
  return input.recipientUserId === null
    ? `${input.displayName} needs to be connected to continue, but the sign-in link couldn't be sent privately.`
    : `Paused: waiting for <@${input.recipientUserId}> to connect ${input.displayName}…`;
}

export function buildAuthCompletedText(input: {
  readonly displayName: string;
  readonly outcome: InteractionOutcome;
  readonly reason?: string;
}): string {
  if (input.outcome === "accepted") return `:white_check_mark: ${input.displayName} connected`;
  const ending = signInEnding(input.outcome);
  if (input.outcome === "declined" || ending === "cancelled")
    return `${input.displayName} sign-in cancelled`;
  return `:x: ${input.displayName} authorization ${ending}${input.reason !== undefined ? ` (${input.reason})` : ""}`;
}

interface AuthEphemeralPrompt {
  readonly displayName: string;
  readonly instructions?: string;
  readonly requestedInChannelId?: string;
  readonly url?: string;
  readonly userCode?: string;
}

export function buildAuthEphemeralBlocks(
  input: AuthEphemeralPrompt & { readonly cancel?: SignInCancelTarget },
): unknown[] {
  const origin = input.requestedInChannelId
    ? `This is for your request in <#${input.requestedInChannelId}>.`
    : "";
  const intro =
    input.cancel === undefined
      ? `*Connect ${input.displayName}*\nTo continue, I need access to your ${input.displayName} account.${origin ? ` ${origin}` : ""}`
      : `*Connect ${input.displayName}*${origin ? `\n${origin}` : ""}`;
  const buttons = [
    ...(input.url
      ? [
          {
            style: "primary",
            text: { text: truncatePlainText(`Connect ${input.displayName}`), type: "plain_text" },
            type: "button",
            url: input.url,
          },
        ]
      : []),
    ...(input.cancel
      ? [
          {
            action_id: SIGN_IN_CANCEL_ACTION_ID,
            text: { text: "Cancel", type: "plain_text" },
            type: "button",
            value: JSON.stringify(input.cancel),
          },
        ]
      : []),
  ];
  return [
    {
      text: {
        text: input.instructions ? `${intro}\n\n${input.instructions}` : intro,
        type: "mrkdwn",
      },
      type: "section",
    },
    ...(buttons.length ? [{ elements: buttons, type: "actions" }] : []),
    ...(input.userCode
      ? [
          {
            elements: [
              {
                text: `If ${input.displayName} asks for a confirmation code, enter \`${input.userCode}\`.`,
                type: "mrkdwn",
              },
            ],
            type: "context",
          },
        ]
      : []),
  ];
}

export function buildAuthEphemeralText(input: AuthEphemeralPrompt): string {
  return [
    input.url
      ? `Connect your ${input.displayName} account to continue: ${input.url}`
      : `Connect your ${input.displayName} account to continue.`,
    ...(input.instructions ? [input.instructions] : []),
    ...(input.userCode ? [`If asked for a confirmation code, enter ${input.userCode}.`] : []),
  ].join(" ");
}
