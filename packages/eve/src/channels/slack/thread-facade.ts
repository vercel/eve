import type { Interaction } from "#channel/interaction-prompts.js";
import type { SessionAuthContext } from "#channel/types.js";
import {
  buildSlackBinding,
  slackCodeChannelContinuationToken,
  slackContinuationToken,
  slackSessionToken,
  type SlackUnfurlOptions,
} from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { FileUpload } from "#channels/slack/cards.js";
import {
  answerFromSlackAction,
  buildFreeformModalView,
  decodeFreeformHitlActionId,
  HITL_FREEFORM_MODAL_ACTION_ID,
  HITL_FREEFORM_MODAL_BLOCK_ID,
  HITL_FREEFORM_MODAL_CALLBACK_ID,
  isFreeformAction,
  renderInteractionBlocks,
  type DerivedHitlResponse,
  type HitlFreeformModalMetadata,
  type SlackHitlRoute,
} from "#channels/slack/hitl.js";
import {
  parseBlockActionsPayload,
  readPromptTextFromBlocks,
} from "#channels/slack/interactions.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH } from "#channels/slack/limits.js";
import { linkSlackEntityIds } from "#channels/slack/mrkdwn.js";
import { checkThreadRootGone, deliverCompletedSlackReply } from "#channels/slack/reply-delivery.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type {
  SlackBotToken,
  SlackChannelState,
  SlackContext,
  SlackHandle,
  SlackInteractionAction,
  SlackThread,
} from "#channels/slack/types.js";
import { isObject } from "#shared/guards.js";
import { parseAnswer } from "#shared/input.js";

/** Options for {@link createSlackThreadFacade}. */
export interface SlackThreadFacadeOptions {
  /** Bot token (or token resolver) used for Slack Web API calls. */
  readonly botToken: SlackBotToken | undefined;
  /** Target Slack channel id. */
  readonly channelId: string;
  /**
   * Target Slack thread root timestamp, or empty string (`""`) to start a new
   * thread on the first ordinary post (latching `slack.threadTs` to that first
   * posted message's timestamp so subsequent `deliver()`, `setStatus()`, and
   * `parseAction()` calls stay in that thread; create a fresh facade for each
   * independent top-level message).
   */
  readonly threadTs?: string;
  /**
   * Whether the target thread root already has replies.
   * Slack hides threaded `chat.postEphemeral` messages on a fresh root with no replies yet;
   * pass `false` for a fresh root so ephemeral messages post to the channel instead.
   */
  readonly threadHasReplies?: boolean;
  /** Slack team id, when known. */
  readonly teamId?: string;
  /** Optional Slack transport overrides (custom fetch, base URL, retries). */
  readonly api?: SlackTransportOptions;
  /** Receiving Slack app id (`api_app_id`), when known. */
  readonly appId?: string;
  /** Slack workspace id where the app is installed, when known. */
  readonly installationTeamId?: string;
  /** Whether the target conversation is a Slack code channel. */
  readonly codeChannel?: boolean;
  /** Default link/media unfurl preferences for posted messages. */
  readonly unfurls?: SlackUnfurlOptions;
}

/** Input for {@link SlackThreadFacade.deliver}. */
export interface SlackThreadDeliverInput {
  /** Markdown reply text. */
  readonly text: string;
  /** Optional `eve-interaction@1` prompts rendered as Block Kit widgets. */
  readonly interactions?: readonly Interaction[];
  /** Optional route encoded into rendered interaction action ids. */
  readonly route?: SlackHitlRoute;
  /** Optional files uploaded to the thread via Slack's external upload flow. */
  readonly attachments?: readonly FileUpload[];
  /**
   * When set, posts an ephemeral message visible only to this Slack user id.
   * Slack does not support file attachments on ephemeral messages, and ephemeral
   * Markdown text (both plain and interactive prompts) is capped at
   * {@link SLACK_MARKDOWN_TEXT_MAX_LENGTH} characters (12,000) after entity-id
   * linking without snippet fallback.
   */
  readonly ephemeralUserId?: string;
}

