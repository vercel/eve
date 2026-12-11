import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { workflowRunHost } from "#hosts/workflow/tools/workflow-run-host.js";

export async function workflowToolRunWorkflow(input: WorkflowToolRunInput): Promise<void> {
  "use workflow";

  await runWorkflowToolRun(input, workflowRunHost);
}
