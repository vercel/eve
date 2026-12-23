import type {
  CoordinationDispatchInput,
  CoordinationDispatchResult,
} from "#execution/coordination-dispatch-shared.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import { dispatchCoordinationOn } from "#hosts/workflow/runtime/coordination-dispatch-step.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";

export async function dispatchCoordinationStep(
  input: CoordinationDispatchInput,
): Promise<WithSessionStateDelta<CoordinationDispatchResult>> {
  "use step";
  const { retention } = input;
  const startRun: StartWorkflowToolRun =
    retention === undefined
      ? startWorkflowToolRun
      : (runInput) => startWorkflowToolRun(runInput, { retention });
  return await dispatchCoordinationOn(startRun)(input);
}
