import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";
import { parseWorkflowVmEnv } from "#shared/workflow-vm.js";

interface WorkflowVmState {
  vm: AgentWorkflowVmDefinition | undefined;
}

function workflowVmState(): WorkflowVmState {
  return eveGlobal("eve.workflow-vm", () => ({ vm: undefined }));
}

export function installWorkflowVm(vm: AgentWorkflowVmDefinition | undefined): void {
  workflowVmState().vm = vm;
}

export function configuredWorkflowVm(): AgentWorkflowVmDefinition | undefined {
  return workflowVmState().vm;
}

export function resolveWorkflowVmForStart(
  explicitRuntime: unknown,
  fallbackVm?: AgentWorkflowVmDefinition,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentWorkflowVmDefinition | undefined {
  if (explicitRuntime !== undefined) return undefined;
  if (parseWorkflowVmEnv(env) !== undefined) return undefined;
  return configuredWorkflowVm() ?? fallbackVm;
}
