import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";

export interface ProgramAgentCallInput {
  readonly target: string;
  readonly message: string;
  readonly model?: string;
  readonly reasoning?: AgentReasoningDefinition;
  readonly outputSchema?: JsonObject;
}

export const PROGRAM_AGENT_CALL_WORKFLOW_NAME = "programAgentCallWorkflow";

export const programAgentCallWorkflowReference = {
  workflowId: `workflow//${EVE_PACKAGE_NAME}//${PROGRAM_AGENT_CALL_WORKFLOW_NAME}`,
};

export const AGENT_MODELS_SERVE_WORKFLOW_NAME = "agentModelsServeWorkflow";

export const agentModelsServeWorkflowReference = {
  workflowId: `workflow//${EVE_PACKAGE_NAME}//${AGENT_MODELS_SERVE_WORKFLOW_NAME}`,
};
