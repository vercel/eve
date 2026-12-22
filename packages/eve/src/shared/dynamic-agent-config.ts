import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type {
  AgentLimitsDefinition,
  AgentReasoningDefinition,
  AgentToolExposure,
} from "#shared/agent-definition.js";
import type { JsonValue } from "#shared/json.js";

export interface DynamicSubagentMaxStepsHarnessSpec {
  readonly kind: "max-steps";
  readonly limit: number;
  readonly onExceed?: "cancel" | "fail" | "wrapUp";
}

export type DynamicSubagentHarnessConfig =
  | false
  | DynamicSubagentMaxStepsHarnessSpec
  | { readonly replace: DynamicSubagentMaxStepsHarnessSpec }
  | { readonly kind: "resolver"; readonly binding?: JsonValue };

export interface DynamicSubagentExperimentalConfig {
  readonly eagerToolExecution?: boolean;
  readonly harness?: DynamicSubagentHarnessConfig;
}

export interface DynamicSubagentAgentConfig {
  readonly compaction?: {
    readonly model?: DynamicSubagentModelReference;
    readonly thresholdPercent?: number;
  };
  readonly description: string;
  readonly experimental?: DynamicSubagentExperimentalConfig;
  readonly limits?: Pick<AgentLimitsDefinition, "sessionTimeoutMs">;
  readonly model: DynamicSubagentModelReference;
  readonly reasoning?: AgentReasoningDefinition;
  readonly tool?: AgentToolExposure;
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
