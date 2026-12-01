import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { AgentRoster } from "#execution/agent-sessions/roster.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { CrossChannelTarget } from "#channel/cross-channel-receive.js";
import type { Runtime } from "#channel/types.js";
import type { ContextReader } from "#context/key.js";
import type { Definition } from "#definitions/definition.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { DurableCompiledArtifactsSource } from "#runtime/durable-compiled-artifacts-source.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export interface SessionAgentSettings {
  readonly compaction?: {
    readonly strategy?: CompactionStrategy;
    readonly model?: RuntimeModelReference;
    readonly thresholdPercent?: number;
  };
  readonly reasoning?: AgentReasoningDefinition;
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit;
  };
  readonly modelCallsPerStep?: number;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export interface BundleReference {
  readonly kind: "bundle";
  readonly source: DurableCompiledArtifactsSource;
  readonly nodeId?: string;
}

export interface HeldReference {
  readonly kind: "runtime";
  readonly id: string;
}

export type SessionAgentReference = BundleReference | HeldReference;

export interface AgentSandbox {
  readonly registry: RuntimeSandboxRegistry;
  readonly template:
    | { readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource }
    | {
        readonly appRoot: string;
        readonly preparedArtifact: () => Promise<SandboxPreparedArtifact>;
      };
}

export interface SessionAgent {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly reference: SessionAgentReference;
  readonly nodeId?: string;
  readonly revision: () => Promise<string>;
  readonly definitions: () => Promise<readonly Definition[]>;
  readonly settings: SessionAgentSettings;
  readonly adapters: RuntimeAdapterRegistry;
  delegates(ctx: ContextReader): Readonly<Record<string, WorkflowAgentMetadata>>;
  roster(dynamicSelections: DynamicSubagentSelections): AgentRoster;
  sandbox(): Promise<AgentSandbox | undefined>;
  connections(): readonly ResolvedConnectionDefinition[] | undefined;
  readonly compiled?: CompiledRuntimeAgentBundle;
  readonly crossChannelRuntime?: Runtime;
  readonly crossChannelTargets?: readonly CrossChannelTarget[];
}

export function runtimeNodeId(agent: Pick<SessionAgent, "nodeId">): string {
  return agent.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
}

interface HeldAgent {
  readonly agent: SessionAgent;
  count: number;
}

const HELD_AGENTS_GLOBAL_KEY = Symbol.for("eve.held-session-agents");
const held = ((globalThis as { [HELD_AGENTS_GLOBAL_KEY]?: Map<string, HeldAgent> })[
  HELD_AGENTS_GLOBAL_KEY
] ??= new Map());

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
