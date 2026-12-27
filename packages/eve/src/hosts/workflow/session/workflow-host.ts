import { sleep } from "@workflow/core";
import { applyRunMessagesStep } from "#hosts/workflow/tools/apply-run-messages-step.js";
import {
  cancelWorkflowWorkStep,
  retireIdleWorkflowTasksStep,
} from "#hosts/workflow/tools/workflow-work-steps.js";
import type { SessionInboxHandle } from "#execution/session-inbox/inbox.js";
import { SessionHandoff } from "#hosts/workflow/session/handoff.js";
import type { SessionBoot, SessionHost } from "#execution/session/program.js";
import { turnStep } from "#hosts/workflow/host/turn-step.js";
import { refreshChannelStatusStep } from "#hosts/workflow/session/status-keepalive-step.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";

export function workflowSessionHost(boot: SessionBoot, inbox: SessionInboxHandle): SessionHost {
  let pendingOwnerAttributes = boot.ensureSessionOwnerAttributes;
  return {
    moves: new SessionHandoff({
      checkpoint: {
        capabilities: boot.capabilities,
        retention: boot.retention,
        sessionTimeoutMs: boot.sessionTimeoutMs,
      },
      deploymentId: boot.deploymentId,
      ...(boot.disposePortalHook !== undefined && { disposePortalHook: boot.disposePortalHook }),
      inbox,
      isInitialOwner: boot.anchor.kind === "self",
      sessionId: boot.sessionId,
      sessionWritable: boot.sessionWritable,
    }),
    applyRunMessages: (input) => applyRunMessagesStep(input),
    cancelWork: (input) => cancelWorkflowWorkStep(input),
    refreshChannelStatus: (input) => refreshChannelStatusStep(input),
    retireIdleTasks: (input) => retireIdleWorkflowTasksStep(input),
    runTurnStep: async (input) => {
      const ownerAttributes = pendingOwnerAttributes;
      const result = await turnStep({
        ...input,
        ...(boot.retention !== undefined && { retention: boot.retention }),
        ...(ownerAttributes !== undefined && { ensureSessionOwnerAttributes: ownerAttributes }),
      });
      if (result.ownerAttributesSynced === true) pendingOwnerAttributes = undefined;
      return result;
    },
    until: (at) => sleep(new Date(at)),
    toolStubs: workflowToolStubs,
  };
}
