import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { installWorkflowVm } from "#hosts/workflow/runtime/vm-mode.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult } from "#testing/scripted-model.js";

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
  const definition = defineAgent({
    ...(options.agentVm !== undefined && { experimental: { workflow: { vm: options.agentVm } } }),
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
  it.each([
    [
      "runs on QuickJS when experimental.workflow.vm is quickjs",
      "quickjs-agent-flag",
      "quickjs",
      "",
      "quickjs",
    ],
    [
      "runs on QuickJS when WORKFLOW_VM=quickjs without the agent flag",
      "quickjs-env-opt-in",
      undefined,
      "quickjs",
      "quickjs",
    ],
    [
      "lets WORKFLOW_VM=node override experimental.workflow.vm=quickjs",
      "quickjs-env-override-node",
      "quickjs",
      "node",
      "node",
    ],
  ] as const)(
    "%s",
    async (_label, name, agentVm, envVm, expectedVm) => {
      vi.stubEnv("WORKFLOW_VM", envVm);
      if (expectedVm === "quickjs") {
        vi.stubEnv("WORKFLOW_DEPLOYMENT_ID", "eve_0123456789abcdef0123456789abcdef");
      }
      const result = await runMultiTurnSession({ agentVm, name });

      expect(result.replies).toEqual(["reply-1", "reply-2"]);
      expect(result.executionContext).toMatchObject(
        expectedVm === "quickjs"
          ? {
              allowSpeculativeDecisions: true,
              quickjsClock: "delivery",
              snapshotThreshold: 1000,
              workflowVm: "quickjs",
            }
          : { allowSpeculativeDecisions: true, workflowVm: "node" },
      );
    },
    60_000,
  );
});
