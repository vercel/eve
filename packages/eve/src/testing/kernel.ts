import "#runtime/register-eve-host.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConnectionRegistryKey, SessionIdKey } from "#context/keys.js";
import { catalogLayer } from "#compiler/stack/catalog.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import type { AgentSettings } from "#execution/core/effective-agent-config.js";
import { compactHistory } from "#execution/compaction/control.js";
import { refreshPromptCache } from "#execution/session/prompt-cache-keepalive.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { KernelConfig, StepFn } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export interface TestKernelConfig extends Omit<KernelConfig, "ctx"> {
  readonly compactOnly?: boolean;
  readonly ctx?: KernelConfig["ctx"];
  readonly agent: {
    readonly compactionStrategy?: CompactionStrategy;
    readonly harness?: Harness;
    readonly instructions?: string;
    readonly model: RuntimeModelReference;
  } & AgentSettings;
}

export function createTestKernel({ agent, compactOnly, ctx, ...config }: TestKernelConfig): StepFn {
  const base: Omit<KernelConfig, "ctx"> = {
    continuations: defaultContinuationDrivers(),
    refreshPromptCache,
    ...(compactOnly === true && { control: compactHistory }),
    ...config,
  };
  const run: StepFn = async (session, input) => {
    const ambient = ctx ?? contextStorage.getStore();
    if (ambient !== undefined) {
      if (!ambient.has(SessionIdKey)) ambient.set(SessionIdKey, session.sessionId);
      if (!ambient.has(SessionAgentKey)) ambient.set(SessionAgentKey, testAgent(agent));
      if (!ambient.has(ConnectionRegistryKey)) {
        ambient.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
      }
      return await createKernel({ ...base, ctx: ambient })(session, input);
    }
    const own = new ContextContainer();
    own.set(SessionIdKey, session.sessionId);
    own.set(SessionAgentKey, testAgent(agent));
    own.set(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
    const folding = createKernel({
      ...base,
      ctx: own,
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
  const { agent: base } = createCoreAgent({
    ...(agent.thresholdPercent !== undefined && {
      compaction: { threshold: agent.thresholdPercent },
    }),
    ...((agent.compactionStrategy !== undefined || agent.harness !== undefined) && {
      harness: defineHarness({
        ...(agent.compactionStrategy !== undefined && {
          compact: adaptCompactionStrategy(agent.compactionStrategy),
        }),
        ...(agent.harness !== undefined && { use: [agent.harness] }),
      }),
    }),
    instructions: agent.instructions,
    model: agent.model.id,
    reasoning: agent.reasoning,
  });
  return {
    ...base,
    harness: async () => {
      const stack = await base.harness();
      return {
        ...stack,
        layers: [
          catalogLayer,
          connectionsLayer,
          ...stack.layers.map((layer): HarnessLayer =>
            layer.id === "core.model"
              ? {
                  ...layer,
                  resolveModel: (run, below) =>
                    run.where.model?.purpose === "compaction"
                      ? agent.compactionModel !== undefined
                        ? { reference: agent.compactionModel }
                        : below()
                      : { reference: agent.model },
                }
              : layer,
          ),
        ],
      };
    },
    get id() {
      return base.id;
    },
    get name() {
      return base.name;
    },
    get nodeId() {
      return base.nodeId;
    },
    get reference() {
      return base.reference;
    },
    get settings() {
      return {
        ...base.settings,
        ...((agent.compactionModel !== undefined || agent.thresholdPercent !== undefined) && {
          compaction: {
            ...base.settings.compaction,
            ...(agent.compactionModel !== undefined && { model: agent.compactionModel }),
            ...(agent.thresholdPercent !== undefined && {
              thresholdPercent: agent.thresholdPercent,
            }),
          },
        }),
      };
    },
  };
}