/** Discriminated result returned by {@link SlackThreadFacade.deliver}. */
export type SlackThreadDeliverResult =
  | {
      /** A normal Slack message was posted to the channel or thread. */
      readonly kind: "message";
      /** Posted Slack message timestamp, valid for `update`, `delete`, and `react`. */
      readonly ts: string;
      /** Uploaded Slack file IDs for any attachments included with the message. */
      readonly fileIds: readonly string[];
    }
  | {
      /** Content was delivered as uploaded Slack files (snippet fallback or file-only delivery). */
      readonly kind: "file";
      /** Uploaded Slack file IDs. */
      readonly fileIds: readonly string[];
      /** Anchor message timestamp when a threadless snippet fallback posted a notice first. */
      readonly anchorTs?: string;
    }
  | {
      /** An ephemeral message was posted (visible only to one user; not editable via `update`/`delete`/`react`). */
      readonly kind: "ephemeral";
      /** Ephemeral message timestamp returned by `chat.postEphemeral`. */
      readonly ephemeralTs: string;
      /** Always empty because Slack does not support file attachments on ephemeral messages. */
      readonly fileIds: readonly [];
    }
  | {
      /** Delivery was skipped because the bound thread root was deleted in Slack. */
      readonly kind: "dropped";
      /** Always empty because no files are uploaded when the thread root is gone. */
      readonly fileIds: readonly [];
    };

/** Input for {@link SlackThreadFacade.update}. */
export interface SlackThreadUpdateInput {
  /**
   * Updated Markdown text. Plain updates (without `interactions`) are sent via
   * `chat.update`'s `markdown_text` field and must fit within
   * {@link SLACK_MARKDOWN_TEXT_MAX_LENGTH} characters (12,000) after entity-id linking.
   */
  readonly text: string;
  /** Optional `eve-interaction@1` prompts rendered as Block Kit widgets. */
  readonly interactions?: readonly Interaction[];
  /** Optional route encoded into rendered interaction action ids. */
  readonly route?: SlackHitlRoute;
}

/** Options for {@link SlackThreadFacade.react}. */
export interface SlackThreadReactOptions {
  /** When true, removes the reaction via `reactions.remove` instead of adding it. */
  readonly remove?: boolean;
}

/**
 * Decoded inbound Slack `block_actions` or freeform `view_submission`
 * interaction from {@link SlackThreadFacade.parseAction}.
 */
export type SlackParsedAction =
  | {
      /** A direct HITL answer from an option widget or a submitted freeform modal. */
      readonly kind: "answer";
      /** Normalized Slack interaction action for `block_actions`, omitted for `view_submission`. */
      readonly action?: SlackInteractionAction;
      /** Decoded HITL answer and optional route. */
      readonly answer: DerivedHitlResponse;
      /** Derived session auth context for the acting Slack user, or `null` when unavailable. */
      readonly auth: SessionAuthContext | null;
      /** Slack channel id from the interaction payload. */
      readonly channelId: string;
      /** Slack thread root timestamp from the interaction payload. */
      readonly threadTs: string;
      /** Slack message timestamp carrying the clicked widget. */
      readonly messageTs: string;
    }
  | {
      /** A click on a freeform `"Type your answer"` button that must open a Slack modal. */
      readonly kind: "freeform";
      /** Normalized Slack interaction action for the clicked freeform button. */
      readonly action: SlackInteractionAction;
      /** Interaction id that the modal submission will answer. */
      readonly interactionId: string;
      /** Optional explicit HITL route decoded from the button action id. */
      readonly route?: SlackHitlRoute;
      /** Slack trigger id required to open the modal via `views.open`. */
      readonly triggerId: string;
      /** Prebuilt Slack modal view ready for `views.open`. */
      readonly view: Record<string, unknown>;
      /** Open the freeform answer modal in Slack via `views.open`. */
      openModal(): Promise<void>;
      /** Derived session auth context for the acting Slack user, or `null` when unavailable. */
      readonly auth: SessionAuthContext | null;
      /** Slack channel id from the interaction payload. */
      readonly channelId: string;
      /** Slack thread root timestamp from the interaction payload. */
      readonly threadTs: string;
      /** Slack message timestamp carrying the clicked widget. */
      readonly messageTs: string;
    };

