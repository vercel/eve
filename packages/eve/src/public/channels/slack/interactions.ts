import {
  parseSlackWebhookBody,
  type SlackBlockActionsPayload,
  type SlackViewSubmissionPayload,
} from "#compiled/@chat-adapter/slack/webhook.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import { createLogger } from "#internal/logging.js";
import { asNonEmptyString, asRecord } from "#public/channels/shared/json.js";
import {
  buildSlackBinding,
  buildSlackWorkspaceHandle,
  callSlackApi,
  resolveSlackBotToken,
  slackCodeChannelContinuationToken,
  slackContinuationToken,
  slackSessionToken,
} from "#public/channels/slack/api.js";
import { buildSlackAuthContext } from "#public/channels/slack/auth.js";
import { isSlackCodeChannel } from "#public/channels/slack/code-channel.js";
import {
  answerLabelOf,
  buildFreeformModalView,
  decodeFreeformHitlActionId,
  decodeHitlResponse,
  HITL_FREEFORM_MODAL_ACTION_ID,
  HITL_FREEFORM_MODAL_BLOCK_ID,
  HITL_FREEFORM_MODAL_CALLBACK_ID,
  isFreeformAction,
  isHitlAction,
  settleFreeformCard,
  settleHitlCard,
  type HitlFreeformModalMetadata,
} from "#public/channels/slack/hitl.js";
import { readSlackTextObject } from "#public/channels/slack/inbound-content.js";
import {
  bindSlackSessionOperations,
  withSlackResponder,
} from "#public/channels/slack/session-operations.js";
import { dispatchSignInCancel } from "#public/channels/slack/sign-in-cancel.js";
import type {
  SlackAnswerContext,
  SlackAnswerResult,
  SlackAnswerSubmission,
  SlackChannelConfig,
  SlackChannelState,
  SlackInteractionAction,
  SlackInteractionContext,
  SlackInteractionUser,
  SlackSessionTarget,
  SlackShortcut,
} from "#public/channels/slack/slackChannel.js";
import {
  isSlackResponseError,
  type SlackTransportOptions,
} from "#public/channels/slack/transport.js";
import { parseAnswer } from "#shared/input.js";

const log = createLogger("slack.interactions");

export interface ParsedBlockActionsPayload {
  readonly actions: SlackInteractionAction[];
  readonly channelId: string;
  readonly ephemeral: boolean;
  readonly installationTeamId: string | undefined;
  readonly messageBlocks: readonly unknown[];
  readonly teamId: string | undefined;
  readonly threadTs: string;
}

export interface InteractionHandlerDeps {
  readonly api: SlackTransportOptions | undefined;
  readonly config: SlackChannelConfig;
  readonly onAnswers: NonNullable<SlackChannelConfig["onAnswers"]>;
}

export function parseBlockActionsPayload(
  body: Record<string, unknown> | SlackBlockActionsPayload,
): ParsedBlockActionsPayload | null {
  if (body.kind === "block_actions" && Array.isArray(body.actions)) {
    const shared = body as SlackBlockActionsPayload;
    if (!shared.channelId || !shared.threadTs) return null;
    return {
      actions: shared.actions.map((a) => ({
        actionId: a.actionId,
        blockId: a.blockId,
        label: a.label,
        messageTs: shared.messageTs,
        responseUrl: shared.responseUrl,
        selectedOptionValue: a.selectedOptionValue,
        triggerId: shared.triggerId,
        user: { id: a.user?.id ?? shared.userId, name: a.user?.name, username: a.user?.username },
        value: a.value,
      })),
      channelId: shared.channelId,
      ephemeral: asRecord(shared.raw.container)?.is_ephemeral === true,
      installationTeamId: readInstallationTeamId(shared.raw),
      messageBlocks: shared.messageBlocks ?? [],
      teamId: shared.user?.teamId ?? shared.teamId,
      threadTs: shared.threadTs,
    };
  }

  const raw = body as Record<string, unknown>;
  if (!Array.isArray(raw.actions)) return null;
  const channel = asNonEmptyString(asRecord(raw.channel)?.id);
  const message = asRecord(raw.message);
  const threadTs = asNonEmptyString(message?.thread_ts) ?? asNonEmptyString(message?.ts);
  if (!channel || !threadTs) return null;

  const userBlock = (raw.user ?? {}) as {
    id: string;
    name?: string;
    team_id?: string;
    username?: string;
  };
  const user: SlackInteractionUser = {
    id: userBlock.id,
    name: userBlock.name,
    username: userBlock.username,
  };
  return {
    actions: raw.actions.map((a: Record<string, unknown>) => {
      const sel = asRecord(a.selected_option);
      return {
        actionId: String(a.action_id ?? ""),
        blockId: a.block_id != null ? String(a.block_id) : undefined,
        label:
          asNonEmptyString(asRecord(sel?.text)?.text) ?? asNonEmptyString(asRecord(a.text)?.text),
        messageTs: asNonEmptyString(message?.ts),
        responseUrl: typeof raw.response_url === "string" ? raw.response_url : undefined,
        selectedOptionValue: typeof sel?.value === "string" ? sel.value : undefined,
        triggerId: typeof raw.trigger_id === "string" ? raw.trigger_id : undefined,
        user,
        value: a.value != null ? String(a.value) : undefined,
      };
    }),
    channelId: channel,
    ephemeral: asRecord(raw.container)?.is_ephemeral === true,
    installationTeamId: readInstallationTeamId(raw),
    messageBlocks: Array.isArray(message?.blocks) ? message.blocks : [],
    teamId: userBlock.team_id ?? asNonEmptyString(asRecord(raw.team)?.id),
    threadTs,
  };
}

