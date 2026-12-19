import { resetAuthoredDefinitionSources } from "#internal/authored-definition/source-identity.js";

const REALM_KEYS = [Symbol.for("eve.hosts"), Symbol.for("eve.instrumentation-runtime")] as const;
const WORKFLOW_VM_KEY = Symbol.for("eve.workflow-vm");

export function resetTestRealm(): void {
  for (const key of REALM_KEYS) {
    delete (globalThis as Record<symbol, unknown>)[key];
  }
  const workflowVm = (globalThis as Record<symbol, unknown>)[WORKFLOW_VM_KEY];
  if (typeof workflowVm === "object" && workflowVm !== null && "vm" in workflowVm) {
    (workflowVm as { vm: unknown }).vm = undefined;
  }
  resetAuthoredDefinitionSources();
}

resetTestRealm();
