import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";
import { runPreparedSession } from "#execution/session/program.js";
import { createHook, getWorkflowMetadata, getWritable, type Hook } from "@workflow/core";
import {
  isLegacyV30HandoffEntry,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import { bootInitialOwner, type InitialOwnerPorts } from "#execution/session/owner-boot.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import {
  isWorkflowUpgradeEntry,
  runLegacyV30HandoffSuccessor,
  runWorkflowUpgradeSuccessor,
  workflowAnchorToken,
  workflowCodeUpgradeHost,
  type WorkflowUpgradeInput,
} from "#hosts/workflow/session/code-upgrade.js";
import type { WorkflowEntryInput, WorkflowEntryResult } from "#execution/session/entry-input.js";

export type WorkflowSessionEntryInput =
  | WorkflowEntryInput
  | { readonly upgrade: WorkflowUpgradeInput }
  | LegacyV30HandoffInput;

export async function workflowEntry(
  input: WorkflowSessionEntryInput,
): Promise<WorkflowEntryResult> {
  "use workflow";

  if (isLegacyV30HandoffEntry(input)) return await runLegacyV30HandoffSuccessor(input);
  if (isWorkflowUpgradeEntry(input)) return await runWorkflowUpgradeSuccessor(input.upgrade);

  const sessionId = getWorkflowMetadata().workflowRunId;
  const boot = await bootInitialOwner(input, sessionId, workflowOwnerPorts(sessionId));
  if (boot === undefined) return { output: "" };
  const anchorToken = workflowAnchorToken(sessionId);
  let anchor: Hook<WorkflowEntryResult> | undefined;
  let upgraded = false;
  try {
    const result = await runPreparedSession(
      boot.session,
      boot.inbox,
      workflowCodeUpgradeHost(boot.session, boot.inbox, {
        anchorToken,
        onBeforeTransfer: () => {
          anchor ??= createHook<WorkflowEntryResult>({ token: anchorToken });
        },
        onUpgraded: () => {
          upgraded = true;
        },
      }),
    );
    if (upgraded && anchor !== undefined) {
      const anchored = await anchor;
      return { output: anchored.output };
    }
    return { output: result.output };
  } finally {
    await anchor?.dispose();
  }
}

export function workflowOwnerPorts(sessionId: string): InitialOwnerPorts<SessionHook> {
  return {
    sessionWritable: getWritable<Uint8Array>(),
    inboxTransport: workflowInboxTransport(sessionId),
    timeouts: createSessionTimeoutControl,
    settleContinuationConflict: (conflict) => settleContinuationConflictStep(conflict),
  };
}
