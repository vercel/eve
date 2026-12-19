import {
  AGENT_WORKFLOW_VM_VALUES,
  type AgentWorkflowVmDefinition,
} from "#shared/agent-definition.js";

export function parseWorkflowVmEnv(): AgentWorkflowVmDefinition | undefined {
  const raw = process.env.WORKFLOW_VM;
  if (raw === undefined || raw === "") return undefined;
  if ((AGENT_WORKFLOW_VM_VALUES as readonly string[]).includes(raw)) {
    return raw as AgentWorkflowVmDefinition;
  }
  throw new Error(
    `Invalid WORKFLOW_VM value: ${JSON.stringify(raw)}. Expected one of: ${AGENT_WORKFLOW_VM_VALUES.join(", ")}.`,
  );
}

export function resolveEffectiveWorkflowVm(
  configuredVm: AgentWorkflowVmDefinition | undefined,
): AgentWorkflowVmDefinition {
  return parseWorkflowVmEnv() ?? configuredVm ?? "node";
}
