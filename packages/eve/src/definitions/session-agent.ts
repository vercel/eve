import type { ContextReader } from "#context/key.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { AgentNodeBundle } from "#runtime/graph-types.js";
import type {
  SessionAgent,
  SessionAgentReference,
  SessionAgentSettings,
} from "#runtime/sessions/session-agent.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import type { HarnessStack } from "./harness/stack.js";

export interface SessionAgentInput {
  readonly id: () => string;
  readonly name?: () => string | undefined;
  readonly nodeId?: () => string | undefined;
  readonly reference: () => SessionAgentReference;
  readonly harness: (ctx?: Pick<ContextReader, "get">) => Promise<HarnessStack>;
  readonly settings: () => SessionAgentSettings;
  readonly revision: SessionAgent["revision"];
  readonly adapters: RuntimeAdapterRegistry;
  readonly delegates: SessionAgent["delegates"];
  readonly roster: SessionAgent["roster"];
  readonly sandbox: SessionAgent["sandbox"];
  readonly connections: SessionAgent["connections"];
  readonly compiled?: AgentNodeBundle;
}

export function createSessionAgent(input: SessionAgentInput): SessionAgent {
  let reference: SessionAgentReference | undefined;
  let settings: SessionAgentSettings | undefined;
  let harness: Promise<HarnessStack> | undefined;
  const dynamicHarnesses = new WeakMap<DynamicSubagentAgentConfig, Promise<HarnessStack>>();
  return {
    adapters: input.adapters,
    ...(input.compiled !== undefined && { compiled: input.compiled }),
    connections: input.connections,
    delegates: input.delegates,
    harness: (ctx) => {
      const dynamicConfig = ctx?.get(DynamicSubagentAgentConfigKey);
      if (dynamicConfig?.experimental?.harness !== undefined) {
        let cached = dynamicHarnesses.get(dynamicConfig);
        if (cached === undefined) {
          const building = input.harness(ctx);
          dynamicHarnesses.set(dynamicConfig, building);
          building.catch(() => {
            if (dynamicHarnesses.get(dynamicConfig) === building) {
              dynamicHarnesses.delete(dynamicConfig);
            }
          });
          cached = building;
        }
        return cached;
      }
      if (harness === undefined) {
        const building = input.harness();
        harness = building;
        building.catch(() => {
          if (harness === building) harness = undefined;
        });
      }
      return harness;
    },
    roster: input.roster,
    revision: input.revision,
    sandbox: input.sandbox,
    get id() {
      return input.id();
    },
    get name() {
      return input.name?.();
    },
    get nodeId() {
      return input.nodeId?.();
    },
    get reference() {
      return (reference ??= input.reference());
    },
    get settings() {
      return (settings ??= input.settings());
    },
  };
}
