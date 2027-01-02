import {
  parseSlackWebhookBody,
  type SlackBlockActionsPayload,
  type SlackViewSubmissionPayload,
} from "@chat-adapter/slack/webhook";

import { applyResolvedSessionKey } from "#channel/continuation-token.js";
import { createLogger } from "#context/logging.js";
import { isSlackResponseError, type SlackTransportOptions } from "#channels/slack/transport.js";
import {
  buildSlackBinding,
  buildSlackWorkspaceHandle,
  callSlackApi,
  resolveSlackBotToken,
  slackCodeChannelContinuationToken,
  slackContinuationToken,
  slackSessionToken,
} from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import { isSlackCodeChannel } from "#channels/slack/code-channel.js";
import { dispatchSignInCancel } from "#channels/slack/sign-in-cancel.js";
import {
  answerLabelOf,
  buildFreeformModalView,
  decodeFreeformHitlActionId,
  decodeHitlActionId,
  decodeHitlResponse,
  HITL_FREEFORM_MODAL_ACTION_ID,
  HITL_FREEFORM_MODAL_BLOCK_ID,
  HITL_FREEFORM_MODAL_CALLBACK_ID,
  isFreeformAction,
  isHitlAction,
  settledApprovalLabel,
  type HitlFreeformModalMetadata,
  type SlackHitlRoute,
} from "#channels/slack/hitl.js";
import { readSlackTextObject } from "#channels/slack/inbound-content.js";
import { settleFreeformCard, settleHitlCard } from "#channels/slack/interaction-cards.js";
import { authorizeAnswer } from "#channels/slack/answers.js";
import { isSessionLimitContinuationRequestId } from "#kernel/admission.js";
import type {
  SlackChannelConfig,
  SlackChannelState,
  SlackAnswerSubmission,
  SlackInteractionAction,
  SlackInteractionContext,
  SlackInteractionUser,
  SlackShortcut,
  SlackShortcutContext,
} from "#channels/slack/types.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import {
  bindSlackSessionOperations,
  withSlackResponder,
} from "#channels/slack/session-operations.js";
import { dispatchSlashCommand } from "#channels/slack/slash-command.js";
import { dispatchViewClose, dispatchViewSubmit } from "#channels/slack/views.js";
import { parseAnswer } from "#shared/input.js";

const log = createLogger("slack.interactions");

interface ParsedBlockActionsPayload {
  readonly actions: SlackInteractionAction[];
  readonly appId: string | undefined;
  readonly channelId: string;
  readonly installationTeamId: string | undefined;
  readonly threadTs: string;
  readonly teamId: string | undefined;
  readonly messageBlocks: readonly unknown[];
  readonly ephemeral: boolean;
}