/**
 * Thread-scoped Slack transport facade built on {@link SlackThread} and
 * {@link SlackHandle}. Composes Block Kit interaction rendering, native
 * Markdown delivery with `eve-response.md` snippet fallback, file uploads,
 * message edits/deletes, reactions, assistant status updates, and inbound
 * `block_actions` parsing behind one surface.
 */
export interface SlackThreadFacade extends SlackContext {
  /** Underlying thread-scoped Slack handle. */
  readonly thread: SlackThread;
  /** Underlying raw Slack API and identity handle. */
  readonly slack: SlackHandle;

  /**
   * Deliver a reply to the bound thread, composing `renderInteractionBlocks`,
   * `postCompletedSlackReply` (native `markdown_text` plus `eve-response.md`
   * snippet fallback above 12k characters for ordinary non-interactive replies),
   * and `files.uploadV2` attachments.
   */
  deliver(input: SlackThreadDeliverInput): Promise<SlackThreadDeliverResult>;

  /** Update an existing message in this channel via `chat.update`. */
  update(ts: string, input: SlackThreadUpdateInput): Promise<void>;

  /** Delete an existing message in this channel via `chat.delete`. */
  delete(ts: string): Promise<void>;

  /** Add or remove an emoji reaction on a message via `reactions.add` / `reactions.remove`. */
  react(ts: string, emoji: string, options?: SlackThreadReactOptions): Promise<void>;

  /**
   * Set or clear the assistant status indicator via `assistant.threads.setStatus`
   * (or the code-channel session status). Pass `null` to clear.
   * Slack requires `thread_ts` for `assistant.threads.setStatus`, so this is a
   * no-op outside a code channel until a thread timestamp is bound (either via
   * `threadTs` or after the first ordinary post latches one).
   */
  setStatus(status: string | null): Promise<void>;

  /**
   * Parse an inbound Slack `block_actions` or freeform modal `view_submission`
   * payload into a decoded HITL answer (`kind: "answer"`), a freeform modal
   * trigger (`kind: "freeform"` with `openModal()`), or `null` when the payload
   * is malformed, does not target this bound channel/thread (or explicit route),
   * or does not match an eve interaction widget.
   *
   * Callers must verify Slack's webhook signature (`X-Slack-Signature` /
   * `X-Slack-Request-Timestamp`) before passing payloads to `parseAction`.
   */
  parseAction(payload: Record<string, unknown>): SlackParsedAction | null;
}

function buildInteractionBlocks(
  text: string,
  interactions: readonly Interaction[],
  route: SlackHitlRoute | undefined,
): { readonly blocks: BlockKitBlock[]; readonly fallbackText: string } {
  const blocks: BlockKitBlock[] = [];
  if (text.trim().length > 0) {
    const linked = linkAndAssertMarkdownLength(text, "Slack markdown block text");
    blocks.push({ type: "markdown", text: linked });
  }
  for (const interaction of interactions) {
    blocks.push(...renderInteractionBlocks(interaction, route));
  }
  const rawFallback =
    text.trim().length > 0
      ? text
      : interactions.map((interaction) => interaction.request.prompt).join("\n");
  const fallbackText =
    rawFallback.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH
      ? linkSlackEntityIds(rawFallback)
      : rawFallback;
  return { blocks, fallbackText };
}

function normalizeEmojiName(emoji: string): string {
  return emoji.replace(/^:+|:+$/gu, "");
}

function linkAndAssertMarkdownLength(text: string, contextLabel: string): string {
  const linked = text.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH ? linkSlackEntityIds(text) : text;
  if (linked.length > SLACK_MARKDOWN_TEXT_MAX_LENGTH) {
    throw new Error(
      `${contextLabel} exceeds ${SLACK_MARKDOWN_TEXT_MAX_LENGTH} characters (${linked.length}).`,
    );
  }
  return linked;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasValidUserId(payload: Record<string, unknown>): boolean {
  const user = payload.user;
  return isObject(user) && readNonEmptyString(user.id) !== undefined;
}

function hasValidActions(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.actions) && payload.actions.every((entry) => isObject(entry));
}

function readFreeformSubmissionText(view: Record<string, unknown>): string | undefined {
  if (!isObject(view.state) || !isObject(view.state.values)) return undefined;
  const block = view.state.values[HITL_FREEFORM_MODAL_BLOCK_ID];
  if (!isObject(block)) return undefined;
  const element = block[HITL_FREEFORM_MODAL_ACTION_ID];
  if (!isObject(element)) return undefined;
  return readNonEmptyString(element.value);
}

