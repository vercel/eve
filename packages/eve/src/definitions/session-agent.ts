import type { RuntimeAdapterRegistry } from "#channel/registry.js";
import type {
  SessionAgent,
  SessionAgentReference,
  SessionAgentSettings,
} from "#execution/session/session-agent.js";
import type { HarnessStack } from "./harness/stack.js";

export interface SessionAgentInput {
  readonly id: () => string;
  readonly name?: () => string | undefined;
  readonly nodeId?: () => string | undefined;
  readonly reference: () => SessionAgentReference;
  readonly harness: () => Promise<HarnessStack>;
  readonly settings: () => SessionAgentSettings;
  readonly revision: SessionAgent["revision"];
  readonly adapters: RuntimeAdapterRegistry;
  readonly delegates: SessionAgent["delegates"];
  readonly roster: SessionAgent["roster"];
  readonly sandbox: SessionAgent["sandbox"];
  readonly connections: SessionAgent["connections"];
  readonly appRoot?: SessionAgent["appRoot"];
  readonly channels?: SessionAgent["channels"];
  readonly config?: SessionAgent["config"];
  readonly configResolver?: SessionAgent["configResolver"];
  readonly hostMetadata?: SessionAgent["hostMetadata"];
  readonly modelMetadata?: SessionAgent["modelMetadata"];
  readonly resolveModel?: SessionAgent["resolveModel"];
  readonly source?: SessionAgent["source"];
}

export function createSessionAgent(input: SessionAgentInput): SessionAgent {
  let reference: SessionAgentReference | undefined;
  let settings: SessionAgentSettings | undefined;
  let harness: Promise<HarnessStack> | undefined;
  return {
    adapters: input.adapters,
    ...(input.appRoot !== undefined && { appRoot: input.appRoot }),
    ...(input.channels !== undefined && { channels: input.channels }),
    ...(input.config !== undefined && { config: input.config }),
    ...(input.configResolver !== undefined && { configResolver: input.configResolver }),
    connections: input.connections,
    delegates: input.delegates,
    ...(input.hostMetadata !== undefined && { hostMetadata: input.hostMetadata }),
    ...(input.modelMetadata !== undefined && { modelMetadata: input.modelMetadata }),
    ...(input.resolveModel !== undefined && { resolveModel: input.resolveModel }),
    ...(input.source !== undefined && { source: input.source }),
    harness: () => {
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
