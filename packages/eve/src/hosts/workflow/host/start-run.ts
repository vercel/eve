import { HookNotFoundError } from "@workflow/errors";
import {
  workflowToolRunHookToken,
  type StartWorkflowToolRun,
} from "#execution/tools/workflow/start.js";
import { getHookByToken } from "#hosts/workflow/runtime/runtime.js";
import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";

async function findExistingRun(hookToken: string): Promise<string | undefined> {
  try {
    return (await getHookByToken(hookToken)).runId;
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    throw error;
  }
}

export const startWorkflowToolRun: StartWorkflowToolRun = async (input) => {
  const hookToken = input.hookToken ?? workflowToolRunHookToken(input);
  const existingRunId = await findExistingRun(hookToken);
  if (existingRunId !== undefined) return { hookToken, runId: existingRunId };
  const run = await startWorkflowOnCurrentDeployment(workflowToolRunWorkflowReference, [
    { ...input, hookToken },
  ]);
  return { hookToken, runId: run.runId };
};
