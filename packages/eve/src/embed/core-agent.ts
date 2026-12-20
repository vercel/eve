import { coreToolDefinition } from "#definitions/harness/context.js";
import type { CoreAgent, CoreAgentInput } from "#embed/bare-core-agent.js";
import { assembleApprovalCoreAgent } from "#embed/core-approval.js";
import { defaultToolsExcluding } from "#embed/default-tools.js";
import { assertNoSubagentToolCollision } from "#embed/subagents-harness.js";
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
export { approvalsLayer } from "#embed/core-approval.js";

export function createCoreAgent(input: CoreAgentInput): CoreAgent {
  return assembleApprovalCoreAgent(input, {
    applyDefaults({ harnessProvidedToolNames, id, toolMap }) {
      assertNoSubagentToolCollision(id, input.subagents, new Set(toolMap.keys()));
      if (input.defaultTools !== false) {
        const excluded = new Set([...toolMap.keys(), ...harnessProvidedToolNames]);
        for (const [name, def] of defaultToolsExcluding(excluded)) {
          toolMap.set(name, coreToolDefinition(name, def));
        }
      }
    },
    implicitHarness: defaultEveHarness,
  });
}
