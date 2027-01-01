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
import {
  slackSessionTargetOf,
  slackSessionToken,
  type SlackApiResponse,
} from "#channels/slack/api.js";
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
import type { SlackInteractionCardChain, SlackStatusChain } from "#channels/slack/renderers.js";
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
  resolveSlackStatus,
  showResolvedStatus,
  showStatus,
  showStatusBehindTurn,
  statusWritesSettled,
  stopStatusKeepalive,
  threadDefaultText,
  touchStatusActivity,
} from "#channels/slack/thread-status.js";
import {
  heldWithin,
  LiveTurnStatus,
  THINKING_STATUS,
  type LiveStatusShownCheck,
} from "#channel/live-status.js";
import { startsReplyTurn } from "#channel/reply-turn.js";

const log = createLogger("slack.defaults");

interface StepStream {
  calls: { readonly count: number; readonly label: string; readonly narrated: boolean } | null;
  rootGone?: Promise<boolean>;
  readonly runId: string;
}
const streamByState = new WeakMap<SlackChannelState, StepStream>();
const liveByState = new WeakMap<SlackChannelState, LiveTurnStatus>();

function liveStatus(state: SlackChannelState): LiveTurnStatus {
  let live = liveByState.get(state);
  if (live === undefined) {
    live = new LiveTurnStatus({ maxLength: SLACK_TYPING_STATUS_MAX_LENGTH });
    liveByState.set(state, live);
  }
  return live;
}

function stepStream(state: SlackChannelState, runId: string): StepStream {
  liveStatus(state).enter(runId);
  const current = streamByState.get(state);
  if (current?.runId === runId) return current;
  const fresh: StepStream = { calls: null, runId };
  streamByState.set(state, fresh);
  return fresh;
}

function slackStatusShown(ctx: ChannelEventContext<SlackEventContext>): LiveStatusShownCheck {
  return {
    alreadyShown: (piece) => truncateTypingStatus(piece) === ctx.channel.state.threadStatus?.text,
  };
}

function queueStatus(
  ctx: ChannelEventContext<SlackEventContext>,
  status: SlackStatusChain | undefined,
  turnId: string,
  spec: () => { readonly text: string; readonly force?: boolean },
  runId?: string | null,
): void {
  const rawSpec = status === undefined ? undefined : spec;
  const cached = {
    value: undefined as { readonly text: string; readonly force?: boolean } | undefined,
  };
  const readRaw = () => (cached.value ??= (rawSpec ?? spec)());
  showStatusBehindTurn(
    ctx,
    () => {
      const { force, text } = readRaw();
      const resolved = resolveSlackStatus(
        status,
        { channel: ctx.channel, phase: "working", turnId, view: ctx.view },
        text,
      );
      if (resolved === undefined) return { force, text };
      return { ...resolved, ...(force !== undefined && { force }) };
    },
    {
      bumpActivity: status === undefined,
      ...(rawSpec !== undefined && { rawSpec: readRaw }),
      ...(runId !== undefined && { runId }),
    },
  );
}

function showLiveStatus(
  ctx: ChannelEventContext<SlackEventContext>,
  status: SlackStatusChain | undefined,
  turnId: string,
  text: string | undefined,
) {
  if (text !== undefined) queueStatus(ctx, status, turnId, () => ({ text }));
}

function madeInsideCall(view: SessionView, callId: string): boolean {
  const owner = sessionTables(view).calls[callId]?.owner;
  return owner !== undefined && "callId" in owner;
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

function slackSignInSurface(
  channel: SlackEventContext,
  status?: SlackStatusChain,
  turnContext?: { readonly turnId: string; readonly view: SessionView },
): SignInSurface {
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
    typing: (text) => {
      const resolved =
        turnContext === undefined
          ? undefined
          : resolveSlackStatus(
              status,
              { channel, phase: "working", turnId: turnContext.turnId, view: turnContext.view },
              text,
            );
      return resolved === undefined
        ? showStatus(channel, text, { force: true })
        : showResolvedStatus(channel, resolved, { defaultText: text, force: true });
    },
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
      let ephemeralDelivered = false;
      if (recipientUserId && (event.url || event.instructions)) {
        const baseTarget = slackSessionTargetOf(channel.slack);
        const activeToken = channel.continuation?.token;
        const target =
          activeToken !== undefined && activeToken !== slackSessionToken(baseTarget)
            ? { ...baseTarget, continuationToken: activeToken }
            : baseTarget;
        const cancel =
          event.responseId === undefined &&
          target.channelId &&
          (target.codeChannel || target.threadTs || target.continuationToken) &&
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
          ephemeralDelivered = true;
        } catch (error) {
          log.error("Slack auth ephemeral delivery failed", { name: event.name, error });
        }
      }
      if (ephemeralDelivered || event.responseId !== undefined || alreadyPosted) {
        return undefined;
      }
      try {
        const sent = await channel.thread.post(
          buildAuthRequiredPublicText({ displayName: event.displayName, recipientUserId: null }),
        );
        return sent.id || undefined;
      } catch (error) {
        log.error("Slack auth public message delivery failed", { name: event.name, error });
        return undefined;
      }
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
  status?: SlackStatusChain,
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
      const signIn = signInOf(view, data.interactionId);
      if (signIn !== undefined) {
        await settleSignIn(
          view,
          data,
          slackSignInSurface(ctx.channel, status, {
            turnId: signIn.turnId ?? ctx.session?.turn?.id ?? "",
            view: ctx.view,
          }),
        );
        return;
      }
      await settleRequestCard(data.interactionId, ctx, interactionCard);
    },
  };
}

