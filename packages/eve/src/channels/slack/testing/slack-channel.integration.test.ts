// @linux-only: runs local runtime with slackChannel and ask_question/approval tools
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { slackChannel, type SlackChannelConfig } from "#channels/slack/slackChannel.js";
import { createSlackSimulator } from "#channels/slack/testing/index.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { askQuestion } from "#public/tools/ask-question.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const WEBHOOK_URL = "https://agent.example.com/eve/v1/slack";

async function runWithSimulatedSlack(
  input: {
    readonly channelConfig?: Partial<SlackChannelConfig>;
    readonly doStream: MockLanguageModelV4["doStream"];
    readonly name: string;
    readonly setup?: (sim: ReturnType<typeof createSlackSimulator>) => void;
    readonly tools?: NonNullable<Parameters<typeof createTestRuntime>[0]>["tools"];
  },
  body: (harness: {
    readonly deliver: (request: Request) => Promise<Response>;
    readonly sim: ReturnType<typeof createSlackSimulator>;
  }) => Promise<void>,
): Promise<void> {
  const sim = createSlackSimulator();
  input.setup?.(sim);
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: input.doStream,
      modelId: input.name,
      provider: "eve-test",
    }),
  );
  const channel = slackChannel({
    ...sim.channelOptions(),
    ...input.channelConfig,
  });

  const app = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      limits: { sessionTimeoutMs: false },
      name: input.name,
    },
    channels: { slack: channel },
    ...(input.tools !== undefined && { tools: input.tools }),
  });

  await app.run(async () => {
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const runtime = createLocalRuntime({ compiledArtifactsSource });
    try {
      const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
      const adapter = (agent.channels?.() ?? []).find((entry) => entry.name === "slack")?.adapter;
      if (adapter === undefined || !isCompiledChannel(channel)) {
        throw new Error("Expected compiled Slack channel");
      }
      const route = channel.routes.find((candidate) => candidate.method === "POST");
      if (!route || !isHttpRouteDefinition(route)) throw new Error("Expected POST route");
      const operations = createChannelOperations({ adapter, channelName: "slack", runtime });

      const deliver = async (request: Request): Promise<Response> => {
        const pending: Promise<unknown>[] = [];
        const response = await route.handler(request, {
          ...mockAgentRouteArgs(),
          ...operations,
          attachSession: vi.fn() as never,
          params: {},
          requestIp: null,
          to: vi.fn() as never,
          waitUntil: (task) => void pending.push(task),
        });
        await Promise.all(pending);
        await runtime.idle();
        return response;
      };

      await body({ deliver, sim });
    } finally {
      await runtime.dispose();
    }
  });
}

