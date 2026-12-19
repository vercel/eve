import {
  AGENT_WORKFLOW_VM_VALUES,
  type AgentWorkflowVmDefinition,
} from "#shared/agent-definition.js";

export function parseWorkflowVmEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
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

export function resolveEffectiveWorkflowVm(
  configuredVm: AgentWorkflowVmDefinition | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentWorkflowVmDefinition {
  return parseWorkflowVmEnv(env) ?? configuredVm ?? "node";
}
