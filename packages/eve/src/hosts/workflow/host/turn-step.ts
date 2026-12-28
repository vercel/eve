import { getWorkflowMetadata } from "@workflow/core";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import type { TurnStepInput, TurnStepResult } from "#execution/session/turn-step-types.js";
import { workflowHost } from "#hosts/workflow/host/host.js";
import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";
import { setEveAttributes } from "#hosts/workflow/runtime/emit-attributes.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";

function workflowStepHost(retention?: AgentWorkflowRetentionDefinition): SessionStepHost {
  let callbackBaseUrl: string | undefined;
  try {
    const metadata = getWorkflowMetadata();
    if (typeof metadata.url === "string")
      callbackBaseUrl = resolveWorkflowCallbackBaseUrl(metadata.url);
  } catch {}
  return {
    callbackBaseUrl,
    createRuntime: createWorkflowRuntime,
    setAttributes: setEveAttributes,
    startWorkflowRun:
      retention === undefined
        ? startWorkflowToolRun
        : (runInput) => startWorkflowToolRun(runInput, { retention }),
    toolStubs: workflowToolStubs,
    deliver: (to, payload) => workflowHost.deliver(to, payload),
  };
}

export async function turnStep(input: TurnStepInput): Promise<TurnStepResult> {
  "use step";
  return await turnStepOn(workflowStepHost(input.retention))(input);
}
