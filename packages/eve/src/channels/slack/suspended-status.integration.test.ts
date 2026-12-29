import { expect, it, vi } from "vitest";
import { z } from "zod";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { defineSlackRenderer } from "#channels/slack/renderers.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { calls } from "#protocol/session-projection/public-view.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { ALICE, scriptedEdgeModel } from "#testing/core-session.js";
import { captureSessionEvents } from "#testing/events.js";
import { holdUntilAbortedWorkflow } from "#testing/workflow-tool-fixtures.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

it("shows a waiting label and re-runs the status hook after the turn suspends", async () => {
  const typing: unknown[] = [];
  const sessions: unknown[] = [];
  const hookRuns: { readonly running: readonly string[]; readonly turnId: string }[] = [];
  const channel = slackChannel({
    api: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const body = decodeSlackApiBody(
          await request.text(),
          request.headers.get("content-type"),
        ) as Record<string, unknown>;
        if (request.url.endsWith("/assistant.threads.setStatus")) typing.push(body.status);
        if (request.url.endsWith("/agents.sessions.setStatus")) sessions.push(body.status);
        return Response.json({ ok: true, ts: "1700000001.000001" });
      },
    },
    credentials: { botToken: "xoxb-int" },
    renderers: [
      defineSlackRenderer({
        status(ctx, next) {
          const running = calls(ctx.view, { turnId: ctx.turnId }).filter(
            (call) => call.state === "running",
          );
          hookRuns.push({ running: running.map((call) => call.name), turnId: ctx.turnId });
          return { ...next(ctx), session: null };
        },
      }),
    ],
  });
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({
          model: scriptedEdgeModel(({ results }) =>
            results.length > 0
              ? [{ toolCallId: "call_prepare", toolName: "prepare" }]
              : [{ toolCallId: "call_read", toolName: "read_docs" }],
          ),
          modelContextWindowTokens: 200_000,
        })),
      }),
      name: "slack-suspended-status",
    },
    channels: { slack: channel },
    tools: {
      prepare: defineWorkflowTool({
        description: "Prepare.",
        execute: holdUntilAbortedWorkflow as never,
        inputSchema: {},
      }),
      read_docs: defineTool({
        description: "Read the docs.",
        execute: () => "docs read",
        inputSchema: z.object({}),
      }),
    },
  });

  await runtime.run(async () => {
    const hosted = createDualHostedRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected compiled Slack channel.");
    const handle = await hosted.createSession({
      adapter: channel.adapter,
      auth: { ...ALICE },
      channelName: "slack",
      continuationToken: "slack:suspended-status",
      input: {
        message: "Prepare the deploy.",
        state: {
          audience: "private",
          channelId: "C01",
          teamId: "T01",
          threadTs: "1700000000.000001",
        },
      },
    });
    const stream = captureSessionEvents(handle.events);
    try {
      await stream.nextUntil(
        (event) => event.type === "call.started" && event.data.callId === "call_prepare",
      );
      await vi.waitFor(() => expect(typing.at(-1)).toBe("Prepare"), { timeout: 10_000 });
      expect(typing).toContain("Read docs");
      expect(sessions).toEqual([]);
      expect(hookRuns.at(-1)).toEqual({ running: ["prepare"], turnId: "turn_0" });
    } finally {
      stream.dispose();
      await hosted.dispatchSession({
        command: { deliveryId: "reset-1", kind: "reset" },
        sessionId: handle.sessionId,
      });
      await hosted.close();
    }
  });
}, 60_000);
