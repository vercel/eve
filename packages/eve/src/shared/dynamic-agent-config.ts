import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type {
  AgentLimitsDefinition,
  AgentReasoningDefinition,
  AgentToolExposure,
} from "#shared/agent-definition.js";

export interface DynamicSubagentAgentConfig {
  readonly compaction?: {
    readonly model?: DynamicSubagentModelReference;
    readonly thresholdPercent?: number;
  };
  readonly description: string;
  readonly disallowedTools?: readonly string[];
  readonly limits?: Pick<AgentLimitsDefinition, "maxSteps" | "sessionTimeoutMs">;
  readonly model: DynamicSubagentModelReference;
  readonly reasoning?: AgentReasoningDefinition;
  readonly tool?: AgentToolExposure;
  readonly tools?: readonly string[];
}

export type DynamicSubagentModelReference = RuntimeModelReference;

export interface DynamicRemoteAgentConfig {
  readonly description: string;
  readonly forwardPrincipal?: boolean;
  readonly path: string;
  readonly tool?: AgentToolExposure;
  readonly url: string;
  readonly credentials?: true;
}

export function assertDynamicSubagentConfigSelected(
  configResolver: boolean | undefined,
  config: unknown,
): void {
  if (configResolver === true && config === undefined) {
    throw new Error("Dynamic subagent execution requires a selected concrete agent config.");
  }
}
