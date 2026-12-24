import type { ContextReader } from "#context/key.js";
import { ParentSessionKey } from "#context/keys.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import type { RuntimeSubagentRegistry } from "#subagents/registry.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export function compiledDelegates(
  source: {
    readonly description?: string;
    readonly nodeId?: string;
    readonly subagentRegistry: RuntimeSubagentRegistry;
  },
  ctx: ContextReader,
): Readonly<Record<string, WorkflowAgentMetadata>> {
  const agents = new Map<string, WorkflowAgentMetadata>();

  if (source.nodeId === undefined && ctx.get(ParentSessionKey) === undefined) {
    agents.set(AGENT_TOOL_NAME, {
      description: source.description ?? "",
    });
  }

  for (const [name, registered] of source.subagentRegistry.subagentsByName ?? []) {
    const description = registered.definition.description;
    if (description !== undefined) agents.set(name, { description });
  }

  for (const selection of Object.values(readDynamicSubagentSelections(ctx))) {
    agents.set(selection.prepared.name, {
      description:
        selection.kind === "subagent"
          ? selection.agentConfig.description
          : selection.remoteAgent.description,
    });
  }

  return Object.fromEntries(agents);
}
