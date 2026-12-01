import { refusedAnswerOf, requestBatchOf } from "#channel/interaction-prompts.js";
import { reasoningStatus } from "#channel/reasoning-status.js";
import { signInOf, type SignIn } from "#channel/sign-in.js";
import { workingTaskNames } from "#channel/task-card.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger, formatErrorHint, logError } from "#internal/logging.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { InteractionSettledData } from "#protocol/session-events/families/interaction.js";
import { displayName } from "#protocol/session-projection/display-name.js";
import { callLabel, showsActivity, waiting } from "#protocol/session-projection/selectors.js";
import { sessionTables, type SessionView } from "#protocol/session-projection/session-view.js";
import { errorHintOf } from "#public/channels/reply.js";
import { slackSessionTargetOf } from "#public/channels/slack/api.js";
import { buildSlackAuthContext, slackUserIdForPrincipal } from "#public/channels/slack/auth.js";
import {
  buildAuthCompletedText,
  buildAuthEphemeralBlocks,
  buildAuthEphemeralText,
  buildAuthRequiredPublicText,
} from "#public/channels/slack/connections.js";
import type { SlackMessage } from "#public/channels/slack/inbound.js";
import {
  SLACK_TYPING_STATUS_MAX_LENGTH,
  truncateTypingStatus,
} from "#public/channels/slack/limits.js";
import type { SlackInteractionCardChain } from "#public/channels/slack/renderers.js";
import {
  checkThreadRootGone,
  deliverCompletedSlackReply,
} from "#public/channels/slack/reply-delivery.js";
import {
  notifyRefusedResponder,
  postRequestCards,
  settleRequestCard,
  showAnswerChange,
} from "#public/channels/slack/request-cards.js";
import type {
  SlackApprovalChannelResolver,
  SlackChannelConfig,
  SlackChannelInternalEvents,
  SlackChannelState,
  SlackContext,
  SlackEventContext,
  SlackMentionResult,
} from "#public/channels/slack/slackChannel.js";
import {
  clearStatus,
  hideStatus,
  showStatus,
  showStatusBehindTurn,
  statusWritesSettled,
} from "#public/channels/slack/thread-status.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";

const log = createLogger("slack.defaults");
const STATUS_HOLD_MS = 3_000;
const WRITING_REPLY_MIN_CHARS = 280;

