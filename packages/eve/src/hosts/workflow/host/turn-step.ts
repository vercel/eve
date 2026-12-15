import { getWorkflowMetadata } from "#compiled/@workflow/core/index.js";
import { traceSessionHandover } from "#hosts/workflow/session/handover-tracing.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import type { TurnStepInput, TurnStepResult } from "#execution/session/turn-step-types.js";
import { workflowHost } from "#hosts/workflow/host/host.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";
import { setEveAttributes } from "#hosts/workflow/runtime/emit-attributes.js";
import { withConfirmedFailureWrites } from "#hosts/workflow/runtime/session-stream.js";

function workflowStepHost(): SessionStepHost {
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
  const run = turnStepOn(workflowStepHost());
  if (input.recover === undefined || input.recover.stopped || input.input?.control !== undefined)
    return await run(input);
  return await withConfirmedFailureWrites(
    input.sessionState.sessionId,
    input.sessionWritable,
    (sessionWritable) => run({ ...input, sessionWritable }),
  );
}
