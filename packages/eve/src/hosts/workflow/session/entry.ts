import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";
import { runPreparedSession } from "#execution/session/program.js";
import { workflowSessionHost } from "#hosts/workflow/session/workflow-host.js";
import { getWorkflowMetadata, getWritable } from "@workflow/core";
import { bootInitialOwner, type InitialOwnerPorts } from "#execution/session/owner-boot.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import type { WorkflowEntryInput, WorkflowEntryResult } from "#execution/session/entry-input.js";

export async function workflowEntry(input: WorkflowEntryInput): Promise<WorkflowEntryResult> {
  "use workflow";

  const sessionId = getWorkflowMetadata().workflowRunId;
  const boot = await bootInitialOwner(input, sessionId, workflowOwnerPorts(sessionId));
  if (boot === undefined) return { output: "" };
  const result = await runPreparedSession(
    boot.session,
    boot.inbox,
    workflowSessionHost(boot.session),
  );
  return { output: result.output };
}

export function workflowOwnerPorts(sessionId: string): InitialOwnerPorts<SessionHook> {
  return {
    sessionWritable: getWritable<Uint8Array>(),
    inboxTransport: workflowInboxTransport(sessionId),
    timeouts: createSessionTimeoutControl,
    settleContinuationConflict: (conflict) => settleContinuationConflictStep(conflict),
  };
}