function parseFreeformModalMetadata(raw: unknown): HitlFreeformModalMetadata | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const requestId = readNonEmptyString(parsed.requestId);
  const channelId = readNonEmptyString(parsed.channelId);
  const messageTs = readNonEmptyString(parsed.messageTs);
  const continuationToken = readNonEmptyString(parsed.continuationToken);
  if (
    requestId === undefined ||
    channelId === undefined ||
    messageTs === undefined ||
    continuationToken === undefined
  ) {
    return null;
  }
  const codeChannel = parsed.codeChannel === true;
  const threadTs = typeof parsed.threadTs === "string" ? parsed.threadTs : undefined;
  if (!codeChannel && threadTs === undefined) return null;
  if (
    !codeChannel &&
    threadTs!.length === 0 &&
    parsed.routed !== true &&
    continuationToken === slackContinuationToken({ channelId, threadTs: "" })
  ) {
    return null;
  }
  const baseTarget: SlackHitlRoute = codeChannel
    ? { channelId, codeChannel: true }
    : { channelId, threadTs: threadTs! };
  return {
    ...baseTarget,
    continuationToken,
    ...(readNonEmptyString(parsed.appId) !== undefined && {
      appId: readNonEmptyString(parsed.appId),
    }),
    ...(readNonEmptyString(parsed.installationTeamId) !== undefined && {
      installationTeamId: readNonEmptyString(parsed.installationTeamId),
    }),
    ...(readNonEmptyString(parsed.messageChannelId) !== undefined && {
      messageChannelId: readNonEmptyString(parsed.messageChannelId),
    }),
    ...(readNonEmptyString(parsed.messageThreadTs) !== undefined && {
      messageThreadTs: readNonEmptyString(parsed.messageThreadTs),
    }),
    messageTs,
    requestId,
    ...(readNonEmptyString(parsed.responseUrl) !== undefined && {
      responseUrl: readNonEmptyString(parsed.responseUrl),
    }),
    ...(parsed.routed === true && { routed: true }),
  };
}

/**
 * Create a thread-scoped Slack facade backed by `buildSlackBinding`.
 * Exposes `deliver`, `update`, `delete`, `react`, `setStatus`, and
 * `parseAction` alongside the underlying `thread` and `slack` handles.
 */