export function parseShortcutPayload(raw: unknown): SlackShortcut | null {
  const rec = asRecord(raw);
  const type = rec?.type;
  if (!rec || (type !== "message_action" && type !== "shortcut")) return null;
  const callbackId = asNonEmptyString(rec.callback_id);
  const triggerId = asNonEmptyString(rec.trigger_id);
  const u = asRecord(rec.user);
  const userId = asNonEmptyString(u?.id);
  if (!callbackId || !triggerId || !userId) return null;
  const teamId = asNonEmptyString(u?.team_id) ?? asNonEmptyString(asRecord(rec.team)?.id);
  const user: SlackInteractionUser = {
    id: userId,
    name: asNonEmptyString(u?.name),
    username: asNonEmptyString(u?.username),
  };
  if (type === "shortcut") return { callbackId, teamId, triggerId, type, user };
  const channelId = asNonEmptyString(asRecord(rec.channel)?.id);
  const msg = asRecord(rec.message);
  const messageTs = asNonEmptyString(msg?.ts);
  if (!channelId || !msg || !messageTs) return null;
  return {
    callbackId,
    channelId,
    message: {
      text: typeof msg.text === "string" ? msg.text : "",
      threadTs: asNonEmptyString(msg.thread_ts),
      ts: messageTs,
      userId: asNonEmptyString(msg.user),
    },
    responseUrl: asNonEmptyString(rec.response_url),
    teamId,
    triggerId,
    type,
    user,
  };
}

