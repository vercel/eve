import { deliverWorkflowRunInterrupt } from "#execution/stop-runs.js";
import type { WorkflowToolRunAddress } from "#execution/tools/workflow/types.js";

export async function interruptWorkflowToolRun(run: WorkflowToolRunAddress): Promise<void> {
  "use step";

  await deliverWorkflowRunInterrupt(run);
}
