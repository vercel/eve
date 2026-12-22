import type { CoreAgent, CoreAgentInput } from "#embed/bare-core-agent.js";
import { assembleApprovalCoreAgent } from "#embed/core-approval.js";
import { assertNoSubagentToolCollision } from "#embed/subagents-harness.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";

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
  const id = input.id ?? input.name ?? "agent";
  const authored = new Set<string>(Object.keys(input.tools ?? {}));
  assertNoSubagentToolCollision(id, input.subagents, authored);
  return assembleApprovalCoreAgent(input, {
    implicitHarness: defaultCoreHarness,
  });
}
