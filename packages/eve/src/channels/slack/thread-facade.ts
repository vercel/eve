import type { Interaction } from "#channel/interaction-prompts.js";
import type { SessionAuthContext } from "#channel/types.js";
import { buildSlackBinding, type SlackUnfurlOptions } from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { FileUpload } from "#channels/slack/cards.js";
import {
  answerFromSlackAction,
  renderInteractionBlocks,
  type DerivedHitlResponse,
  type SlackHitlRoute,
} from "#channels/slack/hitl.js";
import { parseBlockActionsPayload } from "#channels/slack/interactions.js";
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
   * Parse an inbound Slack `block_actions` payload into a decoded HITL answer
   * and auth context, or return `null` when the payload is malformed, does not
   * target this bound channel/thread (or explicit route), or does not match an
   * eve interaction widget.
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

function hasValidUserId(payload: Record<string, unknown>): boolean {
  const user = payload.user;
  return isObject(user) && typeof user.id === "string" && user.id.length > 0;
}

function hasValidActions(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.actions) && payload.actions.every((entry) => isObject(entry));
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
      if (
        !isObject(payload) ||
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
        const answer = answerFromSlackAction(action);
        if (answer === null) continue;
        const target = answer.route ?? {
          channelId: parsed.channelId,
          threadTs: parsed.threadTs,
        };
        if (target.channelId !== slack.channelId) continue;
        if (!slack.codeChannel) {
          if (target.codeChannel === true) continue;
          if (slack.threadTs.length > 0 && target.threadTs !== slack.threadTs) continue;
        } else if (
          target.codeChannel !== true &&
          suppliedThreadTs.length > 0 &&
          target.threadTs !== suppliedThreadTs
        ) {
          continue;
        }
        const auth = buildSlackAuthContext({
          channelId: target.channelId,
          installationTeamId: parsed.installationTeamId ?? slack.installationTeamId,
          teamId: parsed.teamId ?? slack.teamId,
          threadTs: target.codeChannel === true ? "" : (target.threadTs ?? ""),
          userId: action.user.id,
          userName: action.user.username ?? action.user.name,
        });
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
