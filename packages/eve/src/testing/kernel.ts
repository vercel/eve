import "#runtime/register-eve-host.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConnectionRegistryKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { catalogLayer } from "#compiler/stack/catalog.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { withCompiledStaticTools } from "#compiler/stack/tools.js";
import type { HarnessLayer, HarnessStack } from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import type { AgentSettings } from "#execution/core/effective-agent-config.js";
import { compactHistory } from "#execution/compaction/control.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultBackgroundTasksPort } from "#execution/core/background-tasks.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { HarnessToolMap, KernelConfig, StepFn } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import { defineHarness, stagesOf, type Harness } from "#shared/harness-definition.js";

export interface TestKernelConfig extends Omit<KernelConfig, "ctx" | "harness"> {
  readonly compactOnly?: boolean;
  readonly ctx?: KernelConfig["ctx"];
  readonly harness?: HarnessStack | readonly Harness[];
  readonly tools?: HarnessToolMap;
  readonly agent: {
    readonly compactionStrategy?: CompactionStrategy;
    readonly harness?: Harness;
    readonly instructions?: string;
    readonly model: RuntimeModelReference;
  } & AgentSettings;
}

export function createTestKernel({
  agent,
  compactOnly,
  ctx,
  harness: explicitHarness,
  tools,
  ...config
}: TestKernelConfig): StepFn {
  const explicitStack = Array.isArray(explicitHarness)
    ? undefined
    : (explicitHarness as HarnessStack | undefined);
  const extraHarnesses = Array.isArray(explicitHarness) ? explicitHarness : undefined;
  const base: Omit<KernelConfig, "ctx" | "harness"> = {
    backgroundTasks: defaultBackgroundTasksPort,
    continuations: defaultContinuationDrivers(),
    defaultSettings: {
      compactionModel: agent.compactionModel,
      reasoning: agent.reasoning,
      thresholdPercent: agent.thresholdPercent,
    },
    ...(compactOnly === true && { control: compactHistory }),
    ...config,
  };
  const applyTools = (stack: HarnessStack) =>
    tools === undefined ? stack : withCompiledStaticTools(stack, tools);
  const run: StepFn = async (session, input) => {
    const defaultSession = {
      auth: { current: null, initiator: null },
      sessionId: session.sessionId,
      turn: { id: "turn_0", sequence: 0 },
    };
    const ambient = ctx ?? contextStorage.getStore();
    if (ambient !== undefined) {
      if (!ambient.has(SessionIdKey)) ambient.set(SessionIdKey, session.sessionId);
      if (!ambient.has(SessionKey)) ambient.set(SessionKey, defaultSession);
      if (!ambient.has(ConnectionRegistryKey)) {
        ambient.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
      }
      const existingAgent = ambient.get(SessionAgentKey);
      const harness = applyTools(
        explicitStack !== undefined
          ? explicitStack
          : existingAgent !== undefined
            ? await existingAgent.harness()
            : testHarness(agent, extraHarnesses),
      );
      return await createKernel({ ...base, ctx: ambient, harness })(session, input);
    }
    const own = new ContextContainer();
    own.set(SessionIdKey, session.sessionId);
    own.set(SessionKey, defaultSession);
    own.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
    const harness = applyTools(explicitStack ?? testHarness(agent, extraHarnesses));
    const folding = createKernel({
      ...base,
      ctx: own,
      handleEvent: async (publication, messages) => {
        foldPublication(own, publication);
        await config.handleEvent?.(publication, messages);
      },
      harness,
    });
    return await contextStorage.run(own, () => folding(session, input));
  };
  return run;
}

function testHarness(
  agent: TestKernelConfig["agent"],
  extraHarnesses?: readonly Harness[],
): HarnessStack {
  const harnesses: Harness[] = [
    ...(extraHarnesses ?? []),
    ...(agent.harness !== undefined ? [agent.harness] : []),
    ...(agent.compactionStrategy !== undefined
      ? [defineHarness({ compact: adaptCompactionStrategy(agent.compactionStrategy) })]
      : []),
  ];
  const { harness: stack } = createCoreAgent({
    ...(agent.thresholdPercent !== undefined && {
      compaction: { threshold: agent.thresholdPercent },
    }),
    defaultTools: false,
    ...(harnesses.length > 0 && { harness: defineHarness({ use: harnesses }) }),
    instructions: agent.instructions,
    model: agent.model.id,
    reasoning: agent.reasoning,
  });
  const layers: HarnessLayer[] = [
    catalogLayer,
    connectionsLayer,
    ...stack.layers.map((layer): HarnessLayer => {
      if (layer.id === "core.model") {
        return {
          ...layer,
          resolveModel: (run, below) =>
            run.where.model?.purpose === "compaction"
              ? agent.compactionModel !== undefined
                ? { reference: agent.compactionModel }
                : below()
              : { reference: agent.model },
        };
      }
      return layer;
    }),
  ];
  let activeStages = stack.activeStages;
  for (const layer of layers) {
    if (layer.definition !== undefined) activeStages |= stagesOf(layer.definition);
  }
  return {
    ...stack,
    activeStages,
    layers,
  };
}
