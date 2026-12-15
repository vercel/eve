import { assembleCoreAgent, type CoreAgent, type CoreAgentInput } from "#embed/bare-core-agent.js";
import { defaultToolsExcluding, resolveSubagentTools } from "#embed/default-tools.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";

export {
  approvalsLayer,
  bindCoreAgentStepLifecycle,
  composeModelResolver,
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  coreAgentStepLifecycleOf,
  createBareCoreAgent,
  defineTool,
  type BareCoreAgentInput,
  type CoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";

export function createCoreAgent(input: CoreAgentInput): CoreAgent {
  return assembleCoreAgent(input, {
    extraTools: ({ harnessProvidedToolNames, id, toolMap }) => [
      ...(input.defaultTools === false
        ? []
        : defaultToolsExcluding(new Set([...toolMap.keys(), ...harnessProvidedToolNames]))),
      ...resolveSubagentTools(id, input.subagents, toolMap),
    ],
    implicitHarness: defaultEveHarness,
  });
}
