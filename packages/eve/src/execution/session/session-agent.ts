import type { RuntimeAdapterRegistry } from "#channel/registry.js";
import type { ModelMetadata } from "#compiler/model-catalog.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import type { ContextReader } from "#context/key.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { AgentRoster } from "#execution/agent-sessions/roster.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
  RuntimeModelReference,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export interface SessionAgentSettings {
  readonly compaction?: {
    readonly model?: RuntimeModelReference;
    readonly thresholdPercent?: number;
  };
  readonly eagerToolExecution?: boolean;
  readonly reasoning?: AgentReasoningDefinition;
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimitSetting;
  };
  readonly modelCallsPerStep?: number;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly workflowVm?: AgentWorkflowVmDefinition;
}

export interface BundleReference {
  readonly kind: "bundle";
  readonly source: RuntimeCompiledArtifactsSource;
  readonly nodeId?: string;
}

export interface HeldReference {
  readonly kind: "runtime";
  readonly id: string;
}

export type SessionAgentReference = BundleReference | HeldReference;

export interface AgentSandboxTemplate {
  readonly appRoot?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly prepareSandboxes?: () => Promise<void>;
  readonly preparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
}

export interface AgentSandbox {
  readonly registry: RuntimeSandboxRegistry;
  readonly template: AgentSandboxTemplate;
}

export interface SessionAgent {
  readonly id: string;
  readonly name?: string;
  readonly reference: SessionAgentReference;
  readonly nodeId?: string;
  readonly revision: () => Promise<string>;
  readonly harness: () => Promise<HarnessStack>;
  readonly settings: SessionAgentSettings;
  readonly adapters: RuntimeAdapterRegistry;
  delegates(ctx: ContextReader): Readonly<Record<string, WorkflowAgentMetadata>>;
  roster(dynamicSelections: DynamicSubagentSelections): AgentRoster;
  sandbox(): Promise<AgentSandbox | undefined>;
  connections(): readonly ResolvedConnectionDefinition[] | undefined;
  readonly appRoot?: string;
  readonly channels?: () => readonly ResolvedChannelDefinition[];
  readonly config?: RuntimeAgentDefinition;
  readonly configResolver?: boolean;
  readonly hostMetadata?: HostBuildMetadata;
  readonly modelMetadata?: () => Promise<ModelMetadata>;
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly source?: RuntimeCompiledArtifactsSource;
}

export function runtimeNodeId(agent: Pick<SessionAgent, "nodeId">): string {
  return agent.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
}

interface HeldAgent {
  readonly agent: SessionAgent;
  count: number;
}

const held = eveGlobal("eve.held-session-agents", () => new Map<string, HeldAgent>());

export function holdSessionAgent(agent: SessionAgent): () => void {
  if (agent.reference.kind !== "runtime")
    throw new Error(`Agent "${agent.id}" is compiled from files; only a held agent can be held.`);
  const { id } = agent.reference;
  let hold = held.get(id);
  if (hold?.agent !== agent) {
    hold = { agent, count: 0 };
    held.set(id, hold);
  }
  const thisHold = hold;
  thisHold.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    thisHold.count -= 1;
    if (thisHold.count === 0 && held.get(id) === thisHold) held.delete(id);
  };
}

export function resolveHeldSessionAgent(id: string): SessionAgent {
  const agent = held.get(id)?.agent;
  if (agent === undefined) {
    throw new Error(
      `No agent "${id}" is held in this process. A session of a held agent runs only where it is held: hold it (holdSessionAgent) before the session's steps do.`,
    );
  }
  return agent;
}
