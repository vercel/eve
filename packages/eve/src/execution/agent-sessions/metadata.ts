import { ParentSessionKey, type DurableDynamicSubagentSelection } from "#context/keys.js";
import { readDefinitionsState } from "#definitions/definitions-state.js";
import type { ContextReader } from "#context/key.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export function compiledDelegates(
  bundle: CompiledBundle,
  ctx: ContextReader,
): Readonly<Record<string, WorkflowAgentMetadata>> {
  const agents = new Map<string, WorkflowAgentMetadata>();

  if (bundle.nodeId === undefined && ctx.get(ParentSessionKey) === undefined) {
    agents.set(AGENT_TOOL_NAME, {
      description: bundle.resolvedAgent.config?.description ?? "",
    });
  }

  for (const [name, registered] of bundle.subagentRegistry.subagentsByName ?? []) {
    const description = registered.definition.description;
    if (description !== undefined) agents.set(name, { description });
  }

  for (const [id, slot] of Object.entries(readDefinitionsState(ctx).slots)) {
    if (!id.startsWith("subagent:")) continue;
    const selection = slot.value as DurableDynamicSubagentSelection;
    if (selection === null || selection === undefined) continue;
    agents.set(selection.prepared.name, {
      description:
        selection.kind === "subagent"
          ? selection.agentConfig.description
          : selection.remoteAgent.description,
    });
  }

  return Object.fromEntries(agents);
}
