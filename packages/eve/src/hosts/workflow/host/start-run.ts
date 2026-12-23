import { workflowToolRunHookToken } from "#execution/tools/workflow/start.js";
import type {
  WorkflowToolRunAddress,
  WorkflowToolRunInput,
} from "#execution/tools/workflow/types.js";
import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";

export interface StartWorkflowToolRunOptions {
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export async function startWorkflowToolRun(
  input: Omit<WorkflowToolRunInput, "hookToken">,
  options?: StartWorkflowToolRunOptions,
): Promise<WorkflowToolRunAddress> {
  const hookToken = workflowToolRunHookToken(input);
  const retention = options?.retention;
  const run =
    retention === undefined
      ? await startWorkflowOnCurrentDeployment(workflowToolRunWorkflowReference, [
          { ...input, hookToken },
        ])
      : await startWorkflowOnCurrentDeployment(
          workflowToolRunWorkflowReference,
          [{ ...input, hookToken }],
          { experimental_retention: retention },
        );
  return { hookToken, runId: run.runId };
}
