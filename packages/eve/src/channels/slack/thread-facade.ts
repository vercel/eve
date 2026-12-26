import type { Interaction } from "#channel/interaction-prompts.js";
import type { SessionAuthContext } from "#channel/types.js";
import { buildSlackBinding, type SlackUnfurlOptions } from "#channels/slack/api.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { FileUpload } from "#channels/slack/cards.js";
import { defaultSlackAuth } from "#channels/slack/defaults.js";
import {
  answerFromSlackAction,
  renderInteractionBlocks,
  type DerivedHitlResponse,
  type SlackHitlRoute,
} from "#channels/slack/hitl.js";
import type { SlackMessage } from "#channels/slack/inbound.js";
import { parseBlockActionsPayload } from "#channels/slack/interactions.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH, truncateTypingStatus } from "#channels/slack/limits.js";
import { linkSlackEntityIds } from "#channels/slack/mrkdwn.js";
import { deliverCompletedSlackReply } from "#channels/slack/reply-delivery.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type {
  SlackBotToken,
  SlackContext,
  SlackHandle,
  SlackInteractionAction,
  SlackThread,
} from "#channels/slack/types.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("slack.facade");

/** Options for {@link createSlackThreadFacade}. */
export interface SlackThreadFacadeOptions {
  /** Bot token (or token resolver) used for Slack Web API calls. */
  readonly botToken: SlackBotToken | undefined;
  /** Target Slack channel id. */
  readonly channelId: string;
  /** Target Slack thread root timestamp, or empty string for top-level DMs. */
  readonly threadTs?: string;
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
  /** When set, posts an ephemeral message visible only to this Slack user id. */
  readonly ephemeralUserId?: string;
}

/** Result returned by {@link SlackThreadFacade.deliver}. */
export interface SlackThreadDeliverResult {
  /** Posted Slack message timestamp (or uploaded file id for snippet-only delivery). */
  readonly ts: string;
}

/** Input for {@link SlackThreadFacade.update}. */
export interface SlackThreadUpdateInput {
  /** Updated Markdown text. */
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

/** Decoded inbound Slack `block_actions` interaction from {@link SlackThreadFacade.parseAction}. */
export interface SlackParsedAction {
  /** Normalized Slack interaction action. */
  readonly action: SlackInteractionAction;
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
   * `postCompletedSlackReply` (native `markdown_text` + `eve-response.md`
   * snippet fallback above 12k characters), and `files.uploadV2` attachments.
   */
  deliver(input: SlackThreadDeliverInput): Promise<SlackThreadDeliverResult>;

  /** Update an existing message in this channel via `chat.update`. */
  update(ts: string, input: SlackThreadUpdateInput): Promise<void>;

  /** Delete an existing message in this channel via `chat.delete`. */
  delete(ts: string): Promise<void>;

  /** Add or remove an emoji reaction on a message via `reactions.add` / `reactions.remove`. */
  react(ts: string, emoji: string, options?: SlackThreadReactOptions): Promise<void>;

  /**
   * Set or clear the assistant status indicator via `assistant.threads.setStatus`.
   * Pass `null` to clear. Supports top-level DMs when `threadTs` is empty.
   */
  setStatus(status: string | null): Promise<void>;

