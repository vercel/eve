import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defaultSlackAuth } from "#channels/slack/defaults.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const SIGNING_SECRET = "slack-triage-test-secret";

function signedSlackRequest(body: Record<string, unknown>): Request {
  const serialized = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
    .update(`v0:${timestamp}:${serialized}`)
    .digest("hex")}`;
  return new Request("https://example.test/eve/v1/slack", {
    body: serialized,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": signature,
    },
    method: "POST",
  });
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

describe("Slack onMessage Option A triage via ctx.activeTurn()", () => {
  beforeEach(() => {
    vi.stubEnv("SLACK_SIGNING_SECRET", SIGNING_SECRET);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("conversations.info")) {
          return Response.json({ channel: { is_private: false }, ok: true });
        }
        if (url.includes("conversations.replies")) {
          return Response.json({ messages: [], ok: true });
        }
        if (url.includes("users.info")) {
          return Response.json({ ok: true, user: { id: "U_ALICE", real_name: "Alice" } });
        }
        return Response.json({ ok: true, ts: "1700000001.000001" });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("fast-paths active turn caller without calling classifier and drops another user's side-chat without tainting steeredBy", async () => {
    const seenPrompts: string[] = [];
    const model = createScriptedModel(
      (opts) => {
        const prompt = JSON.stringify(opts.prompt);
        seenPrompts.push(prompt);
        if (prompt.includes("actually use eu-west")) {
          return "Updated region to eu-west.";
        }
        return {
          toolCall: {
            id: "call_deploy_slack",
            input: { region: "us-east" },
            name: "deploy",
          },
        };
      },
      { chunkDelayInMs: null },
    ).model;

    const deploy = defineTool({
      approval: () => "user-approval",
      description: "Deploy application.",
      execute: async ({ region }) => `deployed:${region}`,
      inputSchema: z.object({ region: z.string() }),
    });

    const classifySideChat = vi.fn(
      async (_text: string, _active: ActiveTurnSnapshot | undefined) => false,
    );
    const observedSnapshots: {
      readonly active: ActiveTurnSnapshot | undefined;
      readonly user: string;
    }[] = [];

    const channel = slackChannel({
      credentials: { botToken: "xoxb-test-token", signingSecret: SIGNING_SECRET },
      onAppMention: async (ctx, message) => ({
        auth: defaultSlackAuth(message, ctx),
        text: message.text,
      }),
      onMessage: async (ctx, message) => {
        const active = await ctx.activeTurn();
        observedSnapshots.push({ active, user: message.author?.userId ?? "unknown" });
        const senderAuth = defaultSlackAuth(message, ctx);
        if (
          active !== undefined &&
          active.status !== "idle" &&
          senderAuth !== null &&
          active.caller?.id === senderAuth.principalId
        ) {
          return { auth: senderAuth, text: message.text, turnPolicy: "steer" };
        }
        const relevant = await classifySideChat(message.text, active);
        if (!relevant) return null;
        return {
          auth: senderAuth,
          text: message.text,
          turnPolicy: { mode: "steer", principal: "retain" },
        };
      },
    });

    const agent = createAgent(
      {
        instructions: "Slack deployment helper.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { deploy },
      },
      { channels: { slack: channel }, storage: memory() },
    );
    const handler = createChannelHandler(agent, "slack");

    const threadTs = "1700000100.000100";
    const postSlack = async (event: Record<string, unknown>, eventId: string) => {
      const pending: Promise<unknown>[] = [];
      const response = await handler(
        signedSlackRequest({
          event,
          event_id: eventId,
          team_id: "T01",
          type: "event_callback",
        }),
        { waitUntil: (promise) => void pending.push(promise) },
      );
      expect(response.status).toBe(200);
      await Promise.allSettled(pending);
    };

    try {
      await postSlack(
        {
          channel: "C01",
          event_ts: threadTs,
          text: "<@U_BOT> deploy to us-east",
          ts: threadTs,
          type: "app_mention",
          user: "U_ALICE",
        },
        "Ev_alice_start",
      );

      await waitFor(() => (seenPrompts.length >= 1 ? true : undefined));

      await postSlack(
        {
          channel: "C01",
          event_ts: "1700000100.000200",
          text: "anyone want lunch?",
          thread_ts: threadTs,
          ts: "1700000100.000200",
          type: "message",
          user: "U_BOB",
        },
        "Ev_bob_sidechat",
      );

      expect(classifySideChat).toHaveBeenCalledTimes(1);
      expect(observedSnapshots[0]?.user).toBe("U_BOB");
      expect(observedSnapshots[0]?.active).toEqual({
        caller: { id: "slack:T01:U_ALICE", issuer: "slack:T01", type: "user" },
        status: "paused",
        turnId: "turn_0",
        waitingOn: ["approval"],
      });
      expect(observedSnapshots[0]?.active?.steeredBy).toBeUndefined();

      await postSlack(
        {
          channel: "C01",
          event_ts: "1700000100.000300",
          text: "actually use eu-west",
          thread_ts: threadTs,
          ts: "1700000100.000300",
          type: "message",
          user: "U_ALICE",
        },
        "Ev_alice_followup",
      );

      expect(classifySideChat).toHaveBeenCalledTimes(1);
      expect(observedSnapshots[1]?.user).toBe("U_ALICE");
      expect(observedSnapshots[1]?.active).toEqual({
        caller: { id: "slack:T01:U_ALICE", issuer: "slack:T01", type: "user" },
        status: "paused",
        turnId: "turn_0",
        waitingOn: ["approval"],
      });
      expect(observedSnapshots[1]?.active?.steeredBy).toBeUndefined();

      await waitFor(() =>
        seenPrompts.some((prompt) => prompt.includes("actually use eu-west")) ? true : undefined,
      );
      expect(seenPrompts.some((prompt) => prompt.includes("anyone want lunch?"))).toBe(false);
    } finally {
      await agent.close();
    }
  });
});
