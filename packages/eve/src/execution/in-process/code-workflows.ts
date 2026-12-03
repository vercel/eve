import { eveGlobal } from "#shared/eve-global.js";

export type CodeWorkflowFunction = (...args: readonly unknown[]) => Promise<unknown>;

const codeWorkflows = eveGlobal(
  "eve.in-process.code-workflows",
  () => new Map<string, CodeWorkflowFunction>(),
);

export function registerCodeWorkflow(workflowId: string, body: CodeWorkflowFunction): void {
  codeWorkflows.set(workflowId, body);
}

export function lookupCodeWorkflow(workflowId: string): CodeWorkflowFunction | undefined {
  return codeWorkflows.get(workflowId);
}
