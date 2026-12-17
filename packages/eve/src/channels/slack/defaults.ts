import { sessionTables, type SessionView } from "#protocol/session-projection/session-view.js";
import { failureNotice, type FailureNoticeOptions } from "#channel/reply.js";
import { callLabel, showsActivity } from "#protocol/session-projection/ui-selectors.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import { idle, waiting } from "#protocol/session-projection/ui-selectors.js";
import { workingTaskNames } from "#channel/task-card.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ChannelEventContext } from "#definitions/authoring/channel.js";

import { createLogger, logError } from "#context/logging.js";
import { reviewingResults, waitingOnTasks, withMoreCalls } from "#channels/slack/action-status.js";
import { slackSessionTargetOf, type SlackApiResponse } from "#channels/slack/api.js";
import { buildSlackAuthContext, slackUserIdForPrincipal } from "#channels/slack/auth.js";
import {
  buildAuthCompletedText,
  buildAuthEphemeralBlocks,
  buildAuthEphemeralText,
  buildAuthRequiredPublicText,
} from "#channels/slack/connections.js";
import type { SlackMessage } from "#channels/slack/inbound.js";
import {
  notifyRefusedResponder,
  postRequestCards,
  settleRequestCard,
  showAnswerChange,
} from "#channels/slack/request-cards.js";
import type { SlackInteractionCardChain, SlackTaskCardResult } from "#channels/slack/renderers.js";
import type { TaskCard } from "#channel/task-card.js";
import {
  bufferStreamTextDelta,
  ensureStreamLifetimeTimer,
  flushStreamNarrationPart,
  pauseSlackStream,
  resetSlackStreamRuntime,
  resolveSlackStreaming,
  type ResolvedSlackStreaming,
} from "#channels/slack/stream.js";
import {
  flushTaskCards,
  recordStreamedTaskCard,
  renderLatestTaskCardSnapshot,
} from "#channels/slack/task-card.js";
import { refusedAnswerOf, requestBatchOf } from "#channel/interaction-prompts.js";
import {
  postedIn,
  settleSignIn,
  settleSignInPrompt,
  showSignIn,
  showSignInPrompt,
  signInOf,
  type SignIn,
  type SignInSurface,
} from "#channel/sign-in.js";
import type { InteractionSettledData } from "#protocol/session-events/families/interaction.js";
import { checkThreadRootGone, deliverCompletedSlackReply } from "#channels/slack/reply-delivery.js";
import { SLACK_TYPING_STATUS_MAX_LENGTH, truncateTypingStatus } from "#channels/slack/limits.js";
import type {
  SlackApprovalChannelResolver,
  SlackChannelConfig,
  SlackChannelInternalEvents,
  SlackChannelState,
  SlackContext,
  SlackEventContext,
  SlackInboundMessageContext,
  SlackMentionResult,
} from "#channels/slack/types.js";
import {
  clearStatus,
  hideStatus,
  lastStatusActivityAtMs,
  showStatus,
  showStatusBehindTurn,
  statusWritesSettled,
  stopStatusKeepalive,
} from "#channels/slack/thread-status.js";
import { reasoningStatus } from "#channel/reasoning-status.js";
import { startsReplyTurn } from "#channel/reply-turn.js";

const log = createLogger("slack.defaults");
const STATUS_HOLD_MS = 3_000;
const WRITING_REPLY_MIN_CHARS = 280;

interface StepStream {
  calls: { readonly count: number; readonly label: string; readonly narrated: boolean } | null;
  reasoning: string;
  reasoningShownAtMs: number | null;
  replyChars: number;
  rootGone?: Promise<boolean>;
  readonly runId: string;
  readonly partKinds: Map<string, string>;
}
const streamByState = new WeakMap<SlackChannelState, StepStream>();
const turnsJustStarted = new WeakSet<SlackChannelState>();

function stepStream(state: SlackChannelState, runId: string): StepStream {
  const current = streamByState.get(state);
  if (current?.runId === runId) return current;
  const fresh: StepStream = {
    calls: null,
    partKinds: new Map(),
    reasoning: "",
    reasoningShownAtMs: null,
    replyChars: 0,
    runId,
  };
  streamByState.set(state, fresh);
  return fresh;
}