describe("createSlackSimulator with slackChannel", () => {
  it("drives a mention turn and posts the reply into the simulated thread", async () => {
    await runWithSimulatedSlack(
      {
        doStream: async () => textStreamResult("Deploy checks are green."),
        name: "slack-sim-mention",
      },
      async ({ deliver, sim }) => {
        const response = await deliver(
          sim.messageRequest({
            channelId: "C0SIMCHAN1",
            text: "How is the deploy?",
            ts: "1798000000.000001",
            url: WEBHOOK_URL,
          }),
        );
        expect(response.status).toBe(200);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000001")).toBe("Deploy checks are green.");
        expect(sim.threadStatus("C0SIMCHAN1", "1798000000.000001")).toBeUndefined();
      },
    );
  });

  it("answers a default card.actions ask_question card via findActions and actionRequest", async () => {
    let step = 0;
    await runWithSimulatedSlack(
      {
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({
                options: [
                  { description: "Staging environment", label: "Staging" },
                  { description: "Production environment", label: "Production" },
                ],
                question: "Which target should I deploy?",
              }),
              toolCallId: "call_ask",
              toolName: "ask_question",
            });
          }
          return textStreamResult("Deploying to Staging.");
        },
        name: "slack-sim-question-card",
        tools: { ask_question: askQuestion },
      },
      async ({ deliver, sim }) => {
        await deliver(
          sim.messageRequest({
            channelId: "C0SIMCHAN1",
            text: "Deploy the app",
            ts: "1798000000.000005",
            url: WEBHOOK_URL,
          }),
        );

        const [staging] = sim.findActions({
          channelId: "C0SIMCHAN1",
          label: "Staging",
          threadTs: "1798000000.000005",
        });
        expect(staging).toBeDefined();

        const click = await deliver(
          sim.actionRequest({
            action: staging!,
            url: WEBHOOK_URL,
            userId: "U0SIMUSER1",
          }),
        );
        expect(click.status).toBe(200);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000005")).toBe("Deploying to Staging.");
      },
    );
  });

  it("drives an interactive tool approval turn using findActions and actionRequest", async () => {
    let step = 0;
    const executed: string[] = [];
    const deployTool = defineTool({
      approval: () => true,
      description: "Deploy a release.",
      execute: async ({ target }: { target: string }) => {
        executed.push(target);
        return { deployed: target };
      },
      inputSchema: z.object({ target: z.string() }),
    });

    await runWithSimulatedSlack(
      {
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ target: "staging" }),
              toolCallId: "call_deploy",
              toolName: "deploy",
            });
          }
          return textStreamResult("Deployed staging.");
        },
        name: "slack-sim-approval",
        tools: { deploy: deployTool },
      },
      async ({ deliver, sim }) => {
        await deliver(
          sim.messageRequest({
            channelId: "C0SIMCHAN1",
            text: "Deploy to staging",
            ts: "1798000000.000010",
            url: WEBHOOK_URL,
          }),
        );

        const [approve] = sim.findActions({
          channelId: "C0SIMCHAN1",
          label: /Approve/iu,
          threadTs: "1798000000.000010",
        });
        expect(approve).toBeDefined();
        expect(executed).toEqual([]);

        const clickRes = await deliver(
          sim.actionRequest({
            action: approve!,
            url: WEBHOOK_URL,
            userId: "U0SIMUSER1",
          }),
        );
        expect(clickRes.status).toBe(200);
        expect(executed).toEqual(["staging"]);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000010")).toBe("Deployed staging.");
      },
    );
  });

  it("exercises conversations.info privacy lookup for private-channel mentions", async () => {
    await runWithSimulatedSlack(
      {
        doStream: async () => textStreamResult("Private reply."),
        name: "slack-sim-private-channel",
        setup: (sim) => {
          sim.upsertChannel({ id: "G0PRIV0001", kind: "private", name: "sec-ops" });
        },
      },
      async ({ deliver, sim }) => {
        const res = await deliver(
          sim.messageRequest({
            channelId: "G0PRIV0001",
            text: "Check private alert",
            ts: "1798000000.000020",
            url: WEBHOOK_URL,
          }),
        );
        expect(res.status).toBe(200);
        expect(sim.calls.some((call) => call.method === "conversations.info")).toBe(true);
        expect(sim.latestReply("G0PRIV0001", "1798000000.000020")).toBe("Private reply.");
      },
    );
  });

  it("serves top-level messages in a simulated Slack code channel", async () => {
    await runWithSimulatedSlack(
      {
        channelConfig: { codeChannels: true },
        doStream: async () => textStreamResult("Working in the code channel."),
        name: "slack-sim-code-channel",
      },
      async ({ deliver, sim }) => {
        const response = await deliver(
          sim.messageRequest({
            codeChannel: true,
            text: "Run the migration",
            url: WEBHOOK_URL,
          }),
        );
        expect(response.status).toBe(200);
        expect(sim.latestReply("C0SIMCODE1")).toBe("Working in the code channel.");
        expect(sim.sessionStatus("C0SIMCODE1")).toBe("active");
      },
    );
  });
});
