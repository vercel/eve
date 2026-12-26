import { HookNotFoundError } from "@workflow/errors";
import { workflowToolRunHookToken } from "#execution/tools/workflow/start.js";
import type {
  WorkflowToolRunAddress,
  WorkflowToolRunInput,
} from "#execution/tools/workflow/types.js";
import { getHookByToken } from "#hosts/workflow/runtime/runtime.js";
import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";

export interface StartWorkflowToolRunOptions {
  readonly retention?: AgentWorkflowRetentionDefinition;
}

async function findExistingRun(hookToken: string): Promise<string | undefined> {
  try {
    return (await getHookByToken(hookToken)).runId;
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    throw error;
  }
}

export async function startWorkflowToolRun(
  input: Omit<WorkflowToolRunInput, "hookToken"> & { readonly hookToken?: string },
  options?: StartWorkflowToolRunOptions,
): Promise<WorkflowToolRunAddress> {
  const hookToken = input.hookToken ?? workflowToolRunHookToken(input);
  const existingRunId = await findExistingRun(hookToken);
  if (existingRunId !== undefined) return { hookToken, runId: existingRunId };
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