export function parseBlockActionsPayload(
  body: Record<string, unknown> | SlackBlockActionsPayload,
): ParsedBlockActionsPayload | null {
  if (isSharedBlockActionsPayload(body)) {
    return parseSharedBlockActionsPayload(body);
  }

  const rawBody = body as Record<string, unknown>;
  const actions = rawBody.actions;
  if (!Array.isArray(actions)) return null;

  const container = isObjectRecord(rawBody.container) ? rawBody.container : undefined;
  const channel =
    readOptionalString((rawBody.channel as { id?: unknown } | undefined)?.id) ??
    readOptionalString(container?.channel_id);
  const message = isObjectRecord(rawBody.message)
    ? (rawBody.message as { ts?: unknown; thread_ts?: unknown; blocks?: unknown[] })
    : undefined;
  const messageTs = readOptionalString(message?.ts) ?? readOptionalString(container?.message_ts);
  const threadTs =
    readOptionalString(message?.thread_ts) ?? readOptionalString(container?.thread_ts) ?? messageTs;
  if (!channel || !threadTs) return null;

  const team = isObjectRecord(rawBody.team) ? (rawBody.team as { id?: unknown }) : undefined;
  const userBlock = isObjectRecord(rawBody.user)
    ? (rawBody.user as {
        id?: unknown;
        team_id?: unknown;
        username?: unknown;
        name?: unknown;
      })
    : undefined;
  const userId = readRequiredString(userBlock?.id);
  if (userId === null) return null;
  const teamId = readOptionalString(userBlock?.team_id) ?? readOptionalString(team?.id);
  const user: SlackInteractionUser = {
    id: userId,
    username: readOptionalString(userBlock?.username),
    name: readOptionalString(userBlock?.name),
  };

  const messageBlocks = Array.isArray(message?.blocks) ? message.blocks : [];

  return {
    actions: actions.map((a: Record<string, unknown>) => ({
      actionId: String(a.action_id ?? ""),
      value: a.value != null ? String(a.value) : undefined,
      blockId: a.block_id != null ? String(a.block_id) : undefined,
      selectedOptionValue: extractSelectedOptionValue(a),
      messageTs,
      triggerId: typeof rawBody.trigger_id === "string" ? rawBody.trigger_id : undefined,
      label: extractActionLabel(a),
      responseUrl: typeof rawBody.response_url === "string" ? rawBody.response_url : undefined,
      user,
    })),
    appId: readOptionalString(rawBody.api_app_id),
    channelId: channel,
    ephemeral: isEphemeralClick(rawBody),
    installationTeamId: readInstallationTeamId(rawBody),
    threadTs,
    teamId,
    messageBlocks,
  };
}

function isEphemeralClick(raw: Record<string, unknown>): boolean {
  return isObjectRecord(raw.container) && raw.container.is_ephemeral === true;
}

function isSharedBlockActionsPayload(
  body: Record<string, unknown> | SlackBlockActionsPayload,
): body is SlackBlockActionsPayload {
  return body.kind === "block_actions" && Array.isArray(body.actions);
}

function parseSharedBlockActionsPayload(
  body: SlackBlockActionsPayload,
): ParsedBlockActionsPayload | null {
  if (!body.channelId || !body.threadTs) return null;

  return {
    actions: body.actions.map((action) => ({
      actionId: action.actionId,
      value: action.value,
      blockId: action.blockId,
      selectedOptionValue: action.selectedOptionValue,
      messageTs: body.messageTs,
      triggerId: body.triggerId,
      label: action.label,
      responseUrl: body.responseUrl,
      user: {
        id: action.user?.id ?? body.userId,
        username: action.user?.username,
        name: action.user?.name,
      },
    })),
    appId: readOptionalString(body.raw.api_app_id),
    channelId: body.channelId,
    ephemeral: isEphemeralClick(body.raw),
    installationTeamId: readInstallationTeamId(body.raw),
    threadTs: body.threadTs,
    teamId: body.user?.teamId ?? body.teamId,
    messageBlocks: body.messageBlocks ?? [],
  };
}

function extractSelectedOptionValue(action: Record<string, unknown>): string | undefined {
  const selected = action.selected_option as { value?: unknown } | undefined;
  return typeof selected?.value === "string" ? selected.value : undefined;
}

function extractActionLabel(action: Record<string, unknown>): string | undefined {
  const selected = action.selected_option as { text?: { text?: unknown } } | undefined;
  const fromSelected = selected?.text?.text;
  if (typeof fromSelected === "string" && fromSelected.length > 0) return fromSelected;
  const buttonText = (action.text as { text?: unknown } | undefined)?.text;
  if (typeof buttonText === "string" && buttonText.length > 0) return buttonText;
  return undefined;
}

function findPromptBlocks(blocks: readonly unknown[]): unknown[] {
  const promptBlocks: unknown[] = [];
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) {
      continue;
    }
    const type = (block as { type?: unknown }).type;
    if (type === "actions") {
      break;
    }
    if (type === "section" || type === "context" || type === "divider" || type === "image") {
      promptBlocks.push(block);
    }
  }
  return promptBlocks;
}