export async function handleInteractionPost(
  rawBody: string,
  ctx: {
    from: ChannelFrom<SlackChannelState>;
    resolveSession: ChannelResolveSession;
    waitUntil: (task: Promise<unknown>) => void;
  },
  deps: InteractionHandlerDeps,
): Promise<Response> {
  const ack = new Response("ok", { status: 200 });
  let payload;
  try {
    payload = parseSlackWebhookBody(rawBody, { contentType: "application/x-www-form-urlencoded" });
  } catch {
    log.warn("failed to parse Slack interaction payload");
    return ack;
  }

  if (payload.kind === "view_submission") return handleViewSubmission(payload, ctx, deps);

  if (payload.kind === "slash_command") {
    const onSlashCommand = deps.config.onSlashCommand;
    if (!onSlashCommand) {
      log.warn("Slack slash command ignored because onSlashCommand is not configured", {
        command: payload.command,
      });
    } else {
      const cmd = {
        channelId: payload.channelId,
        channelName: payload.channelName,
        command: payload.command,
        enterpriseId: payload.enterpriseId,
        isEnterpriseInstall: payload.isEnterpriseInstall,
        responseUrl: payload.responseUrl,
        teamId: payload.teamId,
        text: payload.text,
        triggerId: payload.triggerId,
        user: { id: payload.userId, username: payload.userName },
      };
      runHook(
        () =>
          onSlashCommand(cmd, {
            slack: buildSlackWorkspaceHandle({
              api: deps.api,
              botToken: deps.config.credentials?.botToken,
              installationTeamId: cmd.teamId,
              teamId: cmd.teamId,
            }),
          }),
        ctx,
        "slash command handler failed",
      );
    }
    return new Response(null, { status: 200 });
  }

  if (payload.kind === "unsupported") {
    const shortcut = parseShortcutPayload(payload.raw);
    if (shortcut) {
      const onShortcut = deps.config.onShortcut;
      if (!onShortcut) {
        log.warn("Slack shortcut ignored because onShortcut is not configured", {
          type: shortcut.type,
        });
      } else {
        runHook(
          () =>
            onShortcut(shortcut, {
              slack: buildSlackWorkspaceHandle({
                api: deps.api,
                botToken: deps.config.credentials?.botToken,
                installationTeamId: readInstallationTeamId(payload.raw),
                teamId: shortcut.teamId,
              }),
            }),
          ctx,
          "shortcut handler failed",
        );
      }
      return new Response(null, { status: 200 });
    }
    log.warn("unsupported Slack interaction payload ignored", { type: payload.type });
    return ack;
  }

  if (payload.kind !== "block_actions") {
    log.warn("unsupported Slack interaction payload ignored", { type: payload.kind });
    return ack;
  }
  if (dispatchSignInCancel(payload.raw, ctx)) return ack;

  const interaction = parseBlockActionsPayload(payload);
  if (!interaction) return ack;

  const freeform = interaction.actions.find((a) => isFreeformAction(a.actionId));
  if (freeform) {
    await openFreeformModal(payload.raw, interaction, freeform, deps);
    return ack;
  }

  const hitlActions = interaction.actions.flatMap((action) => {
    const derived = decodeHitlResponse(action);
    return derived ? [{ action, derived }] : [];
  });
  if (hitlActions.length > 0) {
    const first = hitlActions[0]!;
    const target = first.derived.route ?? {
      channelId: interaction.channelId,
      threadTs: interaction.threadTs,
    };
    const submission: Extract<SlackAnswerSubmission, { type: "block_actions" }> = {
      actions: hitlActions.map((h) => h.action),
      answers: hitlActions.map((h) => h.derived.response),
      messageTs: first.action.messageTs,
      type: "block_actions",
      user: first.action.user,
    };
    ctx.waitUntil(
      submitAnswers({
        ctx,
        deps,
        ephemeral: interaction.ephemeral,
        ephemeralLabel: answerLabelOf(first.action) ?? "Answered",
        installationTeamId: interaction.installationTeamId,
        noticeChannelId: interaction.channelId,
        noticeThreadTs: interaction.threadTs,
        retireCard: (label) => settleHitlCard(interaction, deps, { label, text: label }),
        submission,
        target,
        teamId: interaction.teamId,
        token: slackSessionToken(target),
      }),
    );
  }

  const onInteraction = deps.config.onInteraction;
  if (onInteraction) {
    const custom = interaction.actions.filter((a) => !isHitlAction(a.actionId));
    if (custom.length > 0) {
      runHook(
        () => dispatchCustomInteractions(ctx, custom, deps, interaction, onInteraction),
        ctx,
        "custom interaction dispatch failed",
      );
    }
  }
  return ack;
}

async function submitAnswers(input: {
  readonly ctx: { from: ChannelFrom<SlackChannelState> };
  readonly deps: InteractionHandlerDeps;
  readonly ephemeral: boolean;
  readonly ephemeralLabel: string;
  readonly installationTeamId: string | undefined;
  readonly noticeChannelId: string;
  readonly noticeThreadTs: string;
  readonly retireCard: (label: string) => Promise<void>;
  readonly submission: SlackAnswerSubmission;
  readonly target: SlackSessionTarget;
  readonly teamId: string | null | undefined;
  readonly token: string;
}): Promise<void> {
  const result = await authorizeAnswer(input);
  if (!result) return;
  const response = await respondOrRetireInactivePrompt(
    () =>
      input.ctx.from(input.token).respond(input.submission.answers, {
        auth: result.auth,
        state: withSlackResponder(undefined, input.submission.user.id),
      }),
    { retirePrompt: input.retireCard },
    log,
  );
  if (response.outcome === "delivered" && input.ephemeral) {
    await input
      .retireCard(input.ephemeralLabel)
      .catch((error: unknown) =>
        log.warn("failed to show the answer on an ephemeral card", { error }),
      );
  }
  if (response.outcome === "inactive") {
    const { thread } = buildSlackBinding({
      api: input.deps.api,
      botToken: input.deps.config.credentials?.botToken,
      channelId: input.noticeChannelId,
      installationTeamId: input.installationTeamId,
      teamId: input.teamId ?? undefined,
      threadTs: input.noticeThreadTs,
    });
    await Promise.all([
      response.retirement,
      thread
        .postEphemeral(input.submission.user.id, INACTIVE_REQUEST_NOTICE)
        .catch((error: unknown) => log.error("inactive prompt notice failed", { error })),
    ]);
  }
}

