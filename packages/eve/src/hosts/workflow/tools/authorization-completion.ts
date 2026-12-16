import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import {
  getStepMetadata,
  getWorkflowMetadata,
  getWritable,
} from "#compiled/@workflow/core/index.js";
import { getAuthorizationResults } from "#harness/authorization.js";
import type { ContextAccessor } from "#context/key.js";
import type { AlsContext } from "#context/container.js";
import { consumeAuthorizationResult } from "#execution/hitl/authorization-attempts.js";
import { getRun } from "#hosts/workflow/runtime/runtime.js";
import {
  completeScopedAuthorization,
  type ScopedAuthorization,
} from "#connections/runtime/scoped-authorization.js";

export async function completeWorkflowStepAuthorization(
  scoped: ScopedAuthorization,
  ctx: ContextAccessor & Pick<AlsContext, "delete">,
): Promise<boolean> {
  const result = getAuthorizationResults(ctx).find(
    (result) => result.name === scoped.scope && result.instanceId === scoped.instanceId,
  );
  if (result === undefined) {
    return false;
  }

  if (activeInProcessWorkflowShim() !== undefined) {
    return await completeScopedAuthorization(scoped);
  }

  const namespace =
    result.attemptId === undefined
      ? `eve.authorization.${getStepMetadata().stepId}.${scoped.instanceId ?? scoped.scope}`
      : `eve.authorization.${result.attemptId}`;
  const stream = getRun(getWorkflowMetadata().workflowRunId).getReadable({ namespace });
  try {
    if ((await stream.getTailIndex()) >= 0) {
      consumeAuthorizationResult(scoped.scope, scoped.instanceId, ctx);
      return true;
    }
  } finally {
    await stream.cancel().catch(() => {});
  }

  if (!(await completeScopedAuthorization(scoped))) {
    return false;
  }
  const writer = getWritable<true>({ namespace }).getWriter();
  try {
    await writer.write(true);
  } finally {
    writer.releaseLock();
  }
  return true;
}