function deltaStream(
  state: SlackChannelState,
  event: { readonly partId: string; readonly kind?: string },
  runId: string | undefined,
): { readonly stream: StepStream; readonly kind: string } | undefined {
  if (runId !== undefined && event.kind !== undefined) {
    const stream = stepStream(state, runId);
    stream.partKinds.set(event.partId, event.kind);
    return { kind: event.kind, stream };
  }
  const current = streamByState.get(state);
  const kind = current?.partKinds.get(event.partId);
  return current === undefined || kind === undefined ? undefined : { kind, stream: current };
}

function heldWithin(atMs: number | null | undefined, now: number): boolean {
  return atMs != null && now - atMs >= 0 && now - atMs < STATUS_HOLD_MS;
}

function madeInsideCall(view: SessionView, callId: string): boolean {
  const owner = sessionTables(view).calls[callId]?.owner;
  return owner !== undefined && "callId" in owner;
}

function showReasoning(
  ctx: ChannelEventContext<SlackEventContext>,
  stream: StepStream,
  options?: { readonly complete?: boolean },
): void {
  const piece = reasoningStatus(stream.reasoning, {
    complete: options?.complete,
    maxLength: SLACK_TYPING_STATUS_MAX_LENGTH,
  });
  if (piece === undefined) return;
  if (truncateTypingStatus(piece) === ctx.channel.state.threadStatus?.text) return;
  const now = Date.now();
  if (heldWithin(stream.reasoningShownAtMs, now)) return;
  stream.reasoningShownAtMs = now;
  showStatusBehindTurn(ctx, () => ({ text: piece }));
}

const SLACK_FAILURE_NOTICE: FailureNoticeOptions = {
  formatErrorId: (errorId) => `_Error id: \`${errorId}\`_`,
  formatFixable: ({ error, followUp, hint, introduction }) =>
    formatFixableErrorReply(introduction, error, hint, { followUp }),
};

function formatFixableErrorReply(
  introduction: string,
  error: ErrorInfo,
  hint: string,
  options?: { readonly followUp?: string },
): string {
  const quoted = [
    error.message,
    "",
    "**How to fix**",
    hint,
    ...(error.id === undefined ? [] : ["", "**Error id:**", `\`${error.id}\``]),
  ]
    .flatMap((line) => line.split("\n"))
    .map((line) => (line.length > 0 ? `> ${line}` : "> "))
    .join("\n");
  return [
    `${introduction}.`,
    "",
    quoted,
    ...(options?.followUp === undefined ? [] : ["", options.followUp]),
  ].join("\n");
}

/**
 * Workspace-scoped projection of the Slack actor that produced
 * `message`, derived into a {@link SessionAuthContext}. Used by both
 * {@link defaultOnMessage} when
 * the customer hasn't supplied their own `onAppMention` /
 * `onDirectMessage`. Returns `null` when the message has no author.
 */
export function defaultSlackAuth(
  message: SlackMessage,
  ctx: SlackContext,
): SessionAuthContext | null {
  const author = message.author;
  if (!author) return null;

  return buildSlackAuthContext({
    actionToken: message.actionToken,
    channelId: ctx.slack.channelId,
    email: author.email,
    fullName: author.fullName,
    installationTeamId: message.installationTeamId,
    isBot: author.isBot,
    teamId: message.teamId,
    threadTs: ctx.slack.threadTs,
    userId: author.userId,
    userName: author.userName,
  });
}

export function defaultOnMessage(ctx: SlackContext, message: SlackMessage): SlackMentionResult {
  return { auth: defaultSlackAuth(message, ctx) };
}

type SlackMessageHook = NonNullable<SlackChannelConfig["onMessage"]>;

export function defaultOnMessageEdited(
  hooks: Pick<SlackChannelConfig, "onAppMention" | "onDirectMessage" | "onMessage">,
): NonNullable<SlackChannelConfig["onMessageEdited"]> {
  return (ctx, edit) => {
    const hook = editedMessageHook(hooks, ctx, edit.message);
    return hook === undefined ? null : hook(ctx, edit.message);
  };
}

function editedMessageHook(
  hooks: Pick<SlackChannelConfig, "onAppMention" | "onDirectMessage" | "onMessage">,
  ctx: SlackInboundMessageContext,
  message: SlackMessage,
): SlackMessageHook | undefined {
  if (message.raw.channel_type === "im") {
    return hooks.onDirectMessage ?? hooks.onMessage ?? defaultOnMessage;
  }
  if (ctx.isBotMentioned()) return hooks.onAppMention ?? hooks.onMessage ?? defaultOnMessage;
  if (ctx.slack.codeChannel) return hooks.onMessage ?? hooks.onAppMention ?? defaultOnMessage;
  return hooks.onMessage;
}

