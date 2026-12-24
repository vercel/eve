import type { PreparedRuntimeTool } from "#execution/session/prepared-runtime-tool.js";
import type { WorkspaceRuntimeSpec } from "#sandbox/workspace-types.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelDefinition,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export const BOOTSTRAP_RUNTIME_MODEL_ID = "eve-bootstrap-model";

export type { RuntimeModelReference } from "#shared/agent-definition.js";

export type RuntimeDynamicModelReference = Readonly<
  ModuleSourceRef & {
    definition?: PublicAgentDynamicModelDefinition;
  }
>;

interface RuntimeTurnAgentBase {
  readonly id: string;
  readonly compactionModel?: RuntimeModelReference;
  readonly nodeId?: string;
  readonly reasoning?: AgentReasoningDefinition;
  readonly tools: readonly PreparedRuntimeTool[];
  readonly workspaceSpec: WorkspaceRuntimeSpec;
}

export type RuntimeTurnAgent = RuntimeTurnAgentBase &
  (
    | {
        readonly configResolver?: never;
        readonly dynamicModel?: never;
        readonly model: RuntimeModelReference;
      }
    | {
        readonly dynamicModel: RuntimeDynamicModelReference;
        readonly configResolver?: never;
        readonly model?: never;
      }
    | {
        readonly configResolver: true;
        readonly dynamicModel?: never;
        readonly model?: never;
      }
  );

export const BOOTSTRAP_RUNTIME_SYSTEM_PROMPT =
  "You are the eve bootstrap agent. Be concise, stay grounded in the current conversation, and do not assume tools are available unless the runtime provides them.";
