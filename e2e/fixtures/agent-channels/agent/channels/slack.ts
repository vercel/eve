import { GET, type ActiveTurnSnapshot } from "eve/channels";
import {
  defaultSlackAuth,
  slackChannel,
  slackContinuationToken,
  type SlackChannel,
} from "eve/channels/slack";
import { createSlackSimulator } from "eve/experimental/channels/slack/testing";

import { readTriageDecisions, recordTriageDecision } from "../lib/turn-state";

const simulator = createSlackSimulator({
  botId: "B_E2E_BOT",
  botToken: "xoxb-e2e-agent-channels",
  botUserId: "U_BOT",
  signingSecret: "e2e-slack-signing-secret",
  teamId: "T_TRIAGE",
  users: [
    {
      displayName: "alice",
      email: "alice@example.com",
      id: "U_ALICE",
      name: "alice",
      realName: "Alice",
    },
    {
      displayName: "bob",
      email: "bob@example.com",
      id: "U_BOB",
      name: "bob",
      realName: "Bob",
    },
  ],
});

const slack = slackChannel({
  ...simulator.channelOptions(),
  onAppMention(ctx, message) {
    return { auth: defaultSlackAuth(message, ctx) };
  },
  async onMessage(ctx, message) {
    if (message.author?.isBot !== false) return null;
    const auth = defaultSlackAuth(message, ctx);
    if (ctx.isBotMentioned() || message.raw.channel_type === "im") {
      return { auth };
    }
    if (message.threadTs === message.ts && !ctx.edit) return null;

    const active = await ctx.activeTurn();
    if (active === undefined) {
      recordTriageDecision(message.channelId, message.threadTs, {
        active: null,
        classifierCalled: false,
        decision: "drop_no_session",
        fastPath: false,
        userId: message.author.userId,
      });
      return null;
    }

    if (active.status !== "idle" && auth !== null && active.caller?.id === auth.principalId) {
      recordTriageDecision(message.channelId, message.threadTs, {
        active,
        classifierCalled: false,
        decision: "steer_caller",
        fastPath: true,
        userId: message.author.userId,
      });
      return { auth, turnPolicy: "steer" };
    }

    const relevant = message.text.toLowerCase().includes("rollout");
    recordTriageDecision(message.channelId, message.threadTs, {
      active,
      classifierCalled: true,
      decision: relevant ? "steer_participant" : "drop_sidechat",
      fastPath: false,
      userId: message.author.userId,
    });
    if (!relevant) return null;

    return {
      auth,
      status: "deferred",
      turnPolicy: active.status !== "idle" ? { mode: "steer", principal: "retain" } : "steer",
    };
  },
  onView(event) {
    if (event.type !== "submit" || event.callbackId !== "sales_review") return;
    const line = event.values.line;
    if (!line?.trim()) {
      return { action: "errors", errors: { draft: "Enter a follow-up line." } };
    }
    const view = event.raw.view as { state?: unknown } | undefined;
    return {
      action: "update",
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Review preview" },
        blocks: [
          {
            type: "section",
            text: {
              type: "plain_text",
              text: JSON.stringify({
                line,
                reviewId: event.privateMetadata,
                reviewer: event.user.id,
                state: view?.state,
              }),
            },
          },
        ],
      },
    };
  },
});

const channel: SlackChannel = {
  ...slack,
  routes: [
    ...slack.routes,
    GET("/eve/v1/slack-triage/state", async (request, { resolveSession }) => {
      const url = new URL(request.url);
      const channelId = url.searchParams.get("channel");
      const threadTs = url.searchParams.get("ts");
      if (channelId === null || threadTs === null) {
        return new Response(null, { status: 400 });
      }
      const session = await resolveSession(slackContinuationToken({ channelId, threadTs }));
      const snapshot: ActiveTurnSnapshot | null =
        session === undefined ? null : await session.getTurnState();
      return Response.json({
        sessionId: session?.id ?? null,
        snapshot,
        triageLog: readTriageDecisions(channelId, threadTs),
      });
    }),
  ],
};

export default channel;
