import { isRootOnlyTool } from "#harness/execute-tool.js";
import type { ResolvedAgentGraphBundle, ResolvedRuntimeAgentNode } from "#runtime/graph.js";
import { findStaticAgentTarget } from "#runtime/subagents/registry.js";
import { declared } from "#runtime/types.js";
import { TOOL_SLUG_PATTERN } from "#shared/grammar.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import type { ToolStub } from "#tool-stubs/types.js";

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
    if (index === path.length - 1) return hasStubTool(node, name, index > 0);
    const registry = node.subagentRegistry;
    const target =
      findStaticAgentTarget(registry, name, index === 0) ??
      registry.dynamicResolvers.find((resolver) => resolver.name === name);
    if (target?.kind !== "subagent") return false;
    const nextNode = graph.nodesByNodeId.get(target.nodeId);
    if (nextNode === undefined) return false;
    node = nextNode;
  }
  return false;
}

function hasStubTool(node: ResolvedRuntimeAgentNode, name: string, inSubagent: boolean): boolean {
  const tool = node.turnAgent.tools.find((tool) => tool.name === name);
  if (tool !== undefined) {
    if (inSubagent && isRootOnlyTool(tool)) return false;
    return tool.behavior?.handling?.kind !== "provider-tool";
  }
  const subagent = node.subagentRegistry.dynamicResolvers.find(
    (resolver) => resolver.name === name,
  );
  if (subagent !== undefined) return subagent.tool !== false;
  return (
    (TOOL_SLUG_PATTERN.test(name) &&
      declared(node.agent, "tool").some(
        (resolver) =>
          resolver.slug === name ||
          resolver.extensionNamespace === undefined ||
          name.startsWith(`${resolver.extensionNamespace}__`),
      )) ||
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
