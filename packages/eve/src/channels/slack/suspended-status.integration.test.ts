import { expect, it, vi } from "vitest";
import { z } from "zod";

import { defineSlackRenderer } from "#channels/slack/renderers.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { calls } from "#protocol/session-projection/public-view.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { ALICE, scriptedEdgeModel } from "#testing/core-session.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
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
    const run = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Prepare the deploy." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          auth: { ...ALICE },
          channelKind: "channel:slack",
          channelState: {
            audience: "private",
            channelId: "C01",
            teamId: "T01",
            threadTs: "1700000000.000001",
          },
          continuationToken: "slack:suspended-status",
        }),
      },
    ]);
    const stream = captureTurnEvents(run);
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
      await run.cancel().catch(() => {});
    }
  });
}, 60_000);
