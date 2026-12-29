import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defaultSlackAuth } from "#channels/slack/defaults.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { createSlackSimulator } from "#channels/slack/testing/index.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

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
  it("fast-paths active turn caller without calling classifier and drops another user's side-chat without tainting steeredBy", async () => {
    const sim = createSlackSimulator({
      botUserId: "U_BOT",
      channels: [{ id: "C01", kind: "public", name: "deploy" }],
      teamId: "T01",
      users: [
        { id: "U_ALICE", name: "alice", realName: "Alice" },
        { id: "U_BOB", name: "bob", realName: "Bob" },
      ],
    });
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
      ...sim.channelOptions(),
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
    const postSlack = async (request: Request) => {
      const pending: Promise<unknown>[] = [];
      const response = await handler(request, {
        waitUntil: (promise) => void pending.push(promise),
      });
      expect(response.status).toBe(200);
      await Promise.all(pending);
    };

    try {
      await postSlack(
        sim.messageRequest({
          channelId: "C01",
          eventId: "Ev_alice_start",
          mention: true,
          text: "deploy to us-east",
          ts: threadTs,
          userId: "U_ALICE",
        }),
      );

      await sim.waitForCall(
        (call) => call.method === "chat.postMessage" && call.body.channel === "C01",
      );

      await postSlack(
        sim.messageRequest({
          channelId: "C01",
          eventId: "Ev_bob_sidechat",
          mention: false,
          text: "anyone want lunch?",
          threadTs,
          ts: "1700000100.000200",
          userId: "U_BOB",
        }),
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
        sim.messageRequest({
          channelId: "C01",
          eventId: "Ev_alice_followup",
          mention: false,
          text: "actually use eu-west",
          threadTs,
          ts: "1700000100.000300",
          userId: "U_ALICE",
        }),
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