export function readPromptTextFromBlocks(blocks: readonly unknown[]): string | undefined {
  const prompt = findPromptBlocks(blocks)[0] as { text?: unknown } | undefined;
  const text = readSlackTextObject(prompt?.text);
  return text.length > 0 ? text : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readInstallationTeamId(value: unknown): string | undefined {
  if (!isObjectRecord(value)) return undefined;
  const view = isObjectRecord(value.view) ? value.view : undefined;
  const team = isObjectRecord(value.team) ? value.team : undefined;
  const user = isObjectRecord(value.user) ? value.user : undefined;
  const candidates = [
    view?.app_installed_team_id,
    value.app_installed_team_id,
    team?.id,
    user?.team_id,
    view?.team_id,
  ];
  return candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
}

export interface InteractionHandlerDeps {
  readonly api: SlackTransportOptions | undefined;
  readonly config: SlackChannelConfig;
  readonly onAnswers: NonNullable<SlackChannelConfig["onAnswers"]>;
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
    payload = parseSlackWebhookBody(rawBody, {
      contentType: "application/x-www-form-urlencoded",
    });
  } catch {
    log.warn("failed to parse Slack interaction payload");
    return ack;
  }

  const rawRecord = isObjectRecord(payload.raw) ? payload.raw : undefined;
  const appId = readOptionalString(rawRecord?.api_app_id);

  if (payload.kind === "view_submission") {
    return payload.callbackId === HITL_FREEFORM_MODAL_CALLBACK_ID
      ? handleViewSubmission(payload, ctx, deps)
      : dispatchViewSubmit(payload, {
          ...(appId !== undefined && { appId }),
          deps,
          installationTeamId: readInstallationTeamId(payload.raw),
          waitUntil: ctx.waitUntil,
        });
  }

  if (payload.kind === "view_closed") {
    if (payload.view.callback_id !== HITL_FREEFORM_MODAL_CALLBACK_ID) {
      dispatchViewClose(payload, {
        ...(appId !== undefined && { appId }),
        deps,
        installationTeamId: readInstallationTeamId(payload.raw),
        waitUntil: ctx.waitUntil,
      });
    }
    return new Response(null, { status: 200 });
  }

  if (payload.kind === "slash_command") {
    dispatchSlashCommand(payload, ctx, deps, appId);
    return new Response(null, { status: 200 });
  }

  if (payload.kind === "unsupported") {
    const shortcut = parseShortcutPayload(payload.raw);
    if (shortcut !== null) {
      dispatchShortcut(shortcut, readInstallationTeamId(payload.raw), ctx, deps, appId);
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

  const freeformAction = interaction.actions.find((a) => isFreeformAction(a.actionId));
  if (freeformAction) {
    await openFreeformModal({ payload: payload.raw, interaction, freeformAction, deps });
    return ack;
  }

  const hitlActions = interaction.actions.flatMap((action) => {
    const derived = decodeHitlResponse(action);
    return derived === null ? [] : [{ action, derived }];
  });

  if (hitlActions.length > 0) {
    const user = hitlActions[0]!.action.user;
    const route = hitlActions[0]!.derived.route;
    ctx.waitUntil(
      dispatchBlockAnswers({
        ctx,
        deps,
        interaction,
        route,
        submission: {
          type: "block_actions",
          actions: hitlActions.map(({ action }) => action),
          answers: hitlActions.map(({ derived }) => derived.response),
          messageTs: hitlActions[0]!.action.messageTs,
          user,
        },
      }),
    );
  }

  const onInteraction = deps.config.onInteraction;
  if (onInteraction) {
    const customActions = interaction.actions.filter((a) => !isHitlAction(a.actionId));
    if (customActions.length > 0) {
      ctx.waitUntil(
        dispatchCustomInteractions({ ctx, customActions, deps, interaction, onInteraction }).catch(
          (error: unknown) => {
            log.error("custom interaction dispatch failed", { error });
          },
        ),
      );
    }
  }

  return ack;
}

async function dispatchCustomInteractions(input: {
  readonly ctx: Parameters<typeof handleInteractionPost>[1];
  readonly customActions: readonly SlackInteractionAction[];
  readonly deps: InteractionHandlerDeps;
  readonly interaction: ParsedBlockActionsPayload;
  readonly onInteraction: NonNullable<SlackChannelConfig["onInteraction"]>;
}): Promise<void> {
  const { ctx, customActions, deps, interaction, onInteraction } = input;
  const actionUser = customActions[0]!.user;
  const codeChannel =
    deps.config.codeChannels === true &&
    (await isSlackCodeChannel(
      interaction.channelId,
      buildSlackWorkspaceHandle({
        api: deps.api,
        ...(interaction.appId !== undefined && { appId: interaction.appId }),
        botToken: deps.config.credentials?.botToken,
        installationTeamId: interaction.installationTeamId,
        teamId: interaction.teamId,
      }).request,
      {
        appId: interaction.appId,
        teamId: interaction.installationTeamId ?? interaction.teamId,
      },
    ));
  const threadTs = codeChannel ? "" : interaction.threadTs;
  const replyThreadTs =
    codeChannel && interaction.threadTs !== customActions[0]!.messageTs
      ? interaction.threadTs
      : undefined;
  const { thread, slack } = buildSlackBinding({
    api: deps.api,
    ...(interaction.appId !== undefined && { appId: interaction.appId }),
    botToken: deps.config.credentials?.botToken,
    channelId: interaction.channelId,
    threadTs,
    codeChannel,
    replyThreadTs: () => replyThreadTs,
    installationTeamId: interaction.installationTeamId,
    teamId: interaction.teamId,
  });
  const defaultKey = codeChannel
    ? slackCodeChannelContinuationToken(interaction.channelId)
    : slackContinuationToken({ channelId: interaction.channelId, threadTs });
  const address = applyResolvedSessionKey(
    deps.config.sessionKey === undefined
      ? undefined
      : await deps.config.sessionKey({
          appId: interaction.appId,
          channelId: interaction.channelId,
          codeChannel,
          defaultKey,
          installationTeamId: interaction.installationTeamId,
          source: "interaction",
          teamId: interaction.teamId,
          threadTs,
          userId: actionUser.id,
        }),
    defaultKey,
  );
  const slackCtx: SlackInteractionContext = {
    ...bindSlackSessionOperations({
      address,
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
        appId: interaction.appId ?? null,
        channelId: interaction.channelId,
        installationTeamId: interaction.installationTeamId ?? null,
        teamId: interaction.teamId ?? null,
        threadTs: threadTs || null,
        triggeringUserId: actionUser.id,
        ...(codeChannel && { codeChannel: true, replyThreadTs: replyThreadTs ?? null }),
      },
    }),
    thread,
    slack,
  };
  await Promise.all(
    customActions.map((action) =>
      Promise.resolve()
        .then(() => onInteraction(action, slackCtx))
        .catch((error: unknown) => {
          log.error("custom interaction handler failed", { error });
        }),
    ),
  );
}

export function parseShortcutPayload(raw: unknown): SlackShortcut | null {
  if (!isObjectRecord(raw)) return null;
  const type = raw.type;
  if (type !== "message_action" && type !== "shortcut") return null;

  const callbackId = readRequiredString(raw.callback_id);
  const triggerId = readRequiredString(raw.trigger_id);
  const userBlock = isObjectRecord(raw.user) ? raw.user : undefined;
  const userId = readRequiredString(userBlock?.id);
  if (callbackId === null || triggerId === null || userId === null) return null;

  const teamBlock = isObjectRecord(raw.team) ? raw.team : undefined;
  const teamId = readOptionalString(userBlock?.team_id) ?? readOptionalString(teamBlock?.id);
  const user: SlackInteractionUser = {
    id: userId,
    username: readOptionalString(userBlock?.username),
    name: readOptionalString(userBlock?.name),
  };

  if (type === "shortcut") {
    return { type, callbackId, triggerId, user, teamId };
  }

  const channelBlock = isObjectRecord(raw.channel) ? raw.channel : undefined;
  const messageBlock = isObjectRecord(raw.message) ? raw.message : undefined;
  const channelId = readRequiredString(channelBlock?.id);
  const messageTs = readRequiredString(messageBlock?.ts);
  if (channelId === null || messageTs === null || messageBlock === undefined) return null;

  return {
    type,
    callbackId,
    triggerId,
    user,
    teamId,
    channelId,
    message: {
      text: typeof messageBlock.text === "string" ? messageBlock.text : "",
      ts: messageTs,
      threadTs: readOptionalString(messageBlock.thread_ts),
      userId: readOptionalString(messageBlock.user),
    },
    responseUrl: readOptionalString(raw.response_url),
  };
}

function readRequiredString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function dispatchShortcut(
  shortcut: SlackShortcut,
  installationTeamId: string | undefined,
  ctx: { readonly waitUntil: (task: Promise<unknown>) => void },
  deps: InteractionHandlerDeps,
  appId?: string,
): void {
  const onShortcut = deps.config.onShortcut;
  if (onShortcut === undefined) {
    log.warn("Slack shortcut ignored because onShortcut is not configured", {
      type: shortcut.type,
    });
    return;
  }

  const shortcutCtx: SlackShortcutContext = {
    slack: buildSlackWorkspaceHandle({
      api: deps.api,
      ...(appId !== undefined && { appId }),
      botToken: deps.config.credentials?.botToken,
      installationTeamId,
      teamId: shortcut.teamId,
    }),
  };
  dispatchInteractionHook(() => onShortcut(shortcut, shortcutCtx), ctx, "shortcut handler failed");
}

function dispatchInteractionHook(
  handler: () => void | Promise<void>,
  ctx: { readonly waitUntil: (task: Promise<unknown>) => void },
  failureMessage: string,
): void {
  ctx.waitUntil(
    Promise.resolve()
      .then(handler)
      .catch((error: unknown) => {
        log.error(failureMessage, { error });
      }),
  );
}

async function dispatchBlockAnswers(input: {
  readonly ctx: {
    from: ChannelFrom<SlackChannelState>;
  };
  readonly deps: InteractionHandlerDeps;
  readonly interaction: ParsedBlockActionsPayload;
  readonly route?: SlackHitlRoute;
  readonly submission: Extract<SlackAnswerSubmission, { type: "block_actions" }>;
}): Promise<void> {
  const target = input.route ?? {
    channelId: input.interaction.channelId,
    threadTs: input.interaction.threadTs,
  };
  const result = await authorizeAnswer({
    ...(input.interaction.appId !== undefined && { appId: input.interaction.appId }),
    deps: input.deps,
    installationTeamId: input.interaction.installationTeamId,
    submission: input.submission,
    target,
    teamId: input.interaction.teamId,
  });
  if (result === null) return;

  const response = await respondOrRetireInactivePrompt(
    () =>
      input.ctx.from(slackSessionToken(target)).respond(input.submission.answers, {
        auth: result.auth,
        state: withSlackResponder(undefined, input.submission.user.id),
      }),
    {
      retirePrompt: (label) =>
        settleHitlCard(input.interaction, input.deps, { label, text: label }),
    },
    log,
  );
  if (response.outcome === "delivered" && input.interaction.ephemeral) {
    const [action] = input.submission.actions;
    const rawLabel = action && answerLabelOf(action);
    const decoded = action ? decodeHitlActionId(action.actionId) : null;
    const isApproval =
      decoded !== null &&
      (decoded.kind === "tool-approval" || isSessionLimitContinuationRequestId(decoded.requestId));
    const label =
      (isApproval ? settledApprovalLabel(action?.value, rawLabel) : rawLabel) ?? "Answered";
    await settleHitlCard(input.interaction, input.deps, { label, text: label }).catch(
      (error: unknown) => log.warn("failed to show the answer on an ephemeral card", { error }),
    );
  }
  if (response.outcome === "inactive") {
    await Promise.all([
      response.retirement,
      postEphemeralNotice({
        ...(input.interaction.appId !== undefined && { appId: input.interaction.appId }),
        channelId: input.interaction.channelId,
        deps: input.deps,
        installationTeamId: input.interaction.installationTeamId,
        teamId: input.interaction.teamId,
        threadTs: input.interaction.threadTs,
        userId: input.submission.user.id,
      }),
    ]);
  }
}

async function postEphemeralNotice(input: {
  readonly appId?: string;
  readonly channelId: string;
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId: string | undefined;
  readonly teamId: string | undefined;
  readonly threadTs: string;
  readonly userId: string;
}): Promise<void> {
  const { thread } = buildSlackBinding({
    api: input.deps.api,
    ...(input.appId !== undefined && { appId: input.appId }),
    botToken: input.deps.config.credentials?.botToken,
    channelId: input.channelId,
    installationTeamId: input.installationTeamId,
    teamId: input.teamId,
    threadTs: input.threadTs,
  });
  try {
    await thread.postEphemeral(input.userId, INACTIVE_REQUEST_NOTICE);
  } catch (error) {
    log.error("inactive prompt notice failed", { error });
  }
}

async function openFreeformModal(input: {
  readonly payload: Record<string, unknown>;
  readonly interaction: ParsedBlockActionsPayload;
  readonly freeformAction: SlackInteractionAction;
  readonly deps: InteractionHandlerDeps;
}): Promise<void> {
  const triggerId = (input.payload as { trigger_id?: unknown }).trigger_id;
  if (typeof triggerId !== "string" || triggerId.length === 0) {
    log.warn("freeform button click missing trigger_id — cannot open modal");
    return;
  }

  const decoded = decodeFreeformHitlActionId(input.freeformAction.actionId);
  if (decoded === null) {
    log.warn("freeform button click carries invalid metadata");
    return;
  }
  const requestId = decoded.requestId;
  if (!requestId) {
    log.warn("freeform button click missing requestId");
    return;
  }

  const messageTs = input.freeformAction.messageTs;
  if (!messageTs) {
    log.warn("freeform button click missing messageTs");
    return;
  }

  const target = decoded.route ?? {
    channelId: input.interaction.channelId,
    threadTs: input.interaction.threadTs,
  };
  const metadata: HitlFreeformModalMetadata = {
    ...target,
    ...(input.interaction.appId !== undefined && { appId: input.interaction.appId }),
    continuationToken: slackSessionToken(target),
    installationTeamId: input.interaction.installationTeamId,
    messageChannelId: input.interaction.channelId,
    messageThreadTs: input.interaction.threadTs,
    messageTs,
    requestId,
    ...(input.interaction.ephemeral &&
      input.freeformAction.responseUrl !== undefined && {
        responseUrl: input.freeformAction.responseUrl,
      }),
  };

  const promptText = readPromptTextFromBlocks(input.interaction.messageBlocks);
  const view = buildFreeformModalView({ metadata, prompt: promptText });
  const token = await resolveSlackBotToken(input.deps.config.credentials?.botToken, {
    ...(input.interaction.appId !== undefined && { appId: input.interaction.appId }),
    teamId: input.interaction.installationTeamId,
  });

  try {
    await callSlackApi({
      api: input.deps.api,
      botToken: token,
      operation: "views.open",
      body: { trigger_id: triggerId, view },
    });
  } catch (error) {
    if (!isSlackResponseError(error)) throw error;
    log.error("Slack views.open failed", { error });
  }
}

async function handleViewSubmission(
  payload: SlackViewSubmissionPayload,
  ctx: {
    from: ChannelFrom<SlackChannelState>;
    waitUntil: (task: Promise<unknown>) => void;
  },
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
  if (
    !metadata.continuationToken ||
    !metadata.requestId ||
    !metadata.messageTs ||
    !metadata.channelId ||
    (metadata.codeChannel !== true && !metadata.threadTs)
  ) {
    return ack;
  }

  const text =
    payload.values?.find(
      (value) =>
        value.blockId === HITL_FREEFORM_MODAL_BLOCK_ID &&
        value.actionId === HITL_FREEFORM_MODAL_ACTION_ID,
    )?.value ?? "";
  if (text.length === 0) return ack;

  const user = payload.user;
  const triggeringUserId = payload.userId;
  const teamId = user?.teamId ?? payload.teamId ?? null;
  const installationTeamId = metadata.installationTeamId ?? readInstallationTeamId(payload.raw);
  const submission: SlackAnswerSubmission = {
    type: "view_submission",
    answers: [parseAnswer({ interactionId: metadata.requestId, text })],
    messageTs: metadata.messageTs,
    user: {
      id: triggeringUserId,
      username: user?.username,
      name: user?.name,
    },
  };

  const appId = readOptionalString(payload.raw.api_app_id) ?? metadata.appId;
  ctx.waitUntil(
    dispatchViewAnswer({
      ...(appId !== undefined && { appId }),
      ctx,
      deps,
      installationTeamId,
      metadata,
      submission,
      teamId,
    }),
  );

  return ack;
}

async function dispatchViewAnswer(input: {
  readonly appId?: string;
  readonly ctx: {
    from: ChannelFrom<SlackChannelState>;
  };
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId: string | undefined;
  readonly metadata: HitlFreeformModalMetadata;
  readonly submission: Extract<SlackAnswerSubmission, { type: "view_submission" }>;
  readonly teamId: string | null;
}): Promise<void> {
  const { channelId, threadTs } = input.metadata;
  const result = await authorizeAnswer({
    ...(input.appId !== undefined && { appId: input.appId }),
    deps: input.deps,
    installationTeamId: input.installationTeamId,
    submission: input.submission,
    target: input.metadata,
    teamId: input.teamId,
  });
  if (result === null) return;

  const cardChannelId = input.metadata.messageChannelId ?? channelId;
  const settleCard = (label: string) =>
    settleFreeformCard({
      ...(input.appId !== undefined && { appId: input.appId }),
      card: { label, text: label },
      channelId: cardChannelId,
      deps: input.deps,
      installationTeamId: input.installationTeamId,
      messageTs: input.metadata.messageTs,
      responseUrl: input.metadata.responseUrl,
      threadTs: input.metadata.messageThreadTs,
    });
  const response = await respondOrRetireInactivePrompt(
    () =>
      input.ctx.from(input.metadata.continuationToken).respond(input.submission.answers, {
        auth: result.auth,
        state: withSlackResponder(undefined, input.submission.user.id),
      }),
    { retirePrompt: settleCard },
    log,
  );
  if (response.outcome === "delivered" && input.metadata.responseUrl !== undefined) {
    const text = input.submission.answers[0]?.text ?? "Answered";
    await settleCard(text).catch((error: unknown) =>
      log.warn("failed to show the answer on an ephemeral card", { error }),
    );
  }
  if (response.outcome === "inactive") {
    await Promise.all([
      response.retirement,
      postEphemeralNotice({
        ...(input.appId !== undefined && { appId: input.appId }),
        channelId: cardChannelId,
        deps: input.deps,
        installationTeamId: input.installationTeamId,
        teamId: input.teamId ?? undefined,
        threadTs: cardChannelId === channelId ? (threadTs ?? "") : "",
        userId: input.submission.user.id,
      }),
    ]);
  }
}

export type { ParsedBlockActionsPayload };
