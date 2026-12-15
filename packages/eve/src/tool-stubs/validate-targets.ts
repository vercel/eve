import { isRootOnlyTool } from "#harness/execute-tool.js";
import type { ResolvedAgentGraphBundle, ResolvedRuntimeAgentNode } from "#runtime/graph.js";
import type { PreparedRuntimeTool } from "#runtime/sessions/turn.js";
import { findRegisteredRuntimeTool } from "#runtime/tools/registry.js";
import { declared } from "#runtime/types.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import type { ToolStub } from "#tool-stubs/types.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";

export class InvalidToolStubTargetError extends Error {}

export function validateToolStubTargets(
  rules: readonly ToolStub[],
  graph: ResolvedAgentGraphBundle,
): void {
  for (const rule of rules) {
    if (!hasToolPath(graph, rule.tool.split("/"))) {
      throw new InvalidToolStubTargetError(
        `Tool stub "${rule.id}" names an unknown or unsupported tool path "${rule.tool}".`,
      );
    }
  }
}

function hasToolPath(graph: ResolvedAgentGraphBundle, path: readonly string[]): boolean {
  if (path.some((part) => part.length === 0)) return false;
  let node = graph.root;
  for (const [index, name] of path.entries()) {
    const tool = node.turnAgent.tools.find((tool) => tool.name === name);
    if (index > 0 && tool !== undefined && isRootOnlyTool(tool)) return false;
    if (index === path.length - 1) {
      if (tool !== undefined) return tool.behavior?.handling?.kind !== "provider-tool";
      return (
        declared(node.agent, "tool").some(
          (resolver) =>
            resolver.slug === name ||
            resolver.extensionNamespace === undefined ||
            name.startsWith(`${resolver.extensionNamespace}__`),
        ) ||
        node.subagentRegistry.dynamicResolvers.some(
          (resolver) => resolver.name === name && resolver.tool !== false,
        ) ||
        declared(node.agent, "memory").some(
          (memory) => memory.offersTools === true && name.startsWith(`${memory.slot}__`),
        ) ||
        declared(node.agent, "schedules").some(
          (collection) =>
            collection.offersTools === true &&
            name.startsWith(`${scheduleCollectionToolSlot(collection)}__`),
        ) ||
        (name.includes("__") &&
          (declared(node.agent, "connection").length > 0 ||
            node.agent.connections.some((connection) =>
              name.startsWith(`${connection.connectionName}__`),
            )))
      );
    }
    const nextNodeId = nextStubNodeId(node, name, tool);
    if (nextNodeId === undefined) return false;
    const nextNode = graph.nodesByNodeId.get(nextNodeId);
    if (nextNode === undefined) return false;
    node = nextNode;
  }
  return false;
}

function nextStubNodeId(
  node: ResolvedRuntimeAgentNode,
  name: string,
  tool: PreparedRuntimeTool | undefined,
): string | undefined {
  if (tool === undefined) {
    return node.subagentRegistry.dynamicResolvers.find((entry) => entry.name === name)?.nodeId;
  }
  const handling = tool.behavior?.handling;
  if (handling?.kind !== "dispatch") return undefined;
  const { target } = handling;
  if (target.kind === "subagent-call" || target.kind === "self-agent-call") return target.nodeId;
  if (
    target.kind === "workflow-tool-call" &&
    name === AGENT_TOOL_NAME &&
    findRegisteredRuntimeTool(node.toolRegistry, name)?.definition.agentToolModels !== undefined
  ) {
    return node.nodeId;
  }
  return undefined;
}
