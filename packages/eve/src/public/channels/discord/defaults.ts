import type { SessionAuthContext } from "#channel/types.js";

import { resolvedPromptLabel, responderName } from "#channel/resolved-prompt.js";
import {
  interaction as interactionOf,
  refusedAnswerOf,
  type Interaction,
  type RequestSettlement,
} from "#channel/interaction-prompts.js";
import { postedIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import { createLogger } from "#internal/logging.js";
import type { ResponseSettledData } from "#protocol/session-events/families/response.js";
import { responderOf } from "#protocol/session-projection/reader.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import {
  DISCORD_MESSAGE_CONTENT_MAX_LENGTH,
  DISCORD_NO_MENTIONS,
  splitDiscordMessageContent,
  type DiscordMessageBody,
} from "#public/channels/discord/api.js";
import {
  DISCORD_EPHEMERAL_MESSAGE_FLAG,
  type DiscordCommandInteraction,
  type DiscordInteractionBase,
  type DiscordUser,
} from "#public/channels/discord/inbound.js";
import type {
  DiscordGatewayMessage,
  DiscordMessageResult,
} from "#public/channels/discord/messages.js";
import { renderInteractionComponents } from "#public/channels/discord/hitl.js";
import {
  renderDiscordAuthorizationPrompt,
  renderDiscordAuthorizationStatus,
} from "#public/channels/discord/authorization.js";
import { hasDiscordEphemeralFlag } from "#public/channels/discord/responses.js";
import type {
  DiscordAnswerInteractionRef,
  DiscordChannelEvents,
  DiscordChannelInternalEvents,
  DiscordChannelState,
  DiscordCommandResult,
  DiscordContext,
  DiscordHandle,
  DiscordHitlPrompt,
  DiscordSettledHitlPrompt,
} from "#public/channels/discord/discordChannel.js";
import { parseJsonObject } from "#shared/json.js";

const log = createLogger("discord.defaults");
const MAX_SETTLED_HITL_PROMPTS = 20;
const FALLBACK_REFUSAL_NOTICE = "We couldn’t verify your response. Please try again.";

/**
 * Builds the default {@link SessionAuthContext} for the user behind a Discord
 * interaction (a command, button press, select, or modal submission):
 * authenticator `discord-interaction`, guild-scoped issuer/principalId when
 * invoked in a guild (else user-scoped), and `principalType` `service` for bot actors or
 * `user` otherwise. Copies the channel, interaction, user, guild, and
 * member-nick attributes. A message from the same person gets the same
 * principal from {@link defaultDiscordMessageAuth}.
 */
export function defaultDiscordAuth(interaction: DiscordInteractionBase): SessionAuthContext {
  const attributes: Record<string, string> = {
    channel_id: interaction.channelId,
    interaction_id: interaction.id,
  };
  if (interaction.member?.nick !== undefined) attributes.member_nick = interaction.member.nick;
  return discordUserAuth(interaction.user, interaction.guildId, attributes);
}

/**
 * Builds the default {@link SessionAuthContext} for the author of a Discord
 * message forwarded from the Gateway. The principal matches what
 * {@link defaultDiscordAuth} builds for the same person, so their button
 * presses answer approvals their messages asked for.
 */
export function defaultDiscordMessageAuth(message: DiscordGatewayMessage): SessionAuthContext {
  return discordUserAuth(message.author, message.guildId, {
    channel_id: message.channelId,
    message_id: message.id,
  });
}

function discordUserAuth(
  user: DiscordUser,
  guildId: string | undefined,
  attributes: Record<string, string>,
): SessionAuthContext {
  const allAttributes: Record<string, string> = {
    ...attributes,
    user_id: user.id,
    username: user.username,
  };
  if (guildId !== undefined) allAttributes.guild_id = guildId;
  return {
    attributes: allAttributes,
    authenticator: "discord-interaction",
    issuer: guildId ? `discord:${guildId}` : "discord",
    principalId: guildId ? `discord:${guildId}:${user.id}` : `discord:${user.id}`,
    principalType: user.isBot ? "service" : "user",
  };
}

export function defaultOnCommand(
  _ctx: DiscordContext,
  interaction: DiscordCommandInteraction,
): DiscordCommandResult {
  return { auth: defaultDiscordAuth(interaction) };
}

export function answerInteractionKey(
  interactionId: string,
  principalId: string | undefined,
): string {
  return `${interactionId}\0${principalId ?? ""}`;
}