export function createDefaultSlackEvents(status?: SlackStatusChain): SlackChannelInternalEvents {
  return {
    async "turn.paused"({ data }, ctx) {
      const resolved = resolveSlackStatus(
        status,
        { channel: ctx.channel, phase: "paused", turnId: data.turnId, view: ctx.view },
        null,
      );
      await hideStatus(ctx.channel, resolved);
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
      if (working.length > 0)
        queueStatus(
          ctx,
          status,
          turnId,
          () => ({ text: waitingOnTasks(working) }),
          event.scope?.runId,
        );
    },

    "model.started"(event, ctx) {
      const { channel } = ctx;
      const turnId = event.scope?.turnId;
      if (turnId === undefined) return;
      const pending = channel.state.pendingTaskResults;
      channel.state.pendingTaskResults = null;
      const results = pending?.turnId === turnId ? reviewingResults(pending.names) : undefined;
      queueStatus(
        ctx,
        status,
        turnId,
        () => ({ text: results ?? threadDefaultText(channel) ?? THINKING_STATUS }),
        null,
      );
    },

    "turn.started"(event, ctx) {
      const { channel } = ctx;
      channel.state.pendingTaskResults = null;
      channel.state.pendingToolCallMessage = null;
      streamByState.delete(channel.state);
      liveStatus(channel.state).reset();
      if (startsReplyTurn(event, ctx.view)) return;
      queueStatus(ctx, status, event.data.turnId, () => ({ text: THINKING_STATUS, force: true }));
    },

    "content.delta"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const runId = event.scope?.runId;
      if (runId !== undefined && data.kind !== undefined) stepStream(channel.state, runId);
      const live = liveStatus(channel.state).delta(data, runId, slackStatusShown(ctx));
      if (live === undefined) return;
      if (live.startedReply) {
        const stream = streamByState.get(channel.state);
        if (stream !== undefined && stream.rootGone === undefined) {
          stream.rootGone = checkThreadRootGone(channel);
        }
      }
      showLiveStatus(ctx, status, event.scope?.turnId ?? ctx.session?.turn?.id ?? "", live.status);
    },

    "call.requested"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const { capability, owner } = data;
      if ("callId" in owner) return;
      const narration = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      const counts = showsActivity(capability);
      if (!narration && !counts) return;
      const turnId = event.scope?.turnId ?? ctx.session?.turn?.id ?? "";
      if ("turnId" in owner) {
        const text = narration ?? callLabel(data);
        if (
          status !== undefined &&
          resolveSlackStatus(status, { channel, phase: "working", turnId, view: ctx.view }, text)
            ?.text !== null
        ) {
          touchStatusActivity(channel);
        }
        queueStatus(ctx, status, turnId, () => ({ text }), null);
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
      if (
        status !== undefined &&
        resolveSlackStatus(status, { channel, phase: "working", turnId, view: ctx.view }, text)
          ?.text !== null
      ) {
        touchStatusActivity(channel);
      }
      queueStatus(ctx, status, turnId, () => ({ text }), owner.runId);
    },

    "call.started"(event, ctx) {
      const { channel } = ctx;
      const turnId = event.scope?.turnId ?? ctx.session?.turn?.id ?? "";
      const paused =
        channel.state.agentSessionStatus?.status === "suspended" ||
        channel.state.threadStatus?.paused === true ||
        (channel.state.threadStatus?.atMs === 0 && channel.state.threadStatus.text.length > 0);
      if (!paused || waiting(sessionTables(ctx.view), turnId)?.on === "interaction") {
        return;
      }
      const text = threadDefaultText(channel) ?? "Working...";
      queueStatus(ctx, status, turnId, () => ({ force: true, text }));
    },

    "call.progress"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const label = data.label;
      if (!label || madeInsideCall(ctx.view, data.callId)) return;
      if (heldWithin(lastStatusActivityAtMs(channel), Date.now())) return;
      queueStatus(ctx, status, event.scope?.turnId ?? ctx.session?.turn?.id ?? "", () => ({
        text: label,
      }));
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
        queueStatus(
          ctx,
          status,
          turnId ?? ctx.session?.turn?.id ?? "",
          () => ({ text }),
          event.scope?.runId ?? null,
        );
      }
    },

    async "content.completed"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      if (data.kind === "reasoning") {
        showLiveStatus(
          ctx,
          status,
          event.scope?.turnId ?? ctx.session?.turn?.id ?? "",
          liveStatus(channel.state).reasoningCompleted(
            data.runId,
            data.value,
            slackStatusShown(ctx),
          ),
        );
        return;
      }
      if (data.kind !== "text") return;
      const text = typeof data.value === "string" ? data.value : "";
      if (contentPhase(data.phase) === "narration") {
        channel.state.pendingToolCallMessage = text ? (firstNonEmptyLine(text) ?? null) : null;
        return;
      }
      channel.state.pendingToolCallMessage = null;
      if (!text) {
        const resolved = resolveSlackStatus(
          status,
          {
            channel,
            phase: "settled",
            turnId: event.scope?.turnId ?? ctx.session?.turn?.id ?? "",
            view: ctx.view,
          },
          null,
        );
        await clearStatus(channel, { resolved });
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
      await deliverCompletedSlackReply(channel, text, { rootGone, turnId: ctx.session.turn.id });
    },

    async "turn.settled"({ data }, ctx) {
      const { channel } = ctx;
      const notice =
        data.outcome === "failed" ? failureNotice(data, "turn", SLACK_FAILURE_NOTICE) : undefined;
      const resolved = resolveSlackStatus(
        status,
        { channel, phase: "settled", turnId: data.turnId, view: ctx.view },
        null,
      );
      await clearStatus(channel, { clearTyping: notice === undefined, resolved });
      if (notice !== undefined) await channel.thread.post(notice);
    },

    async "session.ended"({ data }, { channel }) {
      if (channel.state.agentSessionStatus != null) await clearStatus(channel);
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
