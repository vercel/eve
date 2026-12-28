import { sleep } from "@workflow/core";
import { applyRunMessagesStep } from "#hosts/workflow/tools/apply-run-messages-step.js";
import { cancelWorkflowWorkStep } from "#hosts/workflow/tools/workflow-work-steps.js";
import type { SessionBoot, SessionHost } from "#execution/session/program.js";
import { turnStep } from "#hosts/workflow/host/turn-step.js";
import { refreshChannelStatusStep } from "#hosts/workflow/session/status-keepalive-step.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";

export function workflowSessionHost(
  boot: Pick<SessionBoot, "retention">,
  options?: { readonly codeUpgrade?: SessionHost["codeUpgrade"] },
): SessionHost {
  return {
    applyRunMessages: (input) => applyRunMessagesStep(input),
    cancelWork: (input) => cancelWorkflowWorkStep(input),
    ...(options?.codeUpgrade !== undefined && { codeUpgrade: options.codeUpgrade }),
    refreshChannelStatus: (input) => refreshChannelStatusStep(input),
    runTurnStep: (input) =>
      turnStep(boot.retention === undefined ? input : { ...input, retention: boot.retention }),
    until: (at) => sleep(new Date(at)),
    toolStubs: workflowToolStubs,
  };
}
