import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from "@workflow/errors";

import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { sessionTimeoutWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import type { SessionTimeoutWorkflowInput } from "#hosts/workflow/session/timeout-workflow.js";
import { resumeSessionInbox } from "#hosts/workflow/session-inbox/resume.js";
import { endStrandedSession } from "#hosts/workflow/session-inbox/end-stranded-session.js";
import { StrandedSessionOwnerError } from "#hosts/workflow/session-inbox/owner.js";
import { cancelRun, getWorld } from "#hosts/workflow/runtime/runtime.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { walkCauseChain } from "#shared/errors.js";

export interface StartSessionTimeoutInput extends SessionTimeoutWorkflowInput {
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export async function startSessionTimeoutStep(
  input: StartSessionTimeoutInput,
): Promise<{ readonly runId: string }> {
  "use step";

  const { retention, ...workflowInput } = input;
  const run = await startWorkflowOnCurrentDeployment(
    sessionTimeoutWorkflowReference,
    [workflowInput],
    retention === undefined ? undefined : { experimental_retention: retention },
  );
  return { runId: run.runId };
}

export async function signalSessionTimeoutStep(input: {
  readonly ownerRunId: string;
  readonly token: string;
}): Promise<void> {
  "use step";

  try {
    await resumeSessionInbox(input.token, {
      kind: "session-timeout",
      ownerRunId: input.ownerRunId,
    });
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) {
      if (error.ownerRunId !== input.ownerRunId) return;
      await endStrandedSession(error, input.token, "timeout");
      return;
    }
    if (!isInactiveTimeoutTarget(error)) {
      throw error;
    }
  }
}

export async function cancelSessionTimeoutStep(input: { readonly runId: string }): Promise<void> {
  "use step";

  try {
    await cancelRun(await getWorld(), input.runId, {
      cancelReason: "Session ended before its timeout",
    });
  } catch (error) {
    if (!isInactiveTimeoutTarget(error)) {
      throw error;
    }
  }
}

function isInactiveTimeoutTarget(error: unknown): boolean {
  for (const candidate of walkCauseChain(error)) {
    if (
      HookNotFoundError.is(candidate) ||
      WorkflowRunNotFoundError.is(candidate) ||
      RunExpiredError.is(candidate) ||
      EntityConflictError.is(candidate)
    ) {
      return true;
    }
  }
  return false;
}
