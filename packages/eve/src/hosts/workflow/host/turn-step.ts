import { getWorkflowMetadata } from "@workflow/core";
import {
  recordRemoteChildBinding,
  recordRemoteReplySecret,
} from "#hosts/workflow/runtime/child-binding.js";
import { traceSessionHandover } from "#hosts/workflow/session/handover-tracing.js";
import { turnStepOn, type SessionStepHost } from "#hosts/workflow/session/turn-step.js";
import type { TurnStepInput, TurnStepResult } from "#execution/session/turn-step-types.js";
import { workflowAgentSessions } from "#hosts/workflow/agent-sessions/steps.js";
import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { createWorkflowRuntime, workflowHost } from "#hosts/workflow/runtime/workflow-runtime.js";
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
    agentSessions: workflowAgentSessions,
    callbackBaseUrl,
    createRuntime: createWorkflowRuntime,
    recordRemoteBinding: recordRemoteChildBinding,
    recordRemoteReplySecret,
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
  if (input.handover !== undefined) {
    traceSessionHandover(
      "inbox_unblocked",
      input.sessionState.sessionId,
      input.handover.attemptKey,
      {
        "eve.handoff.buffered_payload_count": input.handover.payloadCount,
        "eve.handoff.applied_at_ms": input.handover.appliedAtMs,
        "eve.handoff.applied_at_clock": "workflow",
      },
    );
  }
  return await turnStepOn(workflowStepHost(input.retention))(input);
}
