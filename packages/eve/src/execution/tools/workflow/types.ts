import type { SessionContext } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { WorkflowToolRunOwner } from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunEntry } from "#shared/action-types.js";
import type { JsonObject, JsonValue } from "#shared/json.js";

export interface WorkflowBodyDefinition {
  readonly agentContext: AgentSessionContext;
  readonly callId: string;
  readonly entry: WorkflowToolRunEntry;
  readonly executeInput?: JsonValue;
  readonly input: JsonObject;
  readonly session: SessionContext["session"];
  readonly stepIndex: number;
  readonly toolName: string;
  readonly workflowId: string;
}

export interface WorkflowToolRunInput extends WorkflowBodyDefinition {
  readonly hookToken: string;
  readonly owner: WorkflowToolRunOwner;
}

export interface WorkflowToolRunAddress {
  readonly hookToken: string;
  readonly runId: string;
}
