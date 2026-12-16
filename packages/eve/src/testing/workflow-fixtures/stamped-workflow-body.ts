import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowBodyOf, type WorkflowBody } from "#tools/workflow-body.js";

export function ensureTestWorkflowId(workflow: (...args: never[]) => unknown): string {
  const existing = readWorkflowFunctionId(workflow);
  if (existing !== undefined) return existing;
  const workflowId = `workflow//eve-test//${workflow.name}`;
  Object.defineProperty(workflow, "workflowId", {
    configurable: true,
    value: workflowId,
    writable: true,
  });
  return workflowId;
}

export function stampedWorkflowBody<F extends (...args: never[]) => unknown>(
  workflow: F,
  body: F,
): WorkflowBody {
  const stamped = workflowBodyOf(workflow, body);
  if (stamped !== undefined) return stamped;
  return { body, workflowId: ensureTestWorkflowId(workflow) };
}
