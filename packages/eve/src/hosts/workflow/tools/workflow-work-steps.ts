import type { SessionStepInput } from "#execution/publish-session-events.js";
import type { SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import {
  cancelWorkflowWork,
  retireIdleWorkflowTasks,
  type WorkflowWorkCancellationInput,
} from "#execution/tools/workflow/cancel-work.js";

export async function cancelWorkflowWorkStep(
  input: SessionStepInput & WorkflowWorkCancellationInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, cancelWorkflowWork);
}

export async function retireIdleWorkflowTasksStep(
  input: SessionStepInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, retireIdleWorkflowTasks);
}