async function authorizeAnswer(input: {
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId: string | null | undefined;
  readonly submission: SlackAnswerSubmission;
  readonly target: SlackSessionTarget;
  readonly teamId: string | null | undefined;
}): Promise<SlackAnswerResult> {
  const { channelId, codeChannel, threadTs = "" } = input.target;
  const defaultAuth = buildSlackAuthContext({
    channelId,
    installationTeamId: input.installationTeamId,
    teamId: input.teamId,
    threadTs,
    userId: input.submission.user.id,
    userName: input.submission.user.username ?? input.submission.user.name,
  });
  const { slack, thread } = buildSlackBinding({
    api: input.deps.api,
    botToken: input.deps.config.credentials?.botToken,
    channelId,
    codeChannel,
    installationTeamId: input.installationTeamId ?? undefined,
    teamId: input.teamId ?? undefined,
    threadTs,
  });
  try {
    return await input.deps.onAnswers(
      { defaultAuth, slack, thread } satisfies SlackAnswerContext,
      input.submission,
    );
  } catch (error) {
    log.error("HITL input response authorization failed", { error });
    return null;
  }
}

async function dispatchCustomInteractions(
  ctx: Parameters<typeof handleInteractionPost>[1],
  customActions: readonly SlackInteractionAction[],
  deps: InteractionHandlerDeps,
  interaction: ParsedBlockActionsPayload,
  onInteraction: NonNullable<SlackChannelConfig["onInteraction"]>,
): Promise<void> {
  const actionUser = customActions[0]!.user;
  const codeChannel =
    deps.config.codeChannels === true &&
    (await isSlackCodeChannel(
      interaction.channelId,
      buildSlackWorkspaceHandle({
        api: deps.api,
        botToken: deps.config.credentials?.botToken,
        installationTeamId: interaction.installationTeamId,
        teamId: interaction.teamId,
      }).request,
    ));
  const threadTs = codeChannel ? "" : interaction.threadTs;
  const replyThreadTs =
    codeChannel && interaction.threadTs !== customActions[0]!.messageTs
      ? interaction.threadTs
      : undefined;
  const { slack, thread } = buildSlackBinding({
    api: deps.api,
    botToken: deps.config.credentials?.botToken,
    channelId: interaction.channelId,
    codeChannel,
    installationTeamId: interaction.installationTeamId,
    replyThreadTs: () => replyThreadTs,
    teamId: interaction.teamId,
    threadTs,
  });
  const slackCtx: SlackInteractionContext = {
    ...bindSlackSessionOperations({
      address: codeChannel
        ? slackCodeChannelContinuationToken(interaction.channelId)
        : slackContinuationToken({ channelId: interaction.channelId, threadTs }),
      defaultAuth: buildSlackAuthContext({
        channelId: interaction.channelId,
        installationTeamId: interaction.installationTeamId,
        teamId: interaction.teamId,
        threadTs,
        userId: actionUser.id,
        userName: actionUser.username ?? actionUser.name,
      }),
      from: ctx.from,
      resolveSession: ctx.resolveSession,
      state: {
        channelId: interaction.channelId,
        installationTeamId: interaction.installationTeamId ?? null,
        teamId: interaction.teamId ?? null,
        threadTs: threadTs || null,
        triggeringUserId: actionUser.id,
        ...(codeChannel && { codeChannel: true, replyThreadTs: replyThreadTs ?? null }),
      },
    }),
    slack,
    thread,
  };
  await Promise.all(
    customActions.map((a) =>
      Promise.resolve()
        .then(() => onInteraction(a, slackCtx))
        .catch((error: unknown) => log.error("custom interaction handler failed", { error })),
    ),
  );
}

