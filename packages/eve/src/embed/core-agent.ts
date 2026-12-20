import { stackOf } from "#definitions/harness/stack.js";
import type { CoreAgent, CoreAgentInput } from "#embed/bare-core-agent.js";
import { assembleApprovalCoreAgent } from "#embed/core-approval.js";
import { defaultToolsHarnessExcluding } from "#embed/default-tools.js";
import { assertNoSubagentToolCollision } from "#embed/subagents-harness.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { visitHarnessLayers } from "#shared/harness-definition.js";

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
  const excluded = new Set<string>(Object.keys(input.tools ?? {}));
  assertNoSubagentToolCollision(id, input.subagents, excluded);
  if (input.harness !== undefined) {
    visitHarnessLayers(input.harness.layers, id, (def) => {
      for (const name of Object.keys(def.provideTools ?? {})) excluded.add(name);
    });
  }
  for (const layer of [...(input.preLayers ?? []), ...(input.postLayers ?? [])]) {
    for (const name of layer.staticTools?.keys() ?? []) excluded.add(name);
  }
  const defaultTools =
    input.defaultTools === false ? undefined : defaultToolsHarnessExcluding(excluded);
  return assembleApprovalCoreAgent(input, {
    ...(defaultTools !== undefined && {
      extraBaseLayers: stackOf([{ harness: defaultTools, label: "eve.default-tools" }]).layers,
    }),
    implicitHarness: defaultCoreHarness,
  });
}
