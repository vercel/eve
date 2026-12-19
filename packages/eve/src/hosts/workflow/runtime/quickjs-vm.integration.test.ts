import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { installWorkflowVm } from "#hosts/workflow/runtime/vm-mode.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult } from "#testing/approval-resume.js";

afterEach(() => {
  installWorkflowVm(undefined);
  vi.unstubAllEnvs();
});

async function runMultiTurnSession(options: {
  readonly agentVm?: "node" | "quickjs";
  readonly name: string;
}): Promise<{
  readonly executionContext: Record<string, unknown> | undefined;
  readonly replies: readonly (string | undefined)[];
}> {
  let turn = 0;
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async () => textStreamResult(`reply-${++turn}`),
      modelId: `${options.name}-scripted`,
      provider: "eve-test",
    }),
  );
  const definition =
    options.agentVm === undefined
      ? defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        })
      : defineAgent({
          experimental: { workflow: { vm: options.agentVm } },
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        });
  const test = await createTestRuntime({
    agent: { definition, name: options.name },
  });
  let sessionId = "";
  const replies: (string | undefined)[] = [];
  await test.run(async () => {
    const runtime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const address = createChannelAddress({
      adapter: { kind: "http" },
      channelName: "http",
      continuationToken: `${options.name}-${crypto.randomUUID()}`,
      runtime,
    });
    const first = await (await address.send("first turn", { auth: null })).result();
    const second = await (await address.send("second turn", { auth: null })).result();
    sessionId = first.sessionId;
    replies.push(first.reply, second.reply);
  });
  const world = await getWorld();
  const record = await world.runs.get(sessionId, { resolveData: "none" });
  return {
    executionContext: record.executionContext as Record<string, unknown> | undefined,
    replies,
  };
}

describe("QuickJS workflow VM opt-in", () => {
  it("runs a multi-turn session on QuickJS when experimental.workflow.vm is quickjs", async () => {
    vi.stubEnv("WORKFLOW_VM", "");
    vi.stubEnv("WORKFLOW_DEPLOYMENT_ID", "eve_0123456789abcdef0123456789abcdef");
    const result = await runMultiTurnSession({
      agentVm: "quickjs",
      name: "quickjs-agent-flag",
    });

    expect(result.replies).toEqual(["reply-1", "reply-2"]);
    expect(result.executionContext).toMatchObject({
      allowSpeculativeDecisions: true,
      quickjsClock: "delivery",
      snapshotThreshold: 1000,
      workflowVm: "quickjs",
    });
  }, 60_000);

  it("runs a session on QuickJS when WORKFLOW_VM=quickjs is set without the agent flag", async () => {
    vi.stubEnv("WORKFLOW_VM", "quickjs");
    vi.stubEnv("WORKFLOW_DEPLOYMENT_ID", "eve_0123456789abcdef0123456789abcdef");
    const result = await runMultiTurnSession({
      name: "quickjs-env-opt-in",
    });

    expect(result.replies).toEqual(["reply-1", "reply-2"]);
    expect(result.executionContext).toMatchObject({
      allowSpeculativeDecisions: true,
      quickjsClock: "delivery",
      snapshotThreshold: 1000,
      workflowVm: "quickjs",
    });
  }, 60_000);

  it("lets WORKFLOW_VM=node override experimental.workflow.vm=quickjs", async () => {
    vi.stubEnv("WORKFLOW_VM", "node");
    const result = await runMultiTurnSession({
      agentVm: "quickjs",
      name: "quickjs-env-override-node",
    });

    expect(result.replies).toEqual(["reply-1", "reply-2"]);
    expect(result.executionContext).toMatchObject({
      allowSpeculativeDecisions: true,
      workflowVm: "node",
    });
  }, 60_000);
});
