import "#runtime/register-eve-host.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import type { AgentSettings } from "#execution/effective-agent-config.js";
import { compactHistory } from "#execution/compaction/step.js";
import { createKernel } from "#execution/kernel-host.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { KernelConfig, StepFn } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { ConnectionRegistryImpl } from "#runtime/connections/registry.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface TestKernelConfig extends KernelConfig {
  readonly compactOnly?: boolean;
  readonly agent: {
    readonly instructions?: string;
    readonly model: RuntimeModelReference;
  } & AgentSettings;
}

export function createTestKernel({ agent, compactOnly, ...config }: TestKernelConfig): StepFn {
  const effectiveConfig: KernelConfig = {
    continuations: defaultContinuationDrivers(),
    ...(compactOnly === true && { control: compactHistory }),
    ...config,
  };
  const step = createKernel(effectiveConfig);
  const run: StepFn = async (session, input) => {
    const ctx = contextStorage.getStore();
    if (ctx !== undefined) {
      if (!ctx.has(SessionAgentKey)) ctx.set(SessionAgentKey, testAgent(agent));
      if (!ctx.has(ConnectionRegistryKey)) {
        ctx.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
      }
      return await step(session, input);
    }
    const own = new ContextContainer();
    own.set(SessionAgentKey, testAgent(agent));
    own.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
    const folding = createKernel({
      ...effectiveConfig,
      handleEvent: async (publication, messages) => {
        foldPublication(own, publication);
        await config.handleEvent?.(publication, messages);
      },
    });
    return await contextStorage.run(own, () => folding(session, input));
  };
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
