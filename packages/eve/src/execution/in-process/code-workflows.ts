export type CodeWorkflowFunction = (...args: readonly unknown[]) => Promise<unknown>;

const CODE_WORKFLOWS_KEY = Symbol.for("eve.in-process.code-workflows");

function codeWorkflows(): Map<string, CodeWorkflowFunction> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[CODE_WORKFLOWS_KEY] as Map<string, CodeWorkflowFunction> | undefined;
  if (map === undefined) {
    map = new Map();
    host[CODE_WORKFLOWS_KEY] = map;
  }
  return map;
}

export function registerCodeWorkflow(workflowId: string, body: CodeWorkflowFunction): void {
  codeWorkflows().set(workflowId, body);
}

export function lookupCodeWorkflow(workflowId: string): CodeWorkflowFunction | undefined {
  return codeWorkflows().get(workflowId);
}
