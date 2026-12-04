import {
  generateId,
  type ToolResultPart,
  type ToolSet,
  type TypedToolCall,
  type TypedToolResult,
} from "ai";

import type { RememberRequest } from "#approval/evaluation.js";
import { projectToolLabel } from "#harness/action-presentation.js";
import { TOOL_EXECUTION_DENIED_MESSAGE } from "#harness/approval-outcome.js";
import type { AuthorizationSignal } from "#harness/authorization.js";
import type { Clearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { settleCall } from "#harness/session-machine/calls.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import type { HandleEventFn } from "#harness/types.js";
import { displayTitle } from "#protocol/session-projection/display-name.js";
import type { JsonObject } from "#shared/json.js";
import { snapshotValue } from "#shared/value-delta.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

export type SkillLoadResultPart = ToolResultPart & {
  readonly skillLoad?: { readonly identity: string; readonly revision: string };
};

export interface CallResult {
  readonly part: SkillLoadResultPart;
}

export const APPROVED_CALL_INTERRUPTED_MESSAGE =
  "The turn was cancelled while this approved tool call was running. It may have partially run; it was not retried.";

export interface ToolSignIn {
  readonly callId: string;
  readonly input: unknown;
  readonly toolName: string;
  readonly signal: AuthorizationSignal;
  readonly version?: string;
}

export interface CallOutcome {
  readonly callerOnly?: true;
  readonly remember?: RememberRequest;
  readonly clearance?: Clearance;
  readonly promoted?: PromotedTaskCall;
  readonly settled: readonly CallResult[];
  readonly toolResults: readonly TypedToolResult<ToolSet>[];
  readonly awaitsApproval?: true;
  readonly signIn?: ToolSignIn;
}

export interface InlineCallResults {
  readonly parts: readonly ToolResultPart[];
  readonly toolResults: readonly TypedToolResult<ToolSet>[];
  readonly approvals: readonly ApprovalAsk[];
  readonly promotedTasks: readonly PromotedTaskCall[];
  readonly signIns: readonly ToolSignIn[];
  readonly policyApprovals?: Readonly<Record<string, Clearance>>;
}

export const NO_INLINE_CALLS: InlineCallResults = {
  approvals: [],
  parts: [],
  promotedTasks: [],
  signIns: [],
  toolResults: [],
};

export async function publishDenial(
  call: { readonly callId: string; readonly input: unknown; readonly toolName: string },
  input: {
    readonly publish: HandleEventFn;
    readonly reason: string | undefined;
  },
): Promise<CallOutcome> {
  const part = {
    output: { reason: input.reason, type: "execution-denied" },
    toolCallId: call.callId,
    toolName: call.toolName,
    type: "tool-result",
  } satisfies ToolResultPart;
  await input.publish(
    settleCall(
      {
        callId: call.callId,
        isError: true,
        kind: "tool-result",
        output: {
          code: "TOOL_EXECUTION_DENIED",
          message: input.reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
          tool: { result: "not_run" },
        },
        toolName: call.toolName,
      },
      { rejected: true },
    ),
  );
  return { settled: [{ part }], toolResults: [] };
}

export function approvalRequest(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
): ApprovalAsk {
  const { toolCallId: callId, toolName } = call;
  const input: JsonObject =
    typeof call.input === "object" && call.input !== null && !Array.isArray(call.input)
      ? (call.input as JsonObject)
      : {};
  const label = projectToolLabel(definition, "start", input) ?? displayTitle(toolName);
  const prompt = authoredApprovalPrompt(call, definition);
  return {
    call: {
      callId,
      input,
      toolName,
      ...(definition?.version !== undefined && { version: definition.version }),
    },
    interactionId: generateId(),
    request: {
      allowFreeform: false,
      display: "confirmation",
      kind: "approval",
      options: [
        { id: "approve", label: "Approve", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
      prompt: prompt ?? `Approve ${label}?`,
    },
  };
}

export function approvalAsk(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
  decision: Pick<CallOutcome, "callerOnly" | "remember">,
): ApprovalAsk {
  return {
    ...approvalRequest(call, definition),
    ...(decision.callerOnly === true && { callerOnly: true as const }),
    remember: decision.remember,
  };
}

function authoredApprovalPrompt(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
): string | undefined {
  const approval = definition?.approval;
  if (approval === undefined || typeof approval === "function") return undefined;
  const input =
    typeof call.input === "object" && call.input !== null && !Array.isArray(call.input)
      ? (call.input as Record<string, unknown>)
      : {};
  const prompt = approval.prompt?.({
    callId: call.toolCallId,
    input: snapshotValue(input),
    toolName: call.toolName,
  });
  if (prompt !== undefined && typeof prompt !== "string") {
    throw new Error(`Tool "${call.toolName}" approval prompt must return a string.`);
  }
  return prompt;
}