interface StepStream {
  calls: { readonly count: number; readonly label: string; readonly narrated: boolean } | null;
  readonly partKinds: Map<string, string>;
  reasoning: string;
  reasoningShownAtMs: number | null;
  replyChars: number;
  rootGone?: Promise<boolean>;
  readonly runId: string;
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

const heldWithin = (atMs: number | null | undefined, now: number) =>
  atMs != null && now - atMs >= 0 && now - atMs < STATUS_HOLD_MS;

const madeInsideCall = (view: SessionView, callId: string) => {
  const owner = sessionTables(view).calls[callId]?.owner;
  return owner !== undefined && "callId" in owner;
};

async function showReasoning(
  channel: SlackEventContext,
  stream: StepStream,
  complete?: boolean,
): Promise<void> {
  const piece = reasoningStatus(stream.reasoning, {
    complete,
    maxLength: SLACK_TYPING_STATUS_MAX_LENGTH,
  });
  if (!piece || truncateTypingStatus(piece) === channel.state.threadStatus?.text) return;
  const now = Date.now();
  if (heldWithin(stream.reasoningShownAtMs, now)) return;
  await showStatus(channel, piece);
  stream.reasoningShownAtMs = now;
}

function formatErrorReply(intro: string, followUp: string, error: ErrorInfo | undefined): string {
  const hint = error?.hint;
  if (error !== undefined && hint !== undefined) {
    const quoted = [
      error.message,
      "",
      "**How to fix**",
      hint,
      ...(error.id === undefined ? [] : ["", "**Error id:**", `\`${error.id}\``]),
    ]
      .flatMap((l) => l.split("\n"))
      .map((l) => (l.length > 0 ? `> ${l}` : "> "))
      .join("\n");
    return [`${intro}.`, "", quoted, ...(followUp ? ["", followUp] : [])].join("\n");
  }
  const summary = formatErrorHint(errorHintOf(error));
  return [
    `${intro}${summary}.`,
    "",
    followUp || "Please try again, rephrase, or reach out if it keeps failing.",
    ...(error?.id ? ["", `_Error id: \`${error.id}\`_`] : []),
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

export function defaultOnMessageEdited(
  hooks: Pick<SlackChannelConfig, "onAppMention" | "onDirectMessage" | "onMessage">,
): NonNullable<SlackChannelConfig["onMessageEdited"]> {
  return (ctx, edit) => {
    const hook =
      edit.message.raw.channel_type === "im"
        ? (hooks.onDirectMessage ?? hooks.onMessage ?? defaultOnMessage)
        : ctx.isBotMentioned()
          ? (hooks.onAppMention ?? hooks.onMessage ?? defaultOnMessage)
          : ctx.slack.codeChannel
            ? (hooks.onMessage ?? hooks.onAppMention ?? defaultOnMessage)
            : hooks.onMessage;
    return hook ? hook(ctx, edit.message) : null;
  };
}

export async function defaultReceived(_message: SlackMessage, ctx: SlackContext): Promise<void> {
  await ctx.thread.startTyping("Thinking...");
}

export async function showSlackSignIn(event: SignIn, channel: SlackEventContext): Promise<void> {
  const { displayName: provider, instructions, url, userCode } = event;
  const recipientUserId = slackUserIdForPrincipal(channel.state, event.principalId) ?? null;

  if (
    recipientUserId &&
    (url || instructions) &&
    !channel.slack.codeChannel &&
    channel.slack.threadTs === "" &&
    (await showSlackSignInDirectMessage(event, recipientUserId, channel))
  ) {
    return;
  }

  const pending = channel.state.pendingAuthMessageTs ?? {};
  if (event.responseId === undefined && pending[event.name] === undefined) {
    try {
      const sent = await channel.thread.post(
        buildAuthRequiredPublicText({ displayName: provider, recipientUserId }),
      );
      if (sent.id) channel.state.pendingAuthMessageTs = { ...pending, [event.name]: sent.id };
    } catch (error) {
      log.error("Slack auth public message delivery failed", { error, name: event.name });
    }
  }

  if (recipientUserId && (url || instructions)) {
    const target = slackSessionTargetOf(channel.slack);
    const cancel =
      event.responseId === undefined &&
      target.channelId &&
      (target.codeChannel || target.threadTs) &&
      event.turnId
        ? { ...target, turnId: event.turnId }
        : undefined;
    const prompt = { cancel, displayName: provider, instructions, url, userCode };
    try {
      await channel.thread.postEphemeral(recipientUserId, {
        blocks: buildAuthEphemeralBlocks(prompt),
        text: buildAuthEphemeralText(prompt),
      });
    } catch (error) {
      log.error("Slack auth ephemeral delivery failed", { error, name: event.name });
    }
  }
}

async function showSlackSignInDirectMessage(
  event: SignIn,
  recipientUserId: string,
  channel: SlackEventContext,
): Promise<boolean> {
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
  try {
    const res = await channel.slack.request("chat.postMessage", {
      blocks: buildAuthEphemeralBlocks(prompt),
      channel: recipientUserId,
      text: buildAuthEphemeralText(prompt),
      unfurl_links: false,
      unfurl_media: false,
    });
    if (res.ok !== true) {
      log.warn("Slack auth direct message delivery failed", {
        error: res.error ?? "unknown_error",
        name: event.name,
      });
      return false;
    }
    if (typeof res.channel === "string" && res.channel && typeof res.ts === "string" && res.ts) {
      channel.state.pendingAuthDirectMessages = {
        ...pending,
        [event.interactionId]: { channelId: res.channel, ts: res.ts },
      };
    } else {
      log.warn("Slack auth direct message has no channel or ts to edit", { name: event.name });
    }
    return true;
  } catch (error) {
    log.warn("Slack auth direct message delivery failed", { error, name: event.name });
    return false;
  }
}

export async function settleSlackSignIn(
  event: SignIn,
  settled: InteractionSettledData,
  channel: SlackEventContext,
): Promise<void> {
  if (settled.outcome === "accepted" && event.responseId === undefined) {
    await showStatus(channel, `Connected to ${event.displayName}. Resuming...`, { force: true });
  }
  const text = buildAuthCompletedText({
    displayName: event.displayName,
    outcome: settled.outcome,
    reason: settled.reason,
  });

  const dms = channel.state.pendingAuthDirectMessages ?? {};
  const dm = dms[event.interactionId];
  if (dm) {
    const target = { channel: dm.channelId, ts: dm.ts };
    let edited = false;
    try {
      const updated = await channel.slack.request("chat.update", {
        ...target,
        blocks: [{ text: { text, type: "mrkdwn" }, type: "section" }],
        text,
      });
      edited = updated.ok === true;
      if (!edited)
        log.warn("Slack auth direct message edit failed", {
          error: updated.error ?? "unknown_error",
          name: event.name,
        });
    } catch (error) {
      log.warn("Slack auth direct message edit failed", { error, name: event.name });
    }
    if (!edited) {
      try {
        const del = await channel.slack.request("chat.delete", target);
        if (del.ok !== true)
          log.warn("Slack auth direct message delete failed", {
            error: del.error ?? "unknown_error",
            name: event.name,
          });
      } catch (error) {
        log.warn("Slack auth direct message delete failed", { error, name: event.name });
      }
    }
    const { [event.interactionId]: _, ...rest } = dms;
    channel.state.pendingAuthDirectMessages = rest;
  }

  const pending = channel.state.pendingAuthMessageTs ?? {};
  const ts = pending[event.name];
  if (!ts) return;
  try {
    await channel.slack.request("chat.update", { channel: channel.slack.channelId, text, ts });
  } catch (error) {
    log.error("Slack auth status edit failed", { error, name: event.name });
  }
  const { [event.name]: _, ...rest } = pending;
  channel.state.pendingAuthMessageTs = rest;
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
      if (batch) {
        await postRequestCards(batch, ctx, interactionCard, approvalChannel);
        return;
      }
      const signIn = signInOf(view, data.interactionId);
      if (signIn && signIn.waitsOn === undefined) await showSlackSignIn(signIn, ctx.channel);
    },
    async "response.admitted"({ data }, ctx) {
      const res = sessionTables(ctx.view).responses[data.responseId];
      if (res) await showAnswerChange(res.interactionId, ctx, interactionCard);
    },
    async "response.settled"({ data }, ctx) {
      const view = sessionTables(ctx.view);
      const res = view.responses[data.responseId];
      if (res) await showAnswerChange(res.interactionId, ctx, interactionCard);
      const refused = refusedAnswerOf(view, data);
      if (!refused) return;
      try {
        await notifyRefusedResponder(refused, ctx.channel);
      } catch (error) {
        logError(log, "failed to tell a refused responder why", error, {
          interactionId: refused.interactionId,
        });
      }
    },
    async "interaction.settled"({ data }, ctx) {
      const signIn = signInOf(sessionTables(ctx.view), data.interactionId);
      if (signIn) {
        if (signIn.waitsOn === undefined) await settleSlackSignIn(signIn, data, ctx.channel);
        return;
      }
      await settleRequestCard(data.interactionId, ctx, interactionCard);
    },
  };
}

export const defaultEvents: SlackChannelInternalEvents = {
  async "turn.paused"(_event, { channel }) {
    await hideStatus(channel);
  },
  async "model.settled"(event, ctx) {
    const turnId = event.scope?.turnId;
    if (!turnId || waiting(sessionTables(ctx.view), turnId)?.on !== "work") return;
    const working = workingTaskNames(sessionTables(ctx.view), turnId);
    if (working.length === 0) return;
    const label =
      working.length === 1 && working[0] !== AGENT_TOOL_NAME
        ? `Waiting on ${displayName(working[0]!)}...`
        : working.length === 1
          ? "Waiting on a task..."
          : `Waiting on ${working.length} tasks...`;
    await showStatus(ctx.channel, label);
  },
  "model.started"(event, ctx) {
    const { channel } = ctx;
    const turnId = event.scope?.turnId;
    if (!turnId) return;
    const firstRun = turnsJustStarted.delete(channel.state);
    const pending = channel.state.pendingTaskResults;
    channel.state.pendingTaskResults = null;
    const names = pending?.turnId === turnId ? pending.names : undefined;
    const first = names?.[0];
    const results =
      names === undefined
        ? undefined
        : first != null && first !== AGENT_TOOL_NAME && names.every((n) => n === first)
          ? `Reviewing ${displayName(first)}'s results...`
          : "Reviewing results...";
    showStatusBehindTurn(ctx, () => {
      const text = results ?? channel.state.threadStatus?.text ?? "Thinking...";
      return { force: !firstRun || text !== "Thinking...", text };
    });
  },
  "turn.started"(_event, ctx) {
    const { channel } = ctx;
    channel.state.pendingTaskResults = null;
    channel.state.pendingToolCallMessage = null;
    streamByState.delete(channel.state);
    turnsJustStarted.add(channel.state);
    showStatusBehindTurn(ctx, () => ({ force: true, text: "Thinking..." }));
  },
  async "content.delta"(event, ctx) {
    const { data } = event;
    const { channel } = ctx;
    const runId = event.scope?.runId;
    let stream: StepStream | undefined;
    let kind: string | undefined;
    if (runId !== undefined && data.kind !== undefined) {
      stream = stepStream(channel.state, runId);
      stream.partKinds.set(data.partId, data.kind);
      kind = data.kind;
    } else {
      stream = streamByState.get(channel.state);
      kind = stream?.partKinds.get(data.partId);
    }
    if (!stream || !kind) return;
    if (kind === "reasoning") {
      if (stream.reasoning === "") stream.reasoningShownAtMs = null;
      stream.reasoning += data.delta;
      await showReasoning(channel, stream);
      return;
    }
    if (kind !== "text") return;
    const before = stream.replyChars;
    stream.replyChars += data.delta.length;
    if (before === 0 && stream.replyChars > 0 && stream.rootGone === undefined) {
      stream.rootGone = checkThreadRootGone(channel);
    }
    if (before < WRITING_REPLY_MIN_CHARS && stream.replyChars >= WRITING_REPLY_MIN_CHARS) {
      await showStatus(channel, "Writing a reply...");
    }
  },
  async "call.requested"({ data }, { channel }) {
    if ("callId" in data.owner) return;
    const narration = channel.state.pendingToolCallMessage;
    channel.state.pendingToolCallMessage = null;
    const counts = showsActivity(data.capability);
    if (!narration && !counts) return;
    if ("turnId" in data.owner) {
      await showStatus(channel, narration ?? callLabel(data));
      return;
    }
    if (!("runId" in data.owner)) return;
    const stream = stepStream(channel.state, data.owner.runId);
    const calls =
      !narration && stream.calls
        ? { ...stream.calls, count: stream.calls.count + 1 }
        : {
            count: counts ? 1 : 0,
            label: narration ?? callLabel(data),
            narrated: narration != null,
          };
    stream.calls = calls;
    await showStatus(
      channel,
      calls.narrated || calls.count <= 1 ? calls.label : `${calls.label} +${calls.count - 1} more`,
    );
  },
  async "call.progress"({ data }, ctx) {
    if (!data.label || madeInsideCall(ctx.view, data.callId)) return;
    if (!heldWithin(ctx.channel.state.threadStatus?.atMs, Date.now()))
      await showStatus(ctx.channel, data.label);
  },
  async "call.settled"(event, ctx) {
    const { data } = event;
    const { taskId, turnId } = event.scope ?? {};
    if (taskId && turnId && data.outcome !== "interrupted") {
      const task = sessionTables(ctx.view).tasks[taskId];
      const pending = ctx.channel.state.pendingTaskResults;
      const names = pending?.turnId === turnId ? pending.names : [];
      ctx.channel.state.pendingTaskResults = {
        names: [...names, task?.kind === "agent" ? task.name : null],
        turnId,
      };
    }
    if (data.label && !madeInsideCall(ctx.view, data.callId))
      await showStatus(ctx.channel, data.label);
  },
  async "content.completed"({ data }, ctx) {
    const { channel } = ctx;
    if (data.kind === "reasoning") {
      const stream = streamByState.get(channel.state);
      if (!stream || stream.runId !== data.runId || typeof data.value !== "string") return;
      stream.reasoning = data.value;
      await showReasoning(channel, stream, true);
      stream.reasoning = "";
      return;
    }
    if (data.kind !== "text") return;
    const text = typeof data.value === "string" ? data.value : "";
    if (contentPhase(data.phase) === "narration") {
      channel.state.pendingToolCallMessage =
        text
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? null;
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
    await statusWritesSettled(channel);
    channel.state.threadStatus = null;
    await deliverCompletedSlackReply(channel, text, {
      rootGone,
      turnId: ctx.session.turn.id,
    });
  },
  async "turn.settled"({ data }, { channel }) {
    await statusWritesSettled(channel);
    if (data.outcome !== "failed") {
      await clearStatus(channel);
      return;
    }
    if (channel.state.codeChannel) await clearStatus(channel);
    await channel.thread.post(
      formatErrorReply("I hit an error while handling your request", "", data.error),
    );
  },
  async "session.ended"({ data }, { channel }) {
    if (data.outcome !== "failed") return;
    await channel.thread.post(
      formatErrorReply(
        "This session couldn't recover from an error",
        "Start a new thread to continue — I can't pick this one back up.",
        data.error,
      ),
    );
  },
};
