import { createCoreSessionAgent } from "#context/session-agent.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { AgentNodeBundle } from "#runtime/graph-types.js";
import type {
  SessionAgent,
  SessionAgentReference,
  SessionAgentSettings,
} from "#runtime/sessions/session-agent.js";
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
  readonly compiled?: AgentNodeBundle;
}

export function createSessionAgent(input: SessionAgentInput): SessionAgent {
  const base = createCoreSessionAgent(input);
  return {
    adapters: input.adapters,
    ...(input.compiled !== undefined && { compiled: input.compiled }),
    connections: base.connections,
    delegates: input.delegates,
    harness: base.harness,
    roster: input.roster,
    revision: base.revision,
    sandbox: input.sandbox,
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
      return base.reference as SessionAgentReference;
    },
    get settings() {
      return base.settings;
    },
  };
}