export async function editDiscordResolvedPrompt(
  discord: Pick<DiscordHandle, "channelId" | "request">,
  prompt: Pick<DiscordHitlPrompt, "content" | "messageId">,
  label: string,
): Promise<void> {
  const content = `${prompt.content}\n\n${label}`.slice(0, DISCORD_MESSAGE_CONTENT_MAX_LENGTH);
  await editDiscordPromptMessage(discord, prompt.messageId, { components: [], content });
}

export async function editDiscordPromptMessage(
  discord: Pick<DiscordHandle, "channelId" | "request">,
  messageId: string,
  body: Pick<DiscordMessageBody, "components" | "content">,
): Promise<void> {
  const payload: Record<string, unknown> = {
    allowed_mentions: DISCORD_NO_MENTIONS,
    components: body.components ?? [],
  };
  if (body.content !== undefined) payload.content = body.content;
  const response = await discord.request(
    `/channels/${encodeURIComponent(discord.channelId)}/messages/${encodeURIComponent(messageId)}`,
    parseJsonObject(payload),
    { botAuth: true, method: "PATCH" },
  );
  if (!response.ok) {
    throw new Error(`Discord message edit failed with HTTP ${response.status}.`);
  }
}

async function editDiscordMessage(
  discord: Pick<DiscordHandle, "channelId" | "request">,
  messageId: string,
  content: string,
): Promise<void> {
  await editDiscordPromptMessage(discord, messageId, { components: [], content });
}

async function editDiscordWebhookPrompt(
  discord: Pick<DiscordHandle, "request">,
  target: {
    readonly applicationId: string;
    readonly interactionToken: string;
    readonly messageId: string;
  },
  body: Pick<DiscordMessageBody, "components" | "content">,
): Promise<void> {
  const messageTarget =
    target.messageId === "@original" ? "@original" : encodeURIComponent(target.messageId);
  const payload: Record<string, unknown> = {
    allowed_mentions: DISCORD_NO_MENTIONS,
    ...(body.components !== undefined && { components: body.components }),
    ...(body.content !== undefined && { content: body.content }),
  };
  const response = await discord.request(
    `/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(
      target.interactionToken,
    )}/messages/${messageTarget}`,
    parseJsonObject(payload),
    { method: "PATCH" },
  );
  if (!response.ok) {
    throw new Error(`Discord webhook message edit failed with HTTP ${response.status}.`);
  }
}

export async function deleteDiscordWebhookOriginal(
  discord: Pick<DiscordHandle, "request">,
  target: Pick<DiscordAnswerInteractionRef, "applicationId" | "token">,
): Promise<void> {
  const response = await discord.request(
    `/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(
      target.token,
    )}/messages/@original`,
    {},
    { method: "DELETE" },
  );
  if (!response.ok) {
    throw new Error(`Discord delete original response failed with HTTP ${response.status}.`);
  }
}

async function sendDiscordWebhookFollowup(
  discord: Pick<DiscordHandle, "request">,
  target: Pick<DiscordAnswerInteractionRef, "applicationId" | "token">,
  content: string,
): Promise<void> {
  const response = await discord.request(
    `/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(target.token)}`,
    {
      allowed_mentions: DISCORD_NO_MENTIONS,
      content,
      flags: DISCORD_EPHEMERAL_MESSAGE_FLAG,
    },
    { method: "POST" },
  );
  if (!response.ok) {
    throw new Error(`Discord followup message failed with HTTP ${response.status}.`);
  }
}

export function defaultOnMessage(
  _ctx: DiscordContext,
  message: DiscordGatewayMessage,
): DiscordMessageResult {
  return message.addressed ? { auth: defaultDiscordMessageAuth(message) } : null;
}

type DiscordEventChannel = Parameters<
  NonNullable<DiscordChannelEvents["interaction.opened"]>
>[1]["channel"];

export function signsInPrivately(state: DiscordChannelState): boolean {
  return state.channelType === 1;
}

function discordSignIns(channel: DiscordEventChannel): SignInSurface {
  const { discord } = channel;
  const post = async (content: string) => (await discord.post({ content })).id || undefined;
  return {
    private: signsInPrivately(channel.state),
    postChallenge: async (signIn) =>
      (await discord.post(renderDiscordAuthorizationPrompt(signIn))).id || undefined,
    post,
    postStatus: async (signIn) =>
      (await discord.post(renderDiscordAuthorizationStatus(signIn))).id || undefined,
    async edit(messageId, content) {
      try {
        await editDiscordMessage(discord, messageId, content);
      } catch (error) {
        log.warn("Discord sign-in status edit failed", { error });
      }
    },
    typing: () => discord.startTyping(),
    posted: postedIn(channel.state, "pendingSignIns"),
  };
}

