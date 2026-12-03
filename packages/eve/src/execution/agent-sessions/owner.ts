import type { DurableCompiledArtifactsSource } from "#runtime/durable-compiled-artifacts-source.js";
import type {
  GraphReference,
  HeldReference,
  SessionAgentReference,
} from "#runtime/sessions/session-agent.js";

export interface AgentSessionBundle {
  readonly nodeId?: string;
  readonly source: DurableCompiledArtifactsSource;
}

export type AgentSessionOwner =
  | { readonly bundle: AgentSessionBundle; readonly agent?: never }
  | { readonly agent: HeldReference | GraphReference; readonly bundle?: never };

export function agentSessionOwner(reference: SessionAgentReference): AgentSessionOwner {
  switch (reference.kind) {
    case "bundle":
      return { bundle: { nodeId: reference.nodeId, source: reference.source } };
    case "graph":
    case "runtime":
      return { agent: reference };
  }
}

export function ownerFieldsOf(input: AgentSessionOwner): AgentSessionOwner {
  return input.bundle === undefined ? { agent: input.agent } : { bundle: input.bundle };
}

export function ownerReference(owner: AgentSessionOwner): SessionAgentReference {
  return owner.bundle === undefined
    ? owner.agent
    : { kind: "bundle", nodeId: owner.bundle.nodeId, source: owner.bundle.source };
}
