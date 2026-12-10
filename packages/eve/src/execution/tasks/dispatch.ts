import type { BackgroundDispatch, BackgroundDispatchResult } from "#context/core-host.js";
import { collectProgramWorkflowCalls } from "#execution/code-mode/program-calls.js";
import { commitCallEntry, commitTask } from "#execution/tasks/model-step.js";
import { isTaskTool } from "#execution/tasks/tool-entry-point.js";
import {
  resolveToolCallInputObject,
  type CoordinationToolCall,
} from "#execution/tool-port/coordination.js";
import { requireClearance, type Clearance } from "#harness/clearance.js";
import type { HarnessSession, HarnessToolLookup } from "#harness/types.js";
import { admitWorkflowTask } from "#execution/tasks/workflow-admission.js";
import type { RuntimeWorkflowTaskRequest, WorkflowToolCallEntry } from "#shared/action-types.js";
import type { JsonObject } from "#shared/json.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

export function dispatchCalls(
  session: HarnessSession,
  dispatch: BackgroundDispatch,
): BackgroundDispatchResult {
  if (dispatch.owner !== undefined) {
    return {
      requests: collectProgramWorkflowCalls(
        dispatch.calls.map(({ input, toolCallId: callId, toolName }) => ({
          callId,
          clearance: clearanceOf(dispatch.clearances, callId),
          input: resolveToolCallInputObject(input, { callId, toolName }),
          toolName,
        })),
        dispatch.tools,
      ),
      session,
    };
  }
  const dispatched = collectWorkflowCalls({
    clearances: dispatch.clearances,
    session,
    toolCalls: dispatch.calls,
    tools: dispatch.tools,
    turnId: dispatch.turnId,
  });
  const promoted = collectPromotedTasks({
    promotedTasks: dispatch.promoted ?? [],
    session: dispatched.session,
    turnId: dispatch.turnId,
  });
  return {
    requests: [...dispatched.workflowRequests, ...promoted.workflowRequests],
    session: promoted.session,
  };
}

function clearanceOf(clearances: Readonly<Record<string, Clearance>>, callId: string): Clearance {
  const clearance = clearances[callId];
  if (clearance === undefined) throw new Error(`Call "${callId}" has no clearance to dispatch.`);
  return clearance;
}

export function collectWorkflowCalls(input: {
  readonly clearances: Readonly<Record<string, Clearance>>;
  readonly session: HarnessSession;
  readonly toolCalls: readonly CoordinationToolCall[];
  readonly tools: HarnessToolLookup;
  readonly turnId: string;
}): {
  readonly session: HarnessSession;
  readonly workflowRequests: readonly RuntimeWorkflowTaskRequest[];
} {
  let { session } = input;
  const workflowRequests: RuntimeWorkflowTaskRequest[] = [];
  for (const toolCall of input.toolCalls) {
    const definition = input.tools.get(toolCall.toolName);
    if (isTaskTool(definition)) continue;
    const clearance = clearanceOf(input.clearances, toolCall.toolCallId);
    requireClearance(clearance, toolCall.toolCallId);
    const committed = commitCallEntry(session, {
      callId: toolCall.toolCallId,
      definition,
      input: resolveToolCallInputObject(toolCall.input, {
        callId: toolCall.toolCallId,
        toolName: toolCall.toolName,
      }),
      toolName: toolCall.toolName,
      turnId: input.turnId,
    });
    session = committed.session;
    workflowRequests.push(
      admitWorkflowTask(
        createCoordinationRequestFromToolCall({
          entry: committed.entry,
          input: committed.input,
          toolCall,
          tools: input.tools,
        }),
        clearance,
      ),
    );
  }
  return { session, workflowRequests };
}

function collectPromotedTasks(input: {
  readonly promotedTasks: readonly PromotedTaskCall[];
  readonly session: HarnessSession;
  readonly turnId: string;
}): {
  readonly session: HarnessSession;
  readonly workflowRequests: readonly RuntimeWorkflowTaskRequest[];
} {
  let { session } = input;
  const workflowRequests: RuntimeWorkflowTaskRequest[] = [];
  for (const promoted of input.promotedTasks) {
    requireClearance(promoted.clearance, promoted.callId);
    const resolvedInput = resolveToolCallInputObject(promoted.input, {
      callId: promoted.callId,
      toolName: promoted.toolName,
    });
    const committed = commitTask(
      session,
      { callId: promoted.callId, toolName: promoted.toolName, turnId: input.turnId },
      "task",
      resolvedInput,
    );
    session = committed.session;
    workflowRequests.push(
      admitWorkflowTask(
        {
          callId: promoted.callId,
          entry: committed.entry,
          executeInput: promoted.handoff,
          input: committed.input,
          kind: "workflow-task",
          ...(promoted.preview !== undefined && { preview: promoted.preview }),
          toolName: promoted.toolName,
          workflowId: promoted.workflowId,
        },
        promoted.clearance,
      ),
    );
  }
  return { session, workflowRequests };
}

export function createCoordinationRequestFromToolCall(input: {
  readonly entry: WorkflowToolCallEntry;
  readonly input: JsonObject;
  readonly toolCall: CoordinationToolCall;
  readonly tools: HarnessToolLookup;
}): RuntimeWorkflowTaskRequest {
  const definition = input.tools.get(input.toolCall.toolName);
  if (definition?.workflowId === undefined) {
    throw new Error(`Workflow tool "${input.toolCall.toolName}" has no workflow.`);
  }
  return {
    callId: input.toolCall.toolCallId,
    entry: input.entry,
    executeInput: definition.executeInput?.(input.input),
    input: input.input,
    kind: "workflow-task",
    toolName: input.toolCall.toolName,
    workflowId: definition.workflowId,
  };
}
