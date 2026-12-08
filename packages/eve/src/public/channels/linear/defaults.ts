import { sessionTables } from "#protocol/session-projection/session-view.js";
import { nextPrompt } from "#protocol/session-projection/public-view.js";
import { signInEndedText, signInOf } from "#channel/sign-in.js";
import { callLabel, queue, showsActivity } from "#protocol/session-projection/selectors.js";
import { failureNotice } from "#public/channels/reply.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import { promptQueue } from "#channel/prompt-queue.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import type { SessionAuthContext } from "#channel/types.js";

import { createLinearAgentActivity, type LinearApiOptions } from "#public/channels/linear/api.js";
import type { LinearChannelCredentials } from "#public/channels/linear/auth.js";
import {
  linearInteractionSignal,
  renderLinearInteractions,
  renderLinearPromptReminder,
} from "#public/channels/linear/hitl.js";
import type { LinearAgentSessionEvent, LinearUser } from "#public/channels/linear/inbound.js";
import type { SessionContext } from "#public/definitions/callback-context.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import type {
  LinearChannelEvents,
  LinearChannelState,
  LinearEventContext,
  LinearInboundResult,
  LinearSessionContext,
} from "#public/channels/linear/linearChannel.js";
import { startsReplyTurn } from "#channel/reply-turn.js";

/** Default Linear auth projection for Agent Session webhook actors. */
export function defaultLinearAuth(event: LinearAgentSessionEvent): SessionAuthContext {
  const user = event.agentActivity?.user ?? event.agentSession.creator;
  const userId =
    event.agentActivity?.userId ?? event.agentSession.creatorId ?? user?.id ?? "unknown";
  const attributes: Record<string, string> = {
    action: event.action,
    agent_session_id: event.agentSession.id,
    organization_id: event.organizationId ?? event.agentSession.organizationId ?? "",
  };
  if (event.delivery.id !== undefined) attributes.delivery_id = event.delivery.id;
  if (event.agentSession.issueId !== undefined && event.agentSession.issueId !== null) {
    attributes.issue_id = event.agentSession.issueId;
  }
  if (event.agentSession.issue?.identifier !== undefined) {
    attributes.issue_identifier = event.agentSession.issue.identifier;
  }
  if (user !== undefined) {
    const label = linearUserLabel(user);
    if (label !== undefined) attributes.user = label;
  }

  return {
    attributes,
    authenticator: "linear-agent-webhook",
    issuer: event.organizationId ? `linear:${event.organizationId}` : "linear",
    principalId: `linear:${userId}`,
    principalType: "user",
    subject: userId,
  };
}

export function defaultOnAgentSession(
  _ctx: LinearSessionContext,
  event: LinearAgentSessionEvent,
): LinearInboundResult {
  if (event.action !== "created" && event.action !== "prompted") return null;
  return { auth: defaultLinearAuth(event) };
}

interface LinearDefaultEventOptions {
  readonly api?: LinearApiOptions;
  readonly credentials?: LinearChannelCredentials;
}

