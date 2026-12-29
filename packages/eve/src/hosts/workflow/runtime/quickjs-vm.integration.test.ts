import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { installWorkflowVm } from "#hosts/workflow/runtime/vm-mode.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

afterEach(() => {
  installWorkflowVm(undefined);
  vi.unstubAllEnvs();
});

async function listWorkflowToolRunIds(): Promise<Set<string>> {
  const world = await getWorld();
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await world.runs.list({
      pagination: { cursor, limit: 100 },
      resolveData: "none",
      workflowName: workflowToolRunWorkflowReference.workflowId,
    });
    for (const run of page.data) ids.add(run.runId);
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor !== undefined);
  return ids;
}

async function runWorkflowToolSession(options: {
  readonly agentVm?: "node" | "quickjs";
  readonly name: string;
}): Promise<{
  readonly executionContext: Record<string, unknown> | undefined;
  readonly reply: string | undefined;
}> {
  const definition = defineAgent({
    ...(options.agentVm !== undefined && { experimental: { workflow: { vm: options.agentVm } } }),
    model: "openai/gpt-5.4",
  });
  const test = await createTestRuntime({
    agent: { definition, name: options.name },
    tools: {
      deploy_service: defineWorkflowTool({
        description: "Deploy a service.",
        execute: deployServiceWorkflow,
        inputSchema: {
          properties: { service: { type: "string" } },
          required: ["service"],
          type: "object",
        },
      }),
    },
  });
  let toolRunId = "";
  let reply: string | undefined;
  await test.run(async () => {
    const before = await listWorkflowToolRunIds();
    const runtime = createDualHostedRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    try {
      const address = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: `${options.name}-${crypto.randomUUID()}`,
        runtime,
      });
      const first = await (
        await address.send('Run deploy_service with service "api"', { auth: null })
      ).result();
      reply = first.reply;
      const after = [...(await listWorkflowToolRunIds())].filter((id) => !before.has(id));
      expect(after).toHaveLength(1);
      toolRunId = after[0]!;
    } finally {
      await runtime.close();
    }
  });
  const world = await getWorld();
  const record = await world.runs.get(toolRunId, { resolveData: "none" });
  return {
    executionContext: record.executionContext as Record<string, unknown> | undefined,
    reply,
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
      const result = await runWorkflowToolSession({ agentVm, name });

      expect(result.reply).toBeTruthy();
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
