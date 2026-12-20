import { coreToolDefinition } from "#definitions/harness/context.js";
import { assembleCoreAgent, type CoreAgent, type CoreAgentInput } from "#embed/bare-core-agent.js";
import { defaultToolsExcluding, resolveSubagentTools } from "#embed/default-tools.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";

export {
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
    applyDefaults({ harnessProvidedToolNames, id, toolMap }) {
      if (input.defaultTools !== false) {
        const excluded = new Set([...toolMap.keys(), ...harnessProvidedToolNames]);
        for (const [name, def] of defaultToolsExcluding(excluded)) {
          toolMap.set(name, coreToolDefinition(name, def));
        }
      }
      for (const [name, def] of resolveSubagentTools(id, input.subagents, toolMap)) {
        toolMap.set(name, coreToolDefinition(name, def));
      }
    },
    implicitHarness: defaultEveHarness,
  });
}
