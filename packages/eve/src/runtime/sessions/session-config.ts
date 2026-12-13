import type { AgentSessionRuntimeOverrides } from "#execution/agent-sessions/runtime-overrides.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";

export interface CompiledSessionRuntimeConfig {
  readonly agent?: never;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
}

export interface AgentSessionRuntimeConfig {
  readonly agent: SessionAgent;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly compiledArtifactsSource?: never;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: never;
}

export type SessionRuntimeConfig = CompiledSessionRuntimeConfig | AgentSessionRuntimeConfig;
