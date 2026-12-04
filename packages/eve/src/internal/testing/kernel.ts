import { ContextContainer, contextStorage } from "#context/container.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import type { AgentSettings } from "#execution/effective-agent-config.js";
import { createExecutionAttachmentPort } from "#execution/attachments/index.js";
import { createExecutionCompactionPort } from "#execution/compaction/index.js";
import { createExecutionHitlPort } from "#execution/hitl/index.js";
import { createExecutionModelPort } from "#execution/model-port/index.js";
import { createExecutionPolicyPort } from "#execution/policy/index.js";
import { createExecutionTaskPort } from "#execution/tasks/port.js";
import { createExecutionToolPort } from "#execution/tool-port/index.js";
import { createKernel } from "#harness/kernel.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { KernelConfig, StepFn, StepResult } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { ConnectionRegistryImpl } from "#runtime/connections/registry.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface TestKernelConfig extends KernelConfig {
  readonly agent: {
    readonly instructions?: string;
    readonly model: RuntimeModelReference;
  } & AgentSettings;
}

export function createTestKernel({ agent, ...config }: TestKernelConfig): StepFn {
  const kernelConfig: KernelConfig = {
    attachments: createExecutionAttachmentPort(),
    compaction: createExecutionCompactionPort(),
    hitl: createExecutionHitlPort(),
    modelPort: createExecutionModelPort(),
    policy: createExecutionPolicyPort(),
    taskPort: createExecutionTaskPort(),
    toolPort: createExecutionToolPort(),
    ...config,
  };
  const step = createKernel(kernelConfig);
  const run: StepFn = async (session, input) => {
    const ctx = contextStorage.getStore();
    if (ctx !== undefined) {
      if (!ctx.has(SessionAgentKey)) ctx.set(SessionAgentKey, testAgent(agent));
      if (!ctx.has(ConnectionRegistryKey)) {
        ctx.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
      }
      return continued(await step(session, input));
    }
    const own = new ContextContainer();
    own.set(SessionAgentKey, testAgent(agent));
    own.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
    const folding = createKernel({
      ...kernelConfig,
      handleEvent: async (publication, messages) => {
        foldPublication(own, publication);
        await config.handleEvent?.(publication, messages);
      },
    });
    return continued(await contextStorage.run(own, () => folding(session, input)));
  };
  const continued = (result: StepResult): StepResult =>
    typeof result.next === "function" ? { ...result, next: run } : result;
  return run;
}

function testAgent(agent: TestKernelConfig["agent"]): SessionAgent {
  return fromCompiledBundle({
    graph: { nodesByNodeId: new Map() },
    modelMetadata: async () => ({}),
    nodeId: "root",
    resolvedAgent: {
      channels: [],
      config: {
        compaction: { thresholdPercent: agent.thresholdPercent },
        experimental: { compaction: agent.compactionStrategy },
      },
      definitions: [],
      instructions:
        agent.instructions === undefined
          ? []
          : [
              {
                content: agent.instructions,
                name: "instructions/test",
                owner: { kind: "application" },
                role: "system",
              },
            ],
      skills: [],
    },
    subagentRegistry: { dynamicResolvers: [], preparedTools: [], subagentsByName: new Map() },
    toolRegistry: { toolsByName: new Map() },
    turnAgent: {
      compactionModel: agent.compactionModel,
      id: "agent",
      model: agent.model,
      reasoning: agent.reasoning,
    },
  } as never);
}
