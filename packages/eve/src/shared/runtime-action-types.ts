import type { ClearedBy } from "#protocol/session-events/families/call-types.js";
import type { AgentTurnOutcome } from "#shared/agent-turn-outcome.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export type RuntimeToolCallActionRequest = {
  callId: string;
  input: JsonObject;
  kind: "tool-call";
  toolName: string;
};

export type RuntimeSubagentCallActionRequest = {
  callId: string;
  description: string;
  input: JsonObject;
  kind: "subagent-call";
  name: string;
  nodeId: string;
  subagentName: string;
};

export type RuntimeRemoteAgentCallActionRequest = {
  callId: string;
  description: string;
  input: JsonObject;
  kind: "remote-agent-call";
  name: string;
  nodeId: string;
  remoteAgentName: string;
};

export type RuntimeWorkflowToolCallActionRequest = {
  callId: string;
  input: JsonObject;
  kind: "workflow-tool-call";
  toolName: string;
  workflowId: string;
};

export type RuntimeSubagentDispatchRequest = RuntimeSubagentCallActionRequest;

export type RuntimeRemoteAgentDispatchRequest = RuntimeRemoteAgentCallActionRequest;

export type WorkflowToolRunEntry = Exclude<
  WorkflowToolCallEntry,
  { readonly entryPoint: "receive" }
>;

export type WorkflowToolCallEntry =
  | { entryPoint: "execute" }
  | { entryPoint: "task"; taskId: string }
  | { entryPoint: "serve"; taskId: string }
  | { entryPoint: "receive"; taskId: string };

export type RuntimeWorkflowTaskRequest = {
  callId: string;
  admission?: { callId: string; fingerprint: string } | undefined;
  clearedBy?: ClearedBy | undefined;
  entry: WorkflowToolCallEntry;
  executeInput?: JsonValue | undefined;
  input: JsonObject;
  kind: "workflow-task";
  preview?: string | undefined;
  toolName: string;
  workflowId: string;
};

type RuntimeLoadSkillActionRequest = {
  callId: string;
  input: JsonObject;
  kind: "load-skill";
  name: string;
};

export type RuntimeActionRequest =
  | RuntimeLoadSkillActionRequest
  | RuntimeRemoteAgentCallActionRequest
  | RuntimeSubagentCallActionRequest
  | RuntimeToolCallActionRequest
  | RuntimeWorkflowToolCallActionRequest;

export type RuntimeAgentDispatchRequest =
  | RuntimeRemoteAgentDispatchRequest
  | RuntimeSubagentDispatchRequest;

export type RuntimeToolResultActionResult = {
  callId: string;
  errorName?: string | undefined;
  isError?: boolean | undefined;
  kind: "tool-result";
  output: JsonValue;
  toolName: string;
};

export interface RuntimeSubagentChildResult {
  readonly callId: string;
  readonly isError?: boolean;
  readonly kind: "subagent-result";
  readonly origin: "child";
  readonly outcome: AgentTurnOutcome;
  readonly output: JsonValue;
  readonly replyId?: string;
  readonly subagentName: string;
  readonly usage?: TokenUsage;
  readonly usageByModel?: import("#shared/token-usage.js").UsageByModel;
}

export type RuntimeSubagentDispatchFailure = {
  callId: string;
  isError: true;
  kind: "subagent-result";
  origin: "dispatch";
  output: JsonValue;
  subagentName: string;
};

export type RuntimeSubagentResult = RuntimeSubagentChildResult | RuntimeSubagentDispatchFailure;

type RuntimeLoadSkillActionResult = {
  callId: string;
  isError?: boolean | undefined;
  kind: "load-skill-result";
  name: string;
  output: JsonValue;
};

export type RuntimeActionResult =
  | RuntimeLoadSkillActionResult
  | RuntimeSubagentResult
  | RuntimeToolResultActionResult;
