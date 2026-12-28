import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";
import { runPreparedSession } from "#execution/session/program.js";
import { workflowSessionHost } from "#hosts/workflow/session/workflow-host.js";
import { createHook, getWorkflowMetadata, getWritable, type Hook } from "@workflow/core";
import { bootInitialOwner, type InitialOwnerPorts } from "#execution/session/owner-boot.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import {
  createWorkflowCodeUpgradePort,
  isWorkflowUpgradeEntry,
  runWorkflowUpgradeSuccessor,
  workflowAnchorToken,
  type WorkflowUpgradeInput,
} from "#hosts/workflow/session/code-upgrade.js";
import type { WorkflowEntryInput, WorkflowEntryResult } from "#execution/session/entry-input.js";

export type WorkflowSessionEntryInput =
  | WorkflowEntryInput
  | { readonly upgrade: WorkflowUpgradeInput };

export async function workflowEntry(
  input: WorkflowSessionEntryInput,
): Promise<WorkflowEntryResult> {
  "use workflow";

  if (isWorkflowUpgradeEntry(input)) {
    const { upgrade } = input;
    return await runWorkflowUpgradeSuccessor(upgrade, (boot, inbox, onUpgraded) =>
      workflowSessionHost(boot, {
        codeUpgrade: createWorkflowCodeUpgradePort({
          anchorToken: upgrade.anchorToken,
          inbox,
          onUpgraded,
          retention: boot.retention,
          sessionId: boot.sessionId,
          sessionTimeoutControl: boot.sessionTimeoutControl,
          sessionWritable: boot.sessionWritable,
        }),
      }),
    );
  }

  const sessionId = getWorkflowMetadata().workflowRunId;
  const boot = await bootInitialOwner(input, sessionId, workflowOwnerPorts(sessionId));
  if (boot === undefined) return { output: "" };
  const anchorToken = workflowAnchorToken(sessionId);
  let anchor: Hook<void> | undefined;
  let upgraded = false;
  try {
    const result = await runPreparedSession(
      boot.session,
      boot.inbox,
      workflowSessionHost(boot.session, {
        codeUpgrade: createWorkflowCodeUpgradePort({
          anchorToken,
          inbox: boot.inbox,
          onBeforeTransfer: () => {
            anchor ??= createHook<void>({ token: anchorToken });
          },
          onUpgraded: () => {
            upgraded = true;
          },
          retention: boot.session.retention,
          sessionId,
          sessionTimeoutControl: boot.session.sessionTimeoutControl,
          sessionWritable: boot.session.sessionWritable,
        }),
      }),
    );
    if (upgraded && anchor !== undefined) {
      await anchor;
      return { output: "" };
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
