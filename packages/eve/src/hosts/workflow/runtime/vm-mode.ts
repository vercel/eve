import {
  AGENT_WORKFLOW_VM_VALUES,
  type AgentWorkflowVmDefinition,
} from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";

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

export function hasWorkflowVmEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WORKFLOW_VM !== undefined && env.WORKFLOW_VM !== "";
}

export function resolveWorkflowVmFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AgentWorkflowVmDefinition | undefined {
  const raw = env.WORKFLOW_VM;
  if (raw === undefined || raw === "") return undefined;
  if ((AGENT_WORKFLOW_VM_VALUES as readonly string[]).includes(raw)) {
    return raw as AgentWorkflowVmDefinition;
  }
  throw new Error(
    `Invalid WORKFLOW_VM value: ${JSON.stringify(raw)}. Expected one of: ${AGENT_WORKFLOW_VM_VALUES.join(", ")}.`,
  );
}

export function resolveWorkflowVmForStart(
  explicitRuntime: unknown,
  fallbackVm?: AgentWorkflowVmDefinition,
  env: NodeJS.ProcessEnv = process.env,
): AgentWorkflowVmDefinition | undefined {
  if (explicitRuntime !== undefined || hasWorkflowVmEnv(env)) return undefined;
  return fallbackVm ?? configuredWorkflowVm();
}