export function createDefaultEvents(options: LinearDefaultEventOptions = {}): LinearChannelEvents {
  const justShown = new WeakMap<LinearChannelState, string>();

  async function showPrompt(
    channel: LinearEventContext,
    request: Interaction,
    body: string,
  ): Promise<void> {
    await postActivity(
      channel,
      options,
      { body, type: "elicitation" },
      linearInteractionSignal([request]),
    );
  }

  const prompts = promptQueue<LinearEventContext>((channel, request) =>
    showPrompt(channel, request, renderLinearInteractions([request])),
  );

  return {
    async "turn.started"(event, { channel, view }) {
      channel.state.pendingToolCallMessage = null;
      if (startsReplyTurn(event, view)) return;
      await postActivity(
        channel,
        options,
        {
          body: "Working on this.",
          type: "thought",
        },
        {
          ephemeral: true,
        },
      );
    },

    async "call.requested"({ data }, { channel }) {
      if ("callId" in data.owner) return;
      const buffered = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      if (buffered) {
        await postActivity(
          channel,
          options,
          {
            body: buffered,
            type: "thought",
          },
          {
            ephemeral: true,
          },
        );
        return;
      }
      if (!showsActivity(data.capability)) return;
      await postActivity(
        channel,
        options,
        {
          action: callLabel(data),
          parameter: actionParameter({ input: data.input }),
          type: "action",
        },
        {
          ephemeral: true,
        },
      );
    },

    async "interaction.opened"(fact, ctx) {
      const { data } = fact;
      const { channel } = ctx;
      const event = signInOf(sessionTables(ctx.view), data.interactionId);
      if (event === undefined || event.waitsOn !== undefined) return;
      const { displayName, url } = event;
      const userId = linearUserId(ctx);
      let authSignal: Parameters<typeof postActivity>[3];
      if (url !== undefined) {
        const signalMetadata: Record<string, string> = { providerName: displayName, url };
        if (userId !== undefined) signalMetadata.userId = userId;
        authSignal = { signal: "auth", signalMetadata };
      }
      await postActivity(
        channel,
        options,
        {
          body: authorizationRequiredBody({
            displayName,
            instructions: event.instructions,
            userCode: event.userCode,
          }),
          type: "elicitation",
        },
        authSignal,
      );
    },

    async committed(line, ctx) {
      const { channel, view } = ctx;
      if (line.facts.some((fact) => fact.type === "delivery.admitted")) {
        justShown.delete(channel.state);
      }
      const shownBefore = channel.state.shownPromptId;
      await prompts(line, ctx);
      const shownAfter = channel.state.shownPromptId;
      if (shownAfter === undefined) {
        justShown.delete(channel.state);
        return;
      }
      if (shownAfter !== shownBefore) {
        justShown.set(channel.state, shownAfter);
        return;
      }
      if (!line.facts.some((fact) => fact.type === "turn.paused")) return;
      if (justShown.get(channel.state) === shownAfter) {
        justShown.delete(channel.state);
        return;
      }
      const first = nextPrompt(view);
      if (first === undefined || first.interactionId !== shownAfter) return;
      const tables = sessionTables(view);
      const interaction = tables.interactions[first.interactionId];
      const latest = queue(tables).at(-1);
      if (
        interaction === undefined ||
        latest === undefined ||
        latest.introducedAt <= interaction.introducedAt ||
        !isUserDeliverySource(latest.source)
      ) {
        return;
      }
      await showPrompt(channel, first, renderLinearPromptReminder(first));
    },

    async "interaction.settled"(fact, ctx) {
      const { data } = fact;
      const { channel } = ctx;
      const event = signInOf(sessionTables(ctx.view), data.interactionId);
      if (event === undefined || event.waitsOn !== undefined) return;
      const { displayName } = event;
      if (data.outcome === "accepted") {
        await postActivity(
          channel,
          options,
          {
            body: `Connected to ${displayName}. Resuming.`,
            type: "thought",
          },
          { ephemeral: true },
        );
        return;
      }

      await postActivity(channel, options, {
        body: signInEndedText({ displayName, outcome: data.outcome, reason: data.reason }),
        type: "thought",
      });
    },

    async "content.completed"({ data }, { channel }) {
      if (data.kind !== "text" || typeof data.value !== "string") return;
      if (contentPhase(data.phase) === "narration") {
        channel.state.pendingToolCallMessage = data.value
          ? (firstNonEmptyLine(data.value) ?? null)
          : null;
        return;
      }
      channel.state.pendingToolCallMessage = null;
      if (!data.value) return;
      await postActivity(channel, options, {
        body: data.value,
        type: "response",
      });
    },

    async "session.ended"({ data }, { channel }) {
      const notice = failureNotice(data, { restart: "Linear agent session" });
      if (notice === undefined) return;
      await postActivity(channel, options, {
        body: notice,
        type: "error",
      });
    },

    async "turn.settled"({ data }, { channel }) {
      const notice = failureNotice(data, "turn");
      if (notice === undefined) return;
      await postActivity(channel, options, {
        body: notice,
        type: "error",
      });
    },
  };
}

function postActivity(
  channel: Parameters<NonNullable<LinearChannelEvents["turn.started"]>>[1]["channel"],
  options: LinearDefaultEventOptions,
  content: Parameters<typeof createLinearAgentActivity>[0]["activity"]["content"],
  activityOptions: {
    readonly ephemeral?: boolean;
    readonly signal?: Parameters<typeof createLinearAgentActivity>[0]["activity"]["signal"];
    readonly signalMetadata?: Parameters<
      typeof createLinearAgentActivity
    >[0]["activity"]["signalMetadata"];
  } = {},
): Promise<{ readonly id: string; readonly success: boolean }> {
  return createLinearAgentActivity({
    api: options.api,
    credentials: options.credentials,
    activity: {
      agentSessionId: requireAgentSessionId(channel.state.agentSessionId),
      content,
      ephemeral: activityOptions.ephemeral,
      signal: activityOptions.signal,
      signalMetadata: activityOptions.signalMetadata,
    },
  });
}

function requireAgentSessionId(agentSessionId: string | null): string {
  if (agentSessionId === null) {
    throw new Error("linearChannel: cannot post Agent Activity without an Agent Session id.");
  }
  return agentSessionId;
}

function linearUserLabel(user: LinearUser): string | undefined {
  return user.displayName ?? user.name ?? user.email;
}

function authorizationRequiredBody(input: {
  readonly displayName: string;
  readonly instructions?: string;
  readonly userCode?: string;
}): string {
  return [
    `Authorization required for ${input.displayName}.`,
    input.instructions,
    input.userCode === undefined ? undefined : `Code: ${input.userCode}`,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join("\n\n");
}

function linearUserId(ctx: SessionContext): string | undefined {
  const auth = ctx.session.auth.current;
  return auth?.authenticator === "linear-agent-webhook" ? auth.subject : undefined;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function isUserDeliverySource(source: DeliverySource | undefined): boolean {
  return (
    source === undefined ||
    ("channel" in source && source.scheduleId === undefined && source.hook === undefined)
  );
}

function actionParameter(action: {
  readonly description?: string;
  readonly input?: unknown;
  readonly name?: string;
}): string {
  if (action.description) return action.description;
  if (action.name) return action.name;
  if (action.input !== undefined) {
    try {
      return JSON.stringify(action.input);
    } catch {
      return "";
    }
  }
  return "";
}