async function openFreeformModal(
  payload: Record<string, unknown>,
  interaction: ParsedBlockActionsPayload,
  freeformAction: SlackInteractionAction,
  deps: InteractionHandlerDeps,
): Promise<void> {
  const triggerId = asNonEmptyString(payload.trigger_id);
  const decoded = decodeFreeformHitlActionId(freeformAction.actionId);
  if (!triggerId || !decoded?.requestId || !freeformAction.messageTs) {
    log.warn("freeform button click missing required modal metadata");
    return;
  }
  const target = decoded.route ?? {
    channelId: interaction.channelId,
    threadTs: interaction.threadTs,
  };
  const metadata: HitlFreeformModalMetadata = {
    ...target,
    continuationToken: slackSessionToken(target),
    installationTeamId: interaction.installationTeamId,
    messageChannelId: interaction.channelId,
    messageThreadTs: interaction.threadTs,
    messageTs: freeformAction.messageTs,
    requestId: decoded.requestId,
    ...(interaction.ephemeral &&
      freeformAction.responseUrl && { responseUrl: freeformAction.responseUrl }),
  };
  const firstPrompt = interaction.messageBlocks.find(
    (b) =>
      asRecord(b)?.type !== "actions" &&
      ["section", "context", "divider", "image"].includes(String(asRecord(b)?.type)),
  );
  const promptText = readSlackTextObject(asRecord(firstPrompt)?.text) || undefined;
  const token = await resolveSlackBotToken(deps.config.credentials?.botToken, {
    teamId: interaction.installationTeamId,
  });
  try {
    await callSlackApi({
      api: deps.api,
      body: {
        trigger_id: triggerId,
        view: buildFreeformModalView({ metadata, prompt: promptText }),
      },
      botToken: token,
      operation: "views.open",
    });
  } catch (error) {
    if (!isSlackResponseError(error)) throw error;
    log.error("Slack views.open failed", { error });
  }
}

async function handleViewSubmission(
  payload: SlackViewSubmissionPayload,
  ctx: { from: ChannelFrom<SlackChannelState>; waitUntil: (task: Promise<unknown>) => void },
  deps: InteractionHandlerDeps,
): Promise<Response> {
  const ack = new Response(null, { status: 200 });
  if (payload.callbackId !== HITL_FREEFORM_MODAL_CALLBACK_ID) return ack;
  let metadata: HitlFreeformModalMetadata;
  try {
    metadata = JSON.parse(payload.privateMetadata ?? "") as HitlFreeformModalMetadata;
  } catch {
    log.warn("freeform view_submission carries invalid private_metadata");
    return ack;
  }
  const text =
    payload.values?.find(
      (v) =>
        v.blockId === HITL_FREEFORM_MODAL_BLOCK_ID && v.actionId === HITL_FREEFORM_MODAL_ACTION_ID,
    )?.value ?? "";
  if (
    !text ||
    !metadata.continuationToken ||
    !metadata.requestId ||
    !metadata.messageTs ||
    !metadata.channelId ||
    (metadata.codeChannel !== true && !metadata.threadTs)
  ) {
    return ack;
  }
  const installationTeamId = metadata.installationTeamId ?? readInstallationTeamId(payload.raw);
  const teamId = payload.user?.teamId ?? payload.teamId ?? null;
  const cardChannelId = metadata.messageChannelId ?? metadata.channelId;
  const submission: Extract<SlackAnswerSubmission, { type: "view_submission" }> = {
    answers: [parseAnswer({ interactionId: metadata.requestId, text })],
    messageTs: metadata.messageTs,
    type: "view_submission",
    user: { id: payload.userId, name: payload.user?.name, username: payload.user?.username },
  };
  ctx.waitUntil(
    submitAnswers({
      ctx,
      deps,
      ephemeral: metadata.responseUrl !== undefined,
      ephemeralLabel: text,
      installationTeamId,
      noticeChannelId: cardChannelId,
      noticeThreadTs: cardChannelId === metadata.channelId ? (metadata.threadTs ?? "") : "",
      retireCard: (label) =>
        settleFreeformCard({
          card: { label, text: label },
          channelId: cardChannelId,
          deps,
          installationTeamId,
          messageTs: metadata.messageTs,
          responseUrl: metadata.responseUrl,
          threadTs: metadata.messageThreadTs,
        }),
      submission,
      target: metadata,
      teamId,
      token: metadata.continuationToken,
    }),
  );
  return ack;
}

function readInstallationTeamId(value: unknown): string | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const view = asRecord(rec.view);
  return [
    view?.app_installed_team_id,
    rec.app_installed_team_id,
    asRecord(rec.team)?.id,
    asRecord(rec.user)?.team_id,
    view?.team_id,
  ].find((c): c is string => typeof c === "string" && c.length > 0);
}

function runHook(
  handler: () => void | Promise<void>,
  ctx: { readonly waitUntil: (task: Promise<unknown>) => void },
  failureMessage: string,
): void {
  ctx.waitUntil(
    Promise.resolve()
      .then(handler)
      .catch((error: unknown) => log.error(failureMessage, { error })),
  );
}
