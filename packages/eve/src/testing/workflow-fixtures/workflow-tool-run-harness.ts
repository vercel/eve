import type { AgentToolSpec } from "#compiler/agent-graph/spec.js";
import { type TestRuntime, createTestRuntime } from "#testing/app-harness.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";
import { serializeInputSchema, toInputSchema } from "#tools/schema.js";
import { getRun } from "#hosts/workflow/runtime/runtime.js";
import {
  type WorkflowExecuteToolDefinition,
  defineWorkflowTool,
} from "#tools/workflow-definition.js";

const DEPLOY_INPUT_SCHEMA = toInputSchema({
  additionalProperties: false,
  properties: { service: { type: "string" } },
  required: ["service"],
  type: "object",
});

export function buildWorkflowToolSerializedContext(input: {
  readonly acceptedDeploymentId?: string;
  readonly continuationToken: string;
  readonly requestInput?: boolean;
}): Record<string, unknown> {
  return {
    "eve.auth": null,
    "eve.bundle": { source: createBundledRuntimeCompiledArtifactsSource() },
    "eve.stateLayout": 1,
    "eve.capabilities": { requestInput: input.requestInput ?? false },
    "eve.channel": { kind: "http", state: {} },
    "eve.channelDelivery": {
      acceptedDeploymentId: input.acceptedDeploymentId,
      channelKind: "http",
      channelName: "test",
      deliveryId: "delivery-initial",
    },
    "eve.continuationToken": input.continuationToken,
  };
}

export async function createWorkflowToolRuntime(input: {
  readonly agentName: string;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly endsTurn?: WorkflowExecuteToolDefinition["endsTurn"];
  readonly execute: (...args: never[]) => unknown;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly inputSchema?: ResolvedToolDefinition["inputSchema"];
  readonly toolName: string;
  readonly tools?: Readonly<Record<string, AgentToolSpec>>;
}): Promise<TestRuntime> {
  return await createTestRuntime({
    agent: { name: input.agentName },
    ...(input.channels !== undefined && { channels: input.channels }),
    ...(input.hooks !== undefined && { hooks: input.hooks }),
    tools: {
      ...input.tools,
      [input.toolName]: defineWorkflowTool({
        description: `Deploys a service (${input.toolName}).`,
        endsTurn: input.endsTurn,
        execute: input.execute as WorkflowExecuteToolDefinition["execute"],
        inputSchema: serializeInputSchema(input.inputSchema ?? DEPLOY_INPUT_SCHEMA) ?? {},
      }),
    },
  });
}

export async function waitForWorkflowToolRunTerminal(
  runId: string,
  timeout = 15_000,
): Promise<string> {
  const terminal = new Set(["completed", "failed", "cancelled"]);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const status = await getRun(runId).status;
    if (terminal.has(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach a terminal status.`);
}
