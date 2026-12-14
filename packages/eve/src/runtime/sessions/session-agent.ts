import type { AgentRoster } from "#execution/agent-sessions/roster.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { ContextReader } from "#context/key.js";
import {
  holdCoreSessionAgent,
  resolveHeldCoreSessionAgent,
  runtimeNodeId,
  type CoreBundleReference,
  type CoreSessionAgent,
  type HeldReference,
  type SessionAgentSettings,
} from "#context/session-agent.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { AgentNodeBundle } from "#runtime/graph-types.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export { runtimeNodeId, type HeldReference, type SessionAgentSettings };

export interface BundleReference extends CoreBundleReference {
  readonly source: RuntimeCompiledArtifactsSource;
}

export type SessionAgentReference = BundleReference | HeldReference;

export interface AgentSandbox {
  readonly registry: RuntimeSandboxRegistry;
  readonly template: {
    readonly appRoot?: string;
    readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
    readonly preparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  };
}

export interface SessionAgent extends CoreSessionAgent {
  readonly reference: SessionAgentReference;
  readonly adapters: RuntimeAdapterRegistry;
  delegates(ctx: ContextReader): Readonly<Record<string, WorkflowAgentMetadata>>;
  roster(dynamicSelections: DynamicSubagentSelections): AgentRoster;
  sandbox(): Promise<AgentSandbox | undefined>;
  readonly compiled?: AgentNodeBundle;
}

export function holdSessionAgent(agent: SessionAgent): () => void {
  return holdCoreSessionAgent(agent);
}

export function resolveHeldSessionAgent(id: string): SessionAgent {
  return resolveHeldCoreSessionAgent(id) as SessionAgent;
}
