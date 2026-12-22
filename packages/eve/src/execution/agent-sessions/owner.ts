import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { HeldReference, SessionAgentReference } from "#execution/session/session-agent.js";

export interface AgentSessionBundle {
  readonly nodeId?: string;
  readonly source: RuntimeCompiledArtifactsSource;
}

export type AgentSessionOwner =
  | { readonly bundle: AgentSessionBundle; readonly agent?: never }
  | { readonly agent: HeldReference; readonly bundle?: never };

export function agentSessionOwner(reference: SessionAgentReference): AgentSessionOwner {
  switch (reference.kind) {
    case "bundle":
      return { bundle: { nodeId: reference.nodeId, source: reference.source } };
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
