import { sessionTables } from "#protocol/session-projection/session-view.js";
import { signInEndedText, signInOf } from "#channel/sign-in.js";
import { callLabel, showsActivity } from "#protocol/session-projection/selectors.js";
import { failureNotice } from "#public/channels/reply.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import { promptQueue } from "#channel/prompt-queue.js";
import type { SessionAuthContext } from "#channel/types.js";
import {
  createLinearAgentActivity,
  type LinearApiOptions,
  type LinearChannelCredentials,
} from "#public/channels/linear/api.js";
import { linearInteractionSignal, renderLinearInteractions } from "#public/channels/linear/hitl.js";
import type { LinearAgentSessionEvent } from "#public/channels/linear/inbound.js";
import type {
  LinearChannelEvents,
  LinearEventContext,
  LinearInboundResult,
  LinearSessionContext,
} from "#public/channels/linear/linearChannel.js";
import { buildSessionAuth } from "#public/channels/shared/platform.js";

/** Default Linear auth projection for Agent Session webhook actors. */
export function defaultLinearAuth(event: LinearAgentSessionEvent): SessionAuthContext {
  const user = event.agentActivity?.user ?? event.agentSession.creator;
  const userId =
    event.agentActivity?.userId ?? event.agentSession.creatorId ?? user?.id ?? "unknown";
  return {
    ...buildSessionAuth({
      attributes: {
        action: event.action,
        agent_session_id: event.agentSession.id,
        delivery_id: event.delivery.id,
        issue_id: event.agentSession.issueId ?? undefined,
        issue_identifier: event.agentSession.issue?.identifier,
        organization_id: event.organizationId ?? event.agentSession.organizationId ?? "",
        user: user ? (user.displayName ?? user.name ?? user.email) : undefined,
      },
      authenticator: "linear-agent-webhook",
      issuer: event.organizationId ? `linear:${event.organizationId}` : "linear",
      principalId: `linear:${userId}`,
    }),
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

export function createDefaultEvents(
  options: {
    readonly api?: LinearApiOptions;
    readonly credentials?: LinearChannelCredentials;
  } = {},
): LinearChannelEvents {
  const post = (
    channel: LinearEventContext,
    content: Parameters<typeof createLinearAgentActivity>[0]["activity"]["content"],
    extra: Omit<
      Parameters<typeof createLinearAgentActivity>[0]["activity"],
      "agentSessionId" | "content"
    > = {},
  ) => {
    if (channel.state.agentSessionId === null) {
      throw new Error("linearChannel: cannot post Agent Activity without an Agent Session id.");
    }
    return createLinearAgentActivity({
      api: options.api,
      credentials: options.credentials,
      activity: { agentSessionId: channel.state.agentSessionId, content, ...extra },
    });
  };

  return {
    async "turn.started"(_event, { channel }) {
      channel.state.pendingToolCallMessage = null;
      await post(channel, { body: "Working on this.", type: "thought" }, { ephemeral: true });
    },
    async "call.requested"({ data }, { channel }) {
      if ("callId" in data.owner) return;
      const buffered = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      if (buffered) {
        await post(channel, { body: buffered, type: "thought" }, { ephemeral: true });
        return;
      }
      if (!showsActivity(data.capability)) return;
      let parameter = "";
      if (data.input !== undefined) {
        try {
          parameter = JSON.stringify(data.input);
        } catch {}
      }
      await post(
        channel,
        { action: callLabel(data), parameter, type: "action" },
        { ephemeral: true },
      );
    },
    async "interaction.opened"({ data }, ctx) {
      const event = signInOf(sessionTables(ctx.view), data.interactionId);
      if (!event || event.waitsOn !== undefined) return;
      const auth = ctx.session.auth.current;
      const userId = auth?.authenticator === "linear-agent-webhook" ? auth.subject : undefined;
      const authSignal = event.url
        ? {
            signal: "auth" as const,
            signalMetadata: {
              providerName: event.displayName,
              url: event.url,
              ...(userId && { userId }),
            },
          }
        : undefined;
      const body = [
        `Authorization required for ${event.displayName}.`,
        event.instructions,
        event.userCode === undefined ? undefined : `Code: ${event.userCode}`,
      ]
        .filter((p): p is string => Boolean(p))
        .join("\n\n");
      await post(ctx.channel, { body, type: "elicitation" }, authSignal);
    },
    committed: promptQueue<LinearEventContext>(async (channel, request) => {
      await post(
        channel,
        { body: renderLinearInteractions([request]), type: "elicitation" },
        linearInteractionSignal([request]),
      );
    }),
    async "interaction.settled"({ data }, ctx) {
      const event = signInOf(sessionTables(ctx.view), data.interactionId);
      if (!event || event.waitsOn !== undefined) return;
      if (data.outcome === "accepted") {
        await post(
          ctx.channel,
          { body: `Connected to ${event.displayName}. Resuming.`, type: "thought" },
          { ephemeral: true },
        );
        return;
      }
      await post(ctx.channel, {
        body: signInEndedText({
          displayName: event.displayName,
          outcome: data.outcome,
          reason: data.reason,
        }),
        type: "thought",
      });
    },
    async "content.completed"({ data }, { channel }) {
      if (data.kind !== "text" || typeof data.value !== "string") return;
      if (contentPhase(data.phase) === "narration") {
        channel.state.pendingToolCallMessage =
          data.value
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .find((l) => l.length > 0) ?? null;
        return;
      }
      channel.state.pendingToolCallMessage = null;
      if (data.value) await post(channel, { body: data.value, type: "response" });
    },
    async "session.ended"({ data }, { channel }) {
      const notice = failureNotice(data, { restart: "Linear agent session" });
      if (notice !== undefined) await post(channel, { body: notice, type: "error" });
    },
    async "turn.settled"({ data }, { channel }) {
      const notice = failureNotice(data, "turn");
      if (notice !== undefined) await post(channel, { body: notice, type: "error" });
    },
  };
}