export function createSlackThreadFacade(options: SlackThreadFacadeOptions): SlackThreadFacade {
  const suppliedThreadTs = options.threadTs ?? "";
  const state: SlackChannelState = {
    channelId: options.channelId,
    threadTs: suppliedThreadTs || null,
    teamId: options.teamId ?? null,
  };
  let slackRef: SlackHandle | undefined;

  const binding = buildSlackBinding({
    ...(options.api !== undefined && { api: options.api }),
    ...(options.appId !== undefined && { appId: options.appId }),
    botToken: options.botToken,
    channelId: options.channelId,
    threadTs: suppliedThreadTs,
    ...(options.codeChannel === true &&
      suppliedThreadTs.length > 0 && {
        replyThreadTs: () => suppliedThreadTs,
      }),
    ...(options.threadHasReplies !== undefined && {
      threadHasReplies: options.threadHasReplies,
    }),
    teamId: options.teamId,
    ...(options.installationTeamId !== undefined && {
      installationTeamId: options.installationTeamId,
    }),
    ...(options.codeChannel !== undefined && { codeChannel: options.codeChannel }),
    ...(options.unfurls !== undefined && { unfurls: options.unfurls }),
    threadRootGone: () =>
      slackRef === undefined
        ? Promise.resolve(false)
        : checkThreadRootGone({ slack: slackRef, state }),
    onPosted() {
      state.postedInThread = true;
    },
  });

  const { thread, slack } = binding;
  slackRef = slack;
  const hasExplicitCodeChannelThread = slack.codeChannel && suppliedThreadTs.length > 0;

  async function isTargetedRootGone(): Promise<boolean> {
    if (hasExplicitCodeChannelThread) {
      return await checkThreadRootGone({
        slack: { ...slack, codeChannel: false, threadTs: suppliedThreadTs },
        state,
      });
    }
    return await checkThreadRootGone({ slack, state });
  }

  function defaultEphemeralRoute(): SlackHitlRoute | undefined {
    if (slack.codeChannel) {
      return { channelId: slack.channelId, codeChannel: true };
    }
    if (slack.threadTs.length > 0) {
      return { channelId: slack.channelId, threadTs: slack.threadTs };
    }
    return undefined;
  }

  function matchesBoundTarget(target: SlackHitlRoute): boolean {
    if (target.channelId !== slack.channelId) return false;
    if (!slack.codeChannel) {
      if (target.codeChannel === true) return false;
      if (slack.threadTs.length > 0 && target.threadTs !== slack.threadTs) return false;
      return true;
    }
    if (
      target.codeChannel !== true &&
      suppliedThreadTs.length > 0 &&
      target.threadTs !== suppliedThreadTs
    ) {
      return false;
    }
    return true;
  }

  function parseFreeformViewSubmission(payload: Record<string, unknown>): SlackParsedAction | null {
    if (!hasValidUserId(payload) || !isObject(payload.view)) return null;
    const view = payload.view;
    if (view.callback_id !== HITL_FREEFORM_MODAL_CALLBACK_ID) return null;
    const metadata = parseFreeformModalMetadata(view.private_metadata);
    if (metadata === null) return null;
    const text = readFreeformSubmissionText(view);
    if (text === undefined) return null;

    const target: SlackHitlRoute =
      metadata.codeChannel === true
        ? {
            channelId: metadata.channelId,
            codeChannel: true,
            ...(metadata.continuationToken !== undefined && {
              continuationToken: metadata.continuationToken,
            }),
          }
        : {
            channelId: metadata.channelId,
            threadTs: metadata.threadTs,
            ...(metadata.continuationToken !== undefined && {
              continuationToken: metadata.continuationToken,
            }),
          };
    if (!matchesBoundTarget(target)) return null;

    const user = payload.user as Record<string, unknown>;
    const team = isObject(payload.team) ? payload.team : undefined;
    const payloadTeamId = readNonEmptyString(user.team_id) ?? readNonEmptyString(team?.id);
    const installationTeamId =
      metadata.installationTeamId ??
      readNonEmptyString(view.app_installed_team_id) ??
      readNonEmptyString(payload.app_installed_team_id) ??
      payloadTeamId ??
      slack.installationTeamId;
    const auth = buildSlackAuthContext({
      channelId: target.channelId,
      installationTeamId,
      teamId: payloadTeamId ?? slack.teamId,
      threadTs: target.codeChannel === true ? "" : target.threadTs,
      userId: String(user.id),
      userName: readNonEmptyString(user.username) ?? readNonEmptyString(user.name),
    });

    const defaultToken =
      metadata.codeChannel === true
        ? slackCodeChannelContinuationToken(metadata.channelId)
        : slackContinuationToken({
            channelId: metadata.channelId,
            threadTs: metadata.threadTs,
          });
    const hasCustomToken = metadata.continuationToken !== defaultToken;
    const routeTarget: SlackHitlRoute =
      metadata.codeChannel === true
        ? {
            channelId: metadata.channelId,
            codeChannel: true,
            ...(hasCustomToken && { continuationToken: metadata.continuationToken }),
          }
        : {
            channelId: metadata.channelId,
            threadTs: metadata.threadTs,
            ...(hasCustomToken && { continuationToken: metadata.continuationToken }),
          };
    const isRouted =
      hasCustomToken ||
      metadata.routed === true ||
      metadata.codeChannel === true ||
      (metadata.messageChannelId !== undefined &&
        metadata.messageChannelId !== metadata.channelId) ||
      (metadata.messageThreadTs !== undefined && metadata.messageThreadTs !== metadata.threadTs);
    const response = parseAnswer({ interactionId: metadata.requestId, text });
    const answer: DerivedHitlResponse = isRouted ? { response, route: routeTarget } : { response };

    return {
      kind: "answer",
      answer,
      auth,
      channelId: metadata.messageChannelId ?? metadata.channelId,
      threadTs:
        metadata.messageThreadTs ?? (metadata.codeChannel === true ? "" : metadata.threadTs),
      messageTs: metadata.messageTs,
    };
  }

  return {
    thread,
    slack,

    async deliver(input) {
      const { text, interactions, route, attachments, ephemeralUserId } = input;
      const hasInteractions = interactions !== undefined && interactions.length > 0;
      const hasAttachments = attachments !== undefined && attachments.length > 0;

      if (ephemeralUserId !== undefined) {
        if (hasAttachments) {
          throw new Error("Slack ephemeral messages do not support file attachments.");
        }
        if (hasInteractions) {
          const effectiveRoute = route ?? defaultEphemeralRoute();
          const { blocks, fallbackText } = buildInteractionBlocks(
            text,
            interactions,
            effectiveRoute,
          );
          const posted = await thread.postEphemeral(ephemeralUserId, {
            blocks,
            text: fallbackText,
          });
          return { kind: "ephemeral", ephemeralTs: posted.id, fileIds: [] };
        }
        const linked = linkAndAssertMarkdownLength(text, "Slack ephemeral markdown_text");
        const posted = await thread.postEphemeral(ephemeralUserId, { markdown: linked });
        return { kind: "ephemeral", ephemeralTs: posted.id, fileIds: [] };
      }

      if (!hasInteractions && text.length === 0 && !hasAttachments) {
        throw new Error("SlackThreadFacade.deliver requires text, interactions, or attachments.");
      }

      if (hasInteractions) {
        const { blocks, fallbackText } = buildInteractionBlocks(text, interactions, route);
        if (hasExplicitCodeChannelThread && (await isTargetedRootGone())) {
          return { kind: "dropped", fileIds: [] };
        }
        const posted = await thread.post({ blocks, text: fallbackText });
        if (posted.id === "" && posted.raw.error === "message_not_found") {
          return { kind: "dropped", fileIds: [] };
        }
        const fileIds = hasAttachments ? (await slack.uploadFiles(attachments)).fileIds : [];
        return { kind: "message", ts: posted.id, fileIds };
      }

      if (text.length > 0) {
        const delivered = await deliverCompletedSlackReply(binding, text, {
          rootGone: isTargetedRootGone(),
        });
        if (delivered.kind === "dropped") {
          return { kind: "dropped", fileIds: [] };
        }
        const extraFileIds = hasAttachments ? (await slack.uploadFiles(attachments)).fileIds : [];
        if (delivered.kind === "snippet") {
          return {
            kind: "file",
            fileIds: [...delivered.fileIds, ...extraFileIds],
            ...(delivered.anchorTs !== undefined && { anchorTs: delivered.anchorTs }),
          };
        }
        return { kind: "message", ts: delivered.ts, fileIds: extraFileIds };
      }

      if (hasExplicitCodeChannelThread && (await isTargetedRootGone())) {
        return { kind: "dropped", fileIds: [] };
      }
      const uploaded = await slack.uploadFiles(attachments ?? []);
      if (uploaded.fileIds.length === 0 && uploaded.raw.error === "message_not_found") {
        return { kind: "dropped", fileIds: [] };
      }
      return { kind: "file", fileIds: uploaded.fileIds };
    },

    async update(ts, input) {
      const { text, interactions, route } = input;
      const hasInteractions = interactions !== undefined && interactions.length > 0;
      const body: Record<string, unknown> = {
        channel: slack.channelId,
        ts,
      };
      if (hasInteractions) {
        const { blocks, fallbackText } = buildInteractionBlocks(text, interactions, route);
        body.blocks = blocks;
        body.text = fallbackText;
      } else {
        body.markdown_text = linkAndAssertMarkdownLength(text, "Slack chat.update markdown_text");
      }
      const response = await slack.request("chat.update", body);
      if (response.ok !== true) {
        throw new Error(`Slack chat.update failed: ${response.error ?? "unknown_error"}`);
      }
    },

    async delete(ts) {
      const response = await slack.request("chat.delete", {
        channel: slack.channelId,
        ts,
      });
      if (response.ok !== true) {
        throw new Error(`Slack chat.delete failed: ${response.error ?? "unknown_error"}`);
      }
    },

    async react(ts, emoji, options) {
      const remove = options?.remove === true;
      const operation = remove ? "reactions.remove" : "reactions.add";
      const response = await slack.request(operation, {
        channel: slack.channelId,
        name: normalizeEmojiName(emoji),
        timestamp: ts,
      });
      if (response.ok === true) return;
      const ignored = remove ? "no_reaction" : "already_reacted";
      if (response.error === ignored) return;
      throw new Error(`Slack ${operation} failed: ${response.error ?? "unknown_error"}`);
    },

    async setStatus(status) {
      await thread.startTyping(status ?? undefined);
    },

    parseAction(payload) {
      if (!isObject(payload)) return null;
      if (payload.type === "view_submission") {
        return parseFreeformViewSubmission(payload);
      }
      if (
        payload.type !== "block_actions" ||
        !hasValidUserId(payload) ||
        !hasValidActions(payload)
      ) {
        return null;
      }
      const parsed = parseBlockActionsPayload(payload);
      if (parsed === null) return null;
      for (const action of parsed.actions) {
        if (typeof action.user?.id !== "string" || action.user.id.length === 0) continue;

        if (isFreeformAction(action.actionId)) {
          const decoded = decodeFreeformHitlActionId(action.actionId);
          const triggerId = action.triggerId;
          const messageTs = action.messageTs;
          if (
            decoded === null ||
            !decoded.requestId ||
            triggerId === undefined ||
            triggerId.length === 0 ||
            messageTs === undefined ||
            messageTs.length === 0
          ) {
            continue;
          }
          const target = decoded.route ?? {
            channelId: parsed.channelId,
            threadTs: parsed.threadTs,
          };
          if (!matchesBoundTarget(target)) continue;
          const metadata: HitlFreeformModalMetadata = {
            ...target,
            ...(parsed.appId !== undefined && { appId: parsed.appId }),
            continuationToken: slackSessionToken(target),
            installationTeamId: parsed.installationTeamId ?? slack.installationTeamId,
            messageChannelId: parsed.channelId,
            messageThreadTs: parsed.threadTs,
            messageTs,
            requestId: decoded.requestId,
            ...(parsed.ephemeral &&
              action.responseUrl !== undefined && {
                responseUrl: action.responseUrl,
              }),
            ...(decoded.route !== undefined && { routed: true }),
          };
          const view = buildFreeformModalView({
            metadata,
            prompt: readPromptTextFromBlocks(parsed.messageBlocks),
          });
          const auth = buildSlackAuthContext({
            channelId: target.channelId,
            installationTeamId: parsed.installationTeamId ?? slack.installationTeamId,
            teamId: parsed.teamId ?? slack.teamId,
            threadTs: target.codeChannel === true ? "" : (target.threadTs ?? ""),
            userId: action.user.id,
            userName: action.user.username ?? action.user.name,
          });
          return {
            kind: "freeform",
            action,
            interactionId: decoded.requestId,
            ...(decoded.route !== undefined && { route: decoded.route }),
            triggerId,
            view,
            async openModal() {
              const response = await slack.request("views.open", {
                trigger_id: triggerId,
                view,
              });
              if (response.ok !== true) {
                throw new Error(`Slack views.open failed: ${response.error ?? "unknown_error"}`);
              }
            },
            auth,
            channelId: parsed.channelId,
            threadTs: parsed.threadTs,
            messageTs,
          };
        }

        const answer = answerFromSlackAction(action);
        if (answer === null) continue;
        const target = answer.route ?? {
          channelId: parsed.channelId,
          threadTs: parsed.threadTs,
        };
        if (!matchesBoundTarget(target)) continue;
        const auth = buildSlackAuthContext({
          channelId: target.channelId,
          installationTeamId: parsed.installationTeamId ?? slack.installationTeamId,
          teamId: parsed.teamId ?? slack.teamId,
          threadTs: target.codeChannel === true ? "" : (target.threadTs ?? ""),
          userId: action.user.id,
          userName: action.user.username ?? action.user.name,
        });
        return {
          kind: "answer",
          action,
          answer,
          auth,
          channelId: parsed.channelId,
          threadTs: parsed.threadTs,
          messageTs: action.messageTs ?? "",
        };
      }
      return null;
    },
  };
}