  /**
   * Parse an inbound Slack `block_actions` payload into a decoded HITL answer
   * and auth context, or return `null` when the payload does not match an eve
   * interaction widget.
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
    blocks.push({ type: "markdown", text });
  }
  for (const interaction of interactions) {
    blocks.push(...renderInteractionBlocks(interaction, route));
  }
  const fallbackText =
    text.trim().length > 0
      ? text
      : interactions.map((interaction) => interaction.request.prompt).join("\n");
  return { blocks, fallbackText };
}

function normalizeEmojiName(emoji: string): string {
  return emoji.replace(/^:+|:+$/gu, "");
}

function actionToSlackMessage(
  action: SlackInteractionAction,
  channelId: string,
  threadTs: string,
  teamId: string | undefined,
  installationTeamId: string | undefined,
): SlackMessage {
  const text = action.value ?? action.selectedOptionValue ?? "";
  return {
    ts: action.messageTs ?? "",
    text,
    markdown: text,
    channelId,
    threadTs,
    author: {
      userId: action.user.id,
      userName: action.user.username ?? action.user.name ?? action.user.id,
      fullName: action.user.name ?? action.user.username ?? action.user.id,
      isBot: false,
      isMe: false,
    },
    attachments: [],
    teamId,
    installationTeamId,
    raw: {},
  };
}

export function createSlackThreadFacadeFromBinding(binding: SlackContext): SlackThreadFacade {
  const { thread, slack } = binding;

  return {
    thread,
    slack,

    async deliver(input) {
      const { text, interactions, route, attachments, ephemeralUserId } = input;
      const hasInteractions = interactions !== undefined && interactions.length > 0;

      if (ephemeralUserId !== undefined) {
        if (hasInteractions) {
          const { blocks, fallbackText } = buildInteractionBlocks(text, interactions, route);
          const posted = await thread.postEphemeral(ephemeralUserId, {
            blocks,
            text: fallbackText,
          });
          return { ts: posted.id };
        }
        const posted = await thread.postEphemeral(ephemeralUserId, { markdown: text });
        return { ts: posted.id };
      }

      let ts = "";
      if (hasInteractions) {
        const { blocks, fallbackText } = buildInteractionBlocks(text, interactions, route);
        ts = await deliverCompletedSlackReply(
          binding,
          { blocks, markdown: text || fallbackText, text: fallbackText },
          {},
        );
      } else if (text.length > 0) {
        ts = await deliverCompletedSlackReply(binding, text, {});
      }

      if (attachments !== undefined && attachments.length > 0) {
        const uploaded = await slack.uploadFiles(attachments);
        if (!ts) ts = uploaded.fileIds[0] ?? "";
      }

      return { ts };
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
        const linked =
          text.length <= SLACK_MARKDOWN_TEXT_MAX_LENGTH ? linkSlackEntityIds(text) : text;
        body.markdown_text = linked;
        body.text = linked;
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
      if (!slack.channelId) return;
      if (slack.codeChannel || slack.threadTs.length > 0) {
        await thread.startTyping(status ?? undefined);
        return;
      }
      try {
        const normalizedStatus = status === null ? "" : truncateTypingStatus(status);
        const body: Record<string, unknown> = {
          channel_id: slack.channelId,
          status: normalizedStatus,
          ...(normalizedStatus.length > 0 && { loading_messages: [normalizedStatus] }),
        };
        const response = await slack.request("assistant.threads.setStatus", body);
        if (response.ok !== true) {
          log.warn("assistant.threads.setStatus returned not-ok", {
            error: response.error,
          });
        }
      } catch (error) {
        logError(log, "setStatus threw — swallowed", error, { channelId: slack.channelId });
      }
    },

    parseAction(payload) {
      const parsed = parseBlockActionsPayload(payload);
      if (parsed === null) return null;
      for (const action of parsed.actions) {
        const answer = answerFromSlackAction(action);
        if (answer === null) continue;
        const message = actionToSlackMessage(
          action,
          parsed.channelId,
          parsed.threadTs,
          parsed.teamId ?? slack.teamId,
          parsed.installationTeamId ?? slack.installationTeamId,
        );
        const auth = defaultSlackAuth(message, binding);
        return {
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

/**
 * Create a thread-scoped Slack facade backed by `buildSlackBinding`.
 * Exposes `deliver`, `update`, `delete`, `react`, `setStatus`, and
 * `parseAction` alongside the underlying `thread` and `slack` handles.
 */
export function createSlackThreadFacade(options: SlackThreadFacadeOptions): SlackThreadFacade {
  const binding = buildSlackBinding({
    ...(options.api !== undefined && { api: options.api }),
    ...(options.appId !== undefined && { appId: options.appId }),
    botToken: options.botToken,
    channelId: options.channelId,
    threadTs: options.threadTs ?? "",
    teamId: options.teamId,
    ...(options.installationTeamId !== undefined && {
      installationTeamId: options.installationTeamId,
    }),
    ...(options.codeChannel !== undefined && { codeChannel: options.codeChannel }),
    ...(options.unfurls !== undefined && { unfurls: options.unfurls }),
  });
  return createSlackThreadFacadeFromBinding(binding);
}