export async function defaultReceived(_message: SlackMessage, ctx: SlackContext): Promise<void> {
  await ctx.thread.startTyping("Thinking...");
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function slackSignInSurface(channel: SlackEventContext): SignInSurface {
  return {
    private: false,
    includeResponders: true,
    postUnrecordedEnding: false,
    posted: postedIn(channel.state, "pendingAuthMessageTs"),
    post: async () => undefined,
    postChallenge: async () => undefined,
    formatEnded: (signIn, data) =>
      buildAuthCompletedText({
        displayName: signIn.displayName,
        outcome: data.outcome,
        reason: data.reason,
      }),
    typing: (status) => showStatus(channel, status, { force: true }),
    async deliverPrivately(event) {
      const recipientUserId = slackUserIdForPrincipal(channel.state, event.principalId) ?? null;
      if (
        !recipientUserId ||
        !(event.url || event.instructions) ||
        channel.slack.codeChannel ||
        channel.slack.threadTs !== ""
      ) {
        return false;
      }
      const pending = channel.state.pendingAuthDirectMessages ?? {};
      if (pending[event.interactionId] !== undefined) return true;
      const { channelId } = channel.slack;
      const prompt = {
        displayName: event.displayName,
        instructions: event.instructions,
        requestedInChannelId: channelId && !channelId.startsWith("D") ? channelId : undefined,
        url: event.url,
        userCode: event.userCode,
      };
      let response: SlackApiResponse;
      try {
        response = await channel.slack.request("chat.postMessage", {
          blocks: buildAuthEphemeralBlocks(prompt),
          channel: recipientUserId,
          text: buildAuthEphemeralText(prompt),
          unfurl_links: false,
          unfurl_media: false,
        });
      } catch (error) {
        log.warn("Slack auth direct message delivery failed", { name: event.name, error });
        return false;
      }
      if (response.ok !== true) {
        log.warn("Slack auth direct message delivery failed", {
          name: event.name,
          error: response.error ?? "unknown_error",
        });
        return false;
      }
      const { channel: dmChannelId, ts } = response;
      if (typeof dmChannelId !== "string" || !dmChannelId || typeof ts !== "string" || !ts) {
        log.warn("Slack auth direct message has no channel or ts to edit", { name: event.name });
        return true;
      }
      channel.state.pendingAuthDirectMessages = {
        ...pending,
        [event.interactionId]: { channelId: dmChannelId, ts },
      };
      return true;
    },
    async postStatus(event, delivered, alreadyPosted = false) {
      if (delivered) return undefined;
      const recipientUserId = slackUserIdForPrincipal(channel.state, event.principalId) ?? null;
      let publicTs: string | undefined;
      if (event.responseId === undefined && !alreadyPosted) {
        try {
          const sent = await channel.thread.post(
            buildAuthRequiredPublicText({ displayName: event.displayName, recipientUserId }),
          );
          if (sent.id) publicTs = sent.id;
        } catch (error) {
          log.error("Slack auth public message delivery failed", { name: event.name, error });
        }
      }
      if (recipientUserId && (event.url || event.instructions)) {
        const target = slackSessionTargetOf(channel.slack);
        const cancel =
          event.responseId === undefined &&
          target.channelId &&
          (target.codeChannel || target.threadTs) &&
          event.turnId
            ? { ...target, turnId: event.turnId }
            : undefined;
        const prompt = {
          cancel,
          displayName: event.displayName,
          instructions: event.instructions,
          removeOnConnect: true,
          url: event.url,
          userCode: event.userCode,
        };
        try {
          await channel.thread.postEphemeral(recipientUserId, {
            blocks: buildAuthEphemeralBlocks(prompt),
            text: buildAuthEphemeralText(prompt),
          });
        } catch (error) {
          log.error("Slack auth ephemeral delivery failed", { name: event.name, error });
        }
      }
      return publicTs;
    },
    async edit(ts, text) {
      try {
        await channel.slack.request("chat.update", {
          channel: channel.slack.channelId,
          text,
          ts,
        });
      } catch (error) {
        log.error("Slack auth status edit failed", { error, ts });
      }
    },
    async settlePrivate(event, text) {
      const directMessages = channel.state.pendingAuthDirectMessages ?? {};
      const message = directMessages[event.interactionId];
      if (message === undefined) return;
      const target = { channel: message.channelId, ts: message.ts };
      let updatedOk = false;
      try {
        const updated = await channel.slack.request("chat.update", {
          ...target,
          blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
          text,
        });
        updatedOk = updated.ok === true;
        if (!updatedOk) {
          log.warn("Slack auth direct message edit failed", {
            name: event.name,
            error: updated.error ?? "unknown_error",
          });
        }
      } catch (error) {
        log.warn("Slack auth direct message edit failed", { name: event.name, error });
      }
      if (!updatedOk) {
        try {
          const deleted = await channel.slack.request("chat.delete", target);
          if (deleted.ok !== true) {
            log.warn("Slack auth direct message delete failed", {
              name: event.name,
              error: deleted.error ?? "unknown_error",
            });
          }
        } catch (error) {
          log.warn("Slack auth direct message delete failed", { name: event.name, error });
        }
      }
      const { [event.interactionId]: _removed, ...rest } = directMessages;
      channel.state.pendingAuthDirectMessages = rest;
    },
  };
}

export async function showSlackSignIn(event: SignIn, channel: SlackEventContext): Promise<void> {
  await showSignInPrompt(event, slackSignInSurface(channel));
}

export async function settleSlackSignIn(
  event: SignIn,
  settled: InteractionSettledData,
  channel: SlackEventContext,
): Promise<void> {
  await settleSignInPrompt(event, settled, slackSignInSurface(channel));
}

export function defaultInteractionEvents(
  approvalChannel: SlackApprovalChannelResolver | undefined,
  interactionCard: SlackInteractionCardChain,
): Pick<
  SlackChannelInternalEvents,
  "interaction.opened" | "interaction.settled" | "response.admitted" | "response.settled"
> {
  return {
    async "interaction.opened"({ data }, ctx) {
      const view = sessionTables(ctx.view);
      const batch = requestBatchOf(view, data);
      if (batch !== undefined) {
        await postRequestCards(batch, ctx, interactionCard, approvalChannel);
        return;
      }
      await showSignIn(view, data.interactionId, slackSignInSurface(ctx.channel));
    },

    async "response.admitted"({ data }, ctx) {
      const response = sessionTables(ctx.view).responses[data.responseId];
      if (response !== undefined) {
        await showAnswerChange(response.interactionId, ctx, interactionCard);
      }
    },

    async "response.settled"({ data }, ctx) {
      const view = sessionTables(ctx.view);
      const response = view.responses[data.responseId];
      if (response !== undefined) {
        await showAnswerChange(response.interactionId, ctx, interactionCard);
      }
      const refused = refusedAnswerOf(view, data);
      if (refused === undefined) return;
      try {
        await notifyRefusedResponder(refused, ctx.channel);
      } catch (error) {
        logError(log, "failed to tell a refused responder why", error, {
          interactionId: refused.interactionId,
        });
      }
    },

    async "interaction.settled"({ data }, ctx) {
      const view = sessionTables(ctx.view);
      if (signInOf(view, data.interactionId) !== undefined) {
        await settleSignIn(view, data, slackSignInSurface(ctx.channel));
        return;
      }
      await settleRequestCard(data.interactionId, ctx, interactionCard);
    },
  };
}

export function createDefaultSlackEvents(options?: {
  readonly streaming?: ResolvedSlackStreaming;
  readonly taskCard?: (card: TaskCard) => SlackTaskCardResult;
}): SlackChannelInternalEvents {
  const streaming = options?.streaming ?? resolveSlackStreaming(undefined);
  const taskCard = options?.taskCard;
  return {
    async "turn.paused"(event, ctx) {
      const { channel } = ctx;
      const turnId = event.data.turnId;
      await flushTaskCards(channel, turnId);
      if (streaming.enabled) {
        const blockedSnapshot =
          taskCard !== undefined && ctx.view !== undefined
            ? renderLatestTaskCardSnapshot(channel, sessionTables(ctx.view), turnId, taskCard)
            : undefined;
        const pausedTaskStream = await pauseSlackStream(channel, {
          blockedCard: blockedSnapshot?.card,
          turnId,
        });
        if (pausedTaskStream && blockedSnapshot !== undefined) {
          recordStreamedTaskCard(
            channel.state,
            turnId,
            blockedSnapshot.since,
            blockedSnapshot.card,
          );
        }
      }
      await hideStatus(channel);
    },

    async "delivery.settled"({ data }, { channel, view }) {
      const codeChannel = channel.slack.codeChannel || channel.state.codeChannel === true;
      if (data.outcome !== "ignored" || codeChannel || !idle(sessionTables(view))) return;
      await hideStatus(channel);
    },

    "model.settled"(event, ctx) {
      const turnId = event.scope?.turnId;
      if (turnId === undefined || waiting(sessionTables(ctx.view), turnId)?.on !== "work") return;
      const working = workingTaskNames(sessionTables(ctx.view), turnId);
      if (working.length > 0) showStatusBehindTurn(ctx, () => ({ text: waitingOnTasks(working) }));
    },

    "model.started"(event, ctx) {
      const { channel } = ctx;
      if (streaming.enabled) ensureStreamLifetimeTimer(channel);
      const turnId = event.scope?.turnId;
      if (turnId === undefined) return;
      const firstRun = turnsJustStarted.delete(channel.state);
      const pending = channel.state.pendingTaskResults;
      channel.state.pendingTaskResults = null;
      const results = pending?.turnId === turnId ? reviewingResults(pending.names) : undefined;
      showStatusBehindTurn(ctx, () => {
        const text = results ?? channel.state.threadStatus?.text ?? "Thinking...";
        return { text, force: !firstRun || text !== "Thinking..." };
      });
    },

    "turn.started"(event, ctx) {
      const { channel } = ctx;
      channel.state.pendingTaskResults = null;
      channel.state.pendingToolCallMessage = null;
      streamByState.delete(channel.state);
      resetSlackStreamRuntime(channel.state);
      if (
        channel.state.activeStream != null &&
        channel.state.activeStream.turnId !== event.data.turnId
      ) {
        channel.state.activeStream = null;
      }
      if (startsReplyTurn(event, ctx.view)) return;
      turnsJustStarted.add(channel.state);
      showStatusBehindTurn(ctx, () => ({ text: "Thinking...", force: true }));
    },

    "content.delta"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const found = deltaStream(channel.state, data, event.scope?.runId);
      if (found === undefined) return;
      const { kind, stream } = found;
      if (kind === "reasoning") {
        if (stream.reasoning === "") stream.reasoningShownAtMs = null;
        stream.reasoning += data.delta;
        showReasoning(ctx, stream);
        return;
      }
      if (kind !== "text") return;
      const before = stream.replyChars;
      stream.replyChars += data.delta.length;
      if (before === 0 && stream.replyChars > 0 && stream.rootGone === undefined) {
        stream.rootGone = checkThreadRootGone(channel);
      }
      if (streaming.enabled) {
        const turnId = event.scope?.turnId ?? ctx.session?.turn?.id;
        if (turnId !== undefined) {
          bufferStreamTextDelta(ctx, {
            delta: data.delta,
            partId: data.partId,
            streaming,
            turnId,
          });
        }
      }
      if (before < WRITING_REPLY_MIN_CHARS && stream.replyChars >= WRITING_REPLY_MIN_CHARS) {
        showStatusBehindTurn(ctx, () => ({ text: "Writing a reply..." }));
      }
    },

    "call.requested"({ data }, ctx) {
      const { channel } = ctx;
      const { capability, owner } = data;
      if ("callId" in owner) return;
      const narration = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      const counts = showsActivity(capability);
      if (!narration && !counts) return;
      if ("turnId" in owner) {
        const text = narration ?? callLabel(data);
        showStatusBehindTurn(ctx, () => ({ text }));
        return;
      }
      if (!("runId" in owner)) return;
      const stream = stepStream(channel.state, owner.runId);
      const label = callLabel(data);
      const calls =
        !narration && stream.calls
          ? { ...stream.calls, count: stream.calls.count + 1 }
          : { count: counts ? 1 : 0, label: narration ?? label, narrated: narration != null };
      stream.calls = calls;
      const text = calls.narrated ? calls.label : withMoreCalls(calls.label, calls.count);
      showStatusBehindTurn(ctx, () => ({ text }));
    },

    "call.started"(_event, ctx) {
      const { channel } = ctx;
      if (channel.state.agentSessionStatus?.status !== "suspended") return;
      const text = channel.state.threadStatus?.text ?? "Working...";
      showStatusBehindTurn(ctx, () => ({ force: true, text }));
    },

    "call.progress"({ data }, ctx) {
      const { channel } = ctx;
      const label = data.label;
      if (!label || madeInsideCall(ctx.view, data.callId)) return;
      if (heldWithin(lastStatusActivityAtMs(channel), Date.now())) return;
      showStatusBehindTurn(ctx, () => ({ text: label }));
    },

    "call.settled"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const { taskId, turnId } = event.scope ?? {};
      if (taskId !== undefined && turnId !== undefined && data.outcome !== "interrupted") {
        const task = sessionTables(ctx.view).tasks[taskId];
        const pending = channel.state.pendingTaskResults;
        const names = pending?.turnId === turnId ? pending.names : [];
        const name = task?.kind === "agent" ? task.name : null;
        channel.state.pendingTaskResults = { names: [...names, name], turnId };
      }
      if (data.label && !madeInsideCall(ctx.view, data.callId)) {
        const text = data.label;
        showStatusBehindTurn(ctx, () => ({ text }));
      }
    },

    async "content.completed"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      if (data.kind === "reasoning") {
        const stream = streamByState.get(channel.state);
        if (stream === undefined || stream.runId !== data.runId || typeof data.value !== "string")
          return;
        stream.reasoning = data.value;
        showReasoning(ctx, stream, { complete: true });
        stream.reasoning = "";
        return;
      }
      if (data.kind !== "text") return;
      const text = typeof data.value === "string" ? data.value : "";
      const turnId = event.scope?.turnId ?? ctx.session?.turn?.id;
      if (contentPhase(data.phase) === "narration") {
        channel.state.pendingToolCallMessage = text ? (firstNonEmptyLine(text) ?? null) : null;
        if (streaming.enabled && turnId !== undefined) {
          await flushStreamNarrationPart(channel, {
            partId: data.partId,
            streaming,
            text,
            turnId,
          });
        }
        return;
      }
      channel.state.pendingToolCallMessage = null;
      if (!text) {
        await clearStatus(channel);
        return;
      }
      const stream = streamByState.get(channel.state);
      const prefetched =
        stream !== undefined && stream.runId === data.runId ? stream.rootGone : undefined;
      if (prefetched !== undefined && stream !== undefined) stream.rootGone = undefined;
      const rootGone = prefetched ?? checkThreadRootGone(channel);
      await statusWritesSettled(channel, { dropPending: true });
      stopStatusKeepalive(channel.state);
      channel.state.threadStatus = null;
      await flushTaskCards(channel, turnId);
      const tables = ctx.view === undefined ? undefined : sessionTables(ctx.view);
      const active = channel.state.activeStream;
      const finishedSnapshot =
        streaming.enabled &&
        turnId !== undefined &&
        tables !== undefined &&
        active?.kind === "open" &&
        active.turnId === turnId &&
        active.hasTasks &&
        taskCard !== undefined
          ? renderLatestTaskCardSnapshot(channel, tables, turnId, taskCard, {
              requireAllTasksSettled: true,
              state: "finished",
            })
          : undefined;
      await deliverCompletedSlackReply(channel, text, {
        finalTaskCard: finishedSnapshot?.card,
        partId: data.partId,
        rootGone,
        turnId,
      });
    },

    async "turn.settled"({ data }, { channel }) {
      const notice =
        data.outcome === "failed" ? failureNotice(data, "turn", SLACK_FAILURE_NOTICE) : undefined;
      await clearStatus(channel, { clearTyping: notice === undefined });
      if (notice !== undefined) await channel.thread.post(notice);
    },

    async "session.ended"({ data }, { channel }) {
      const status = channel.state.agentSessionStatus?.status;
      if (status === "processing" || status === "suspended") await clearStatus(channel);
      const notice = failureNotice(
        data,
        {
          followUp: "Start a new thread to continue — I can't pick this one back up.",
          restart: "thread",
        },
        SLACK_FAILURE_NOTICE,
      );
      if (notice !== undefined) await channel.thread.post(notice);
    },
  };
}

export const defaultEvents: SlackChannelInternalEvents = createDefaultSlackEvents();