export const defaultEvents: DiscordChannelInternalEvents = {
  ...surfaceEvents<DiscordEventChannel>({
    typing: (channel) => channel.discord.startTyping(),
    post: (channel, text) => channel.discord.post(text),
    restart: "command",
    requests: { show: postDiscordRequest, settle: editDiscordSettledRequest },
    signIns: discordSignIns,
  }),
  async "response.settled"({ data }, ctx) {
    await handleDiscordResponseSettled(ctx.channel, sessionTables(ctx.view), data);
  },
};

async function postDiscordRequest(
  channel: DiscordEventChannel,
  request: Interaction,
): Promise<void> {
  const content = splitDiscordMessageContent(request.request.prompt)[0] ?? request.request.prompt;
  const components = renderInteractionComponents(request);
  const sourceApplicationId = channel.state.applicationId ?? undefined;
  const sourceInteractionToken = channel.state.interactionToken ?? undefined;
  const sourceIsOriginalResponse =
    sourceInteractionToken !== undefined &&
    sourceApplicationId !== undefined &&
    channel.state.initialResponseSent !== true;
  const posted = await channel.discord.post({ components, content });
  if (components.length === 0 || !posted.id) return;
  const ephemeral =
    hasDiscordEphemeralFlag(posted.raw) ||
    (sourceInteractionToken !== undefined &&
      sourceApplicationId !== undefined &&
      channel.state.ephemeral === true);
  channel.state.hitlPrompts = {
    ...channel.state.hitlPrompts,
    [request.interactionId]: {
      content,
      messageId: posted.id,
      options: (request.request.options ?? []).map(({ id, label }) => ({ id, label })),
      ...(ephemeral && {
        ephemeral: true,
        sourceApplicationId,
        sourceInteractionToken,
        sourceIsOriginalResponse,
      }),
    },
  };
}

async function editDiscordSettledRequest(
  channel: DiscordEventChannel,
  settlement: RequestSettlement,
): Promise<void> {
  const { [settlement.interactionId]: prompt, ...rest } = channel.state.hitlPrompts ?? {};
  const { deciding, all } = takeAnswerInteractions(
    channel.state,
    settlement.interactionId,
    settlement.responder?.id,
  );
  if (prompt === undefined) return;
  channel.state.hitlPrompts = rest;
  const userId = responderName(channel.state.usersByPrincipal, settlement);
  const label = resolvedPromptLabel(
    settlement,
    prompt.options,
    userId === undefined ? undefined : `<@${userId}>`,
  );
  if (prompt.ephemeral === true) {
    rememberSettledPrompt(channel.state, settlement.interactionId, {
      content: prompt.content,
      ephemeral: true,
      label,
      messageId: prompt.messageId,
    });
    await settleEphemeralPrompt(channel, prompt, label, settlement.interactionId, deciding, all);
    return;
  }
  rememberSettledPrompt(channel.state, settlement.interactionId, {
    content: prompt.content,
    label,
    messageId: prompt.messageId,
  });
  try {
    await editDiscordResolvedPrompt(channel.discord, prompt, label);
  } catch (error) {
    log.warn("Discord answered prompt edit failed", { error, requestId: settlement.interactionId });
  }
}

async function settleEphemeralPrompt(
  channel: DiscordEventChannel,
  prompt: DiscordHitlPrompt,
  label: string,
  requestId: string,
  deciding: DiscordAnswerInteractionRef | undefined,
  all: readonly DiscordAnswerInteractionRef[],
): Promise<void> {
  const resolvedContent = `${prompt.content}\n\n${label}`.slice(
    0,
    DISCORD_MESSAGE_CONTENT_MAX_LENGTH,
  );
  let sourceEdited = false;
  if (prompt.sourceApplicationId !== undefined && prompt.sourceInteractionToken !== undefined) {
    try {
      await editDiscordWebhookPrompt(
        channel.discord,
        {
          applicationId: prompt.sourceApplicationId,
          interactionToken: prompt.sourceInteractionToken,
          messageId: prompt.sourceIsOriginalResponse === true ? "@original" : prompt.messageId,
        },
        { components: [], content: resolvedContent },
      );
      sourceEdited = true;
    } catch (error) {
      log.warn("Discord ephemeral source prompt edit failed", { error, requestId });
    }
  }
  if (sourceEdited) {
    for (const ref of all) {
      if (!ref.ephemeralPrompt) continue;
      try {
        await deleteDiscordWebhookOriginal(channel.discord, ref);
      } catch (error) {
        log.warn("Discord ephemeral pending response cleanup failed", { error, requestId });
      }
    }
    return;
  }
  const fallback = deciding ?? all.find((ref) => ref.ephemeralPrompt);
  if (fallback === undefined) return;
  try {
    await editDiscordWebhookPrompt(
      channel.discord,
      {
        applicationId: fallback.applicationId,
        interactionToken: fallback.token,
        messageId: "@original",
      },
      { components: [], content: resolvedContent },
    );
  } catch (error) {
    log.warn("Discord ephemeral fallback prompt edit failed", { error, requestId });
  }
}

