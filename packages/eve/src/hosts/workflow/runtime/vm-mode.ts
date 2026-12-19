import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";
import { parseWorkflowVmEnv } from "#shared/workflow-vm.js";

const workflowVmState = eveGlobal<{ vm: AgentWorkflowVmDefinition | undefined }>(
  "eve.workflow-vm",
  () => ({ vm: undefined }),
);

export function installWorkflowVm(vm: AgentWorkflowVmDefinition | undefined): void {
  workflowVmState.vm = vm;
}

export function configuredWorkflowVm(): AgentWorkflowVmDefinition | undefined {
  return workflowVmState.vm;
}

export function resolveWorkflowVmForStart(
  fallbackVm?: AgentWorkflowVmDefinition,
): AgentWorkflowVmDefinition | undefined {
  return parseWorkflowVmEnv() === undefined ? (workflowVmState.vm ?? fallbackVm) : undefined;
}
