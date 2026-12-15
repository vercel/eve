import type { StepResult, ToolSet } from "ai";

import type { InlineCallResults, ToolSignIn } from "#execution/tool-port/call-executor.js";
import type { Clearance } from "#harness/clearance.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

export type HarnessStepResult = Pick<
  StepResult<ToolSet>,
  | "content"
  | "finishReason"
  | "providerMetadata"
  | "response"
  | "text"
  | "toolCalls"
  | "toolResults"
  | "usage"
> & {
  readonly callId?: string;
  readonly excludedTools?: readonly string[];
  readonly continuations?: InlineCallResults["continuations"];
  readonly workflow?: InlineCallResults["workflow"];
  readonly approvalRequests?: readonly ApprovalAsk[];
  readonly policyApprovals?: Readonly<Record<string, Clearance>>;
  readonly promotedTasks?: readonly PromotedTaskCall[];
  readonly signIns?: readonly ToolSignIn[];
};