async function handleDiscordResponseSettled(
  channel: DiscordEventChannel,
  view: SessionView,
  data: ResponseSettledData,
): Promise<void> {
  if (data.outcome === "applied") return;
  const response = view.responses[data.responseId];
  if (response === undefined) return;
  const { interactionId } = response;
  const responder = responderOf(view, data.responseId);
  const answerRef = takeSingleAnswerInteraction(channel.state, interactionId, responder?.id);
  const refused = refusedAnswerOf(view, data);
  if (refused !== undefined && answerRef !== undefined) {
    const notice = refused.reason || FALLBACK_REFUSAL_NOTICE;
    try {
      if (answerRef.ephemeralPrompt) {
        await editDiscordWebhookPrompt(
          channel.discord,
          {
            applicationId: answerRef.applicationId,
            interactionToken: answerRef.token,
            messageId: "@original",
          },
          { content: notice },
        );
      } else {
        await sendDiscordWebhookFollowup(channel.discord, answerRef, notice);
      }
    } catch (error) {
      log.warn("Discord refused responder notice failed", { error, requestId: interactionId });
    }
  }
  if (data.outcome !== "refused" && data.outcome !== "failed" && data.outcome !== "expired") {
    return;
  }
  const open = interactionOf(view, interactionId);
  const prompt = channel.state.hitlPrompts?.[interactionId];
  if (
    open === undefined ||
    open.status !== "open" ||
    prompt === undefined ||
    prompt.ephemeral === true ||
    hasOpenResponse(view, interactionId)
  ) {
    return;
  }
  const components = renderInteractionComponents(open);
  try {
    await editDiscordPromptMessage(channel.discord, prompt.messageId, {
      components,
      content: prompt.content,
    });
  } catch (error) {
    log.warn("Discord prompt control restore failed", { error, requestId: interactionId });
  }
}

function hasOpenResponse(view: SessionView, interactionId: string): boolean {
  return Object.values(view.responses).some(
    (entry) =>
      entry.interactionId === interactionId &&
      (entry.status === "submitted" || entry.status === "admitted"),
  );
}

function takeSingleAnswerInteraction(
  state: DiscordChannelState,
  interactionId: string,
  principalId: string | undefined,
): DiscordAnswerInteractionRef | undefined {
  const existing = state.answerInteractions;
  if (existing === undefined) return undefined;
  const key = answerInteractionKey(interactionId, principalId);
  const ref = existing[key];
  if (ref === undefined) return undefined;
  const { [key]: _removed, ...rest } = existing;
  state.answerInteractions = rest;
  return ref;
}

function takeAnswerInteractions(
  state: DiscordChannelState,
  interactionId: string,
  decidingPrincipalId: string | undefined,
): {
  readonly all: readonly DiscordAnswerInteractionRef[];
  readonly deciding: DiscordAnswerInteractionRef | undefined;
} {
  const existing = state.answerInteractions;
  if (existing === undefined) return { all: [], deciding: undefined };
  const prefix = `${interactionId}\0`;
  const decidingKey = answerInteractionKey(interactionId, decidingPrincipalId);
  const all: DiscordAnswerInteractionRef[] = [];
  let deciding: DiscordAnswerInteractionRef | undefined;
  const remaining: Record<string, DiscordAnswerInteractionRef> = {};
  for (const [key, ref] of Object.entries(existing)) {
    if (!key.startsWith(prefix)) {
      remaining[key] = ref;
      continue;
    }
    all.push(ref);
    if (key === decidingKey) deciding = ref;
  }
  state.answerInteractions = remaining;
  return { all, deciding };
}

function rememberSettledPrompt(
  state: DiscordChannelState,
  interactionId: string,
  settled: DiscordSettledHitlPrompt,
): void {
  const entries = Object.entries(state.settledHitlPrompts ?? {}).filter(
    ([id]) => id !== interactionId,
  );
  entries.push([interactionId, settled]);
  const trimmed =
    entries.length > MAX_SETTLED_HITL_PROMPTS
      ? entries.slice(entries.length - MAX_SETTLED_HITL_PROMPTS)
      : entries;
  state.settledHitlPrompts = Object.fromEntries(trimmed);
}
