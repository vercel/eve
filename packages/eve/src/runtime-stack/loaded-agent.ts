import { LOADED_AGENT } from "#agent-config/loaded-agent.js";
import type {
  LoadedAgent,
  RuntimeAgentDefinition,
  RuntimeAgentInput,
} from "#agent-config/types.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import { eveGlobal } from "#shared/eve-global.js";

export { LOADED_AGENT };

export interface LoadedAgentInternals {
  readonly appRoot?: string;
  readonly config: RuntimeAgentDefinition;
  readonly id: string;
  readonly name?: string;
  readonly resolveModel: KernelConfig["resolveModel"];
}

const loadedAgents = eveGlobal(
  "eve.runtime.loaded-agents",
  () => new WeakMap<LoadedAgent, LoadedAgentInternals>(),
);

export function registerLoadedAgent(internals: LoadedAgentInternals): LoadedAgent {
  const handle: LoadedAgent = {
    [LOADED_AGENT]: true,
    id: internals.id,
  };
  loadedAgents.set(handle, internals);
  return handle;
}

export function unwrapAgent(
  value: RuntimeAgentInput,
): RuntimeAgentDefinition | LoadedAgentInternals {
  if (typeof value === "object" && value !== null) {
    if ("model" in value) return value;
    const loaded = loadedAgents.get(value);
    if (loaded !== undefined) return loaded;
  }
  throw new Error(
    'Expected an inline agent configuration with a "model" field or a loaded agent from loadAgent(dir).',
  );
}
