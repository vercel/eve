import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { AgentNodeBundle } from "#runtime/graph-types.js";
import type {
  SessionAgent,
  SessionAgentReference,
  SessionAgentSettings,
} from "#runtime/sessions/session-agent.js";
import type { DynamicSubagentHarnessConfig } from "#shared/dynamic-agent-config.js";
import type { HarnessStack } from "./harness/stack.js";

const MAX_CACHED_DYNAMIC_HARNESSES = 128;

export interface SessionAgentInput {
  readonly id: () => string;
  readonly name?: () => string | undefined;
  readonly nodeId?: () => string | undefined;
  readonly reference: () => SessionAgentReference;
  readonly harness: (dynamicHarness?: DynamicSubagentHarnessConfig) => Promise<HarnessStack>;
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
  const dynamicHarnesses = new Map<string, Promise<HarnessStack>>();
  const memoize = (
    read: () => Promise<HarnessStack> | undefined,
    write: (value: Promise<HarnessStack> | undefined) => void,
    build: () => Promise<HarnessStack>,
  ): Promise<HarnessStack> => {
    let cached = read();
    if (cached === undefined) {
      const building = build();
      write(building);
      building.catch(() => {
        if (read() === building) write(undefined);
      });
      cached = building;
    }
    return cached;
  };
  return {
    adapters: input.adapters,
    ...(input.compiled !== undefined && { compiled: input.compiled }),
    connections: input.connections,
    delegates: input.delegates,
    harness: (ctx) => {
      const dynamicHarness = ctx?.get(DynamicSubagentAgentConfigKey)?.experimental?.harness;
      if (dynamicHarness !== undefined) {
        const key = JSON.stringify(dynamicHarness);
        return memoize(
          () => {
            const hit = dynamicHarnesses.get(key);
            if (hit !== undefined) {
              dynamicHarnesses.delete(key);
              dynamicHarnesses.set(key, hit);
            }
            return hit;
          },
          (value) => {
            if (value === undefined) {
              dynamicHarnesses.delete(key);
            } else {
              if (dynamicHarnesses.size >= MAX_CACHED_DYNAMIC_HARNESSES) {
                const oldest = dynamicHarnesses.keys().next().value;
                if (oldest !== undefined) dynamicHarnesses.delete(oldest);
              }
              dynamicHarnesses.set(key, value);
            }
          },
          () => input.harness(dynamicHarness),
        );
      }
      return memoize(
        () => harness,
        (value) => {
          harness = value;
        },
        () => input.harness(),
      );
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
