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
import { expireInteractionsDuringCallsStep } from "#hosts/workflow/tools/withdraw-step.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";

export function workflowSessionHost(boot: SessionBoot, inbox: SessionInboxHandle): SessionHost {
  return {
    moves: new SessionHandoff({
      checkpoint: {
        capabilities: boot.capabilities,
        retention: boot.retention,
        sessionTimeoutMs: boot.sessionTimeoutMs,
      },
      deploymentId: boot.deploymentId,
      inbox,
      isInitialOwner: boot.anchor.kind === "self",
      sessionId: boot.sessionId,
      sessionWritable: boot.sessionWritable,
    }),
    applyRunMessages: (input) => applyRunMessagesStep(input),
    cancelWork: (input) => cancelWorkflowWorkStep(input),
    expireInteractions: (input) => expireInteractionsDuringCallsStep(input),
    refreshChannelStatus: (input) => refreshChannelStatusStep(input),
    retireIdleTasks: (input) => retireIdleWorkflowTasksStep(input),
    runTurnStep: (input) =>
      turnStep(boot.retention === undefined ? input : { ...input, retention: boot.retention }),
    until: (at) => sleep(new Date(at)),
    toolStubs: workflowToolStubs,
  };
}
