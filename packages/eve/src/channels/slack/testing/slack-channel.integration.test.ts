// @linux-only: runs local runtime with slackChannel, ask_question, approvals, attachSlackFiles, and DMs
import { MockLanguageModelV4 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { slackAttachFilesTool } from "#channels/slack/attach-files.js";
import { defaultSlackAuth } from "#channels/slack/defaults.js";
import {
  slackChannel,
  type SlackChannel,
  type SlackChannelConfig,
} from "#channels/slack/slackChannel.js";
import { createSlackSimulator } from "#channels/slack/testing/index.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { askQuestion } from "#public/tools/ask-question.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { defineTool } from "#tools/definition.js";

const createAppRoot = useTemporaryDirectories();

async function runWithSimulatedSlack(
  input: {
    readonly buildTools?: (
      channel: SlackChannel,
    ) => NonNullable<Parameters<typeof createTestRuntime>[0]>["tools"];
    readonly channelConfig?: Partial<SlackChannelConfig>;
    readonly doStream: MockLanguageModelV4["doStream"];
    readonly name: string;
    readonly sandbox?: NonNullable<Parameters<typeof createTestRuntime>[0]>["sandbox"];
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
  const tools = input.buildTools ? input.buildTools(channel) : input.tools;

  const app = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      limits: { sessionTimeoutMs: false },
      name: input.name,
    },
    channels: { slack: channel },
    ...(input.sandbox !== undefined && { sandbox: input.sandbox }),
    ...(tools !== undefined && { tools }),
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
  it("drives mention and DM turns cleanly", async () => {
    await runWithSimulatedSlack(
      {
        doStream: async () => textStreamResult("Deploy checks are green."),
        name: "slack-sim-mention-dm",
      },
      async ({ deliver, sim }) => {
        const mention = await deliver(
          sim.messageRequest({
            channelId: "C0SIMCHAN1",
            text: "How is the deploy?",
            ts: "1798000000.000001",
          }),
        );
        expect(mention.status).toBe(200);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000001")).toBe("Deploy checks are green.");

        const dm = await deliver(sim.messageRequest({ dm: true, text: "Ping in DM" }));
        expect(dm.status).toBe(200);
        expect(sim.latestReply("D0SIMDM001")).toBe("Deploy checks are green.");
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
          }),
        );

        const [staging] = sim.findActions({
          channelId: "C0SIMCHAN1",
          label: "Staging",
          threadTs: "1798000000.000005",
        });
        expect(staging).toBeDefined();

        const click = await deliver(sim.actionRequest({ action: staging! }));
        expect(click.status).toBe(200);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000005")).toBe("Deploying to Staging.");
      },
    );
  });

  it("settles an ephemeral approval card through response_url via api.fetch", async () => {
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
        channelConfig: {
          approvalChannel: () => "ephemeral",
        },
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
        name: "slack-sim-ephemeral-approval",
        tools: { deploy: deployTool },
      },
      async ({ deliver, sim }) => {
        await deliver(
          sim.messageRequest({
            channelId: "C0SIMCHAN1",
            text: "Deploy to staging",
            ts: "1798000000.000010",
          }),
        );

        const [approve] = sim.findActions({
          channelId: "C0SIMCHAN1",
          label: /Approve/iu,
          threadTs: "1798000000.000010",
        });
        expect(approve).toBeDefined();
        expect(approve?.isEphemeral).toBe(true);
        expect(executed).toEqual([]);

        const clickRes = await deliver(sim.actionRequest({ action: approve! }));
        expect(clickRes.status).toBe(200);
        expect(executed).toEqual(["staging"]);
        const responseUrlCalls = sim.calls.filter((call) => call.method === "response_url");
        expect(responseUrlCalls).toHaveLength(1);
        expect(responseUrlCalls[0]?.response.ok).toBe(true);
        expect(
          sim.findActions({
            channelId: "C0SIMCHAN1",
            label: /Approve/iu,
            threadTs: "1798000000.000010",
          }),
        ).toEqual([]);
        expect(sim.latestReply("C0SIMCHAN1", "1798000000.000010")).toBe("Deployed staging.");
      },
    );
  });

  it("uploads and confirms sandbox files through slackAttachFilesTool", async () => {
    let step = 0;
    const sim = createSlackSimulator();
    const channel = slackChannel({ ...sim.channelOptions() });
    const sandbox = JustBashSandbox.environment({
      experimental: {
        async filesystem() {
          const fs = new InMemoryFs();
          await fs.mkdir("/workspace", { recursive: true });
          await fs.writeFile("/workspace/report.csv", "col\n42\n");
          return fs;
        },
      },
    });
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ files: [{ path: "/workspace/report.csv" }] }),
              toolCallId: "call_attach",
              toolName: "attach_files",
            });
          }
          return textStreamResult("Attached report.csv.");
        },
        modelId: "slack-sim-attach-files",
        provider: "eve-test",
      }),
    );

    const appRoot = await createAppRoot("eve-slack-sim-attach-");
    const agent = await createAgent({
      appRoot,
      channels: { slack: channel },
      limits: { sessionTimeoutMs: false },
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      name: "slack-sim-attach-files",
      sandbox,
      tools: { attach_files: slackAttachFilesTool(channel) },
    });
    const runtime = createLocalRuntime({ agent });
    try {
      const adapter =
        agent.adapters.adaptersByKind.get("channel:slack") ??
        agent.adapters.adaptersByKind.get("slack");
      if (adapter === undefined || !isCompiledChannel(channel)) {
        throw new Error("Expected compiled Slack channel");
      }
      const route = channel.routes.find((candidate) => candidate.method === "POST");
      if (!route || !isHttpRouteDefinition(route)) throw new Error("Expected POST route");
      const operations = createChannelOperations({ adapter, channelName: "slack", runtime });
      const pending: Promise<unknown>[] = [];
      const res = await route.handler(
        sim.messageRequest({
          channelId: "C0SIMCHAN1",
          text: "Send the CSV",
        }),
        {
          ...mockAgentRouteArgs(),
          ...operations,
          attachSession: vi.fn() as never,
          params: {},
          requestIp: null,
          to: vi.fn() as never,
          waitUntil: (task) => void pending.push(task),
        },
      );
      await Promise.all(pending);
      await runtime.idle();

      expect(res.status).toBe(200);
      const uploaded = sim.files("C0SIMCHAN1");
      expect(uploaded).toHaveLength(1);
      expect(uploaded[0]?.name).toBe("report.csv");
      expect(Buffer.from(sim.readFile(uploaded[0]!.id)!).toString("utf8")).toBe("col\n42\n");
      expect(sim.latestReply("C0SIMCHAN1")).toBe("Attached report.csv.");
    } finally {
      await runtime.dispose();
    }
  });

  it("exercises conversations.info privacy lookup for private-channel mentions and serves code channels", async () => {
    const observedPrivateFlags: boolean[] = [];
    await runWithSimulatedSlack(
      {
        channelConfig: {
          codeChannels: true,
          onAppMention: async (ctx, message) => {
            observedPrivateFlags.push(await ctx.isDMOrPrivateChannel());
            return { auth: defaultSlackAuth(message, ctx) };
          },
        },
        doStream: async () => textStreamResult("Handled cleanly."),
        name: "slack-sim-private-and-code",
        setup: (sim) => {
          sim.upsertChannel({ id: "G0PRIV0001", kind: "private", name: "sec-ops" });
        },
      },
      async ({ deliver, sim }) => {
        const privRes = await deliver(
          sim.messageRequest({
            channelId: "G0PRIV0001",
            text: "Check private alert",
            ts: "1798000000.000020",
          }),
        );
        expect(privRes.status).toBe(200);
        expect(sim.calls.some((call) => call.method === "conversations.info")).toBe(true);
        expect(observedPrivateFlags).toEqual([true]);
        expect(sim.latestReply("G0PRIV0001", "1798000000.000020")).toBe("Handled cleanly.");

        const codeRes = await deliver(
          sim.messageRequest({ codeChannel: true, text: "Run migration" }),
        );
        expect(codeRes.status).toBe(200);
        expect(sim.latestReply("C0SIMCODE1")).toBe("Handled cleanly.");
        expect(sim.sessionStatus("C0SIMCODE1")).toBe("active");
      },
    );
  });
});
