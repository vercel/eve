import { isRootOnlyTool } from "#harness/execute-tool.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import type { ResolvedAgentGraphBundle, ResolvedRuntimeAgentNode } from "#runtime/graph.js";
import { findStaticAgentTarget } from "#runtime/subagents/registry.js";
import { declared } from "#runtime/types.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { CONNECTION_SLUG_PATTERN, TOOL_SLUG_PATTERN } from "#shared/grammar.js";
import {
  isScheduleCollectionTool,
  scheduleCollectionToolSlot,
} from "#shared/schedule-collection-tools.js";
import type { ToolStub } from "#tool-stubs/types.js";

export class InvalidToolStubTargetError extends Error {}

export function validateToolStubTargets(
  rules: readonly ToolStub[],
  graph: ResolvedAgentGraphBundle,
): void {
  for (const rule of rules) {
    const target = stubTargetKind(graph, rule.tool.split("/"));
    if (target === undefined) {
      throw new InvalidToolStubTargetError(
        `Tool stub "${rule.id}" names an unknown or unsupported tool path "${rule.tool}".`,
      );
    }
    if (target === "provider-tool" && Object.keys(rule.match ?? {}).length > 0) {
      throw new InvalidToolStubTargetError(
        `Tool stub "${rule.id}" must be unconditional: the model provider runs "${rule.tool}", so eve can't run it for calls no rule matches. Remove match or set it to {}.`,
      );
    }
  }
}

type StubTargetKind = "tool" | "provider-tool";

function stubTargetKind(
  graph: ResolvedAgentGraphBundle,
  path: readonly string[],
): StubTargetKind | undefined {
  if (path.some((part) => part.length === 0)) return undefined;
  let node = graph.root;
  for (const [index, name] of path.entries()) {
    if (index === path.length - 1) return stubTargetKindOf(node, name, index > 0);
    const registry = node.subagentRegistry;
    const target =
      findStaticAgentTarget(registry, name, index === 0) ??
      registry.dynamicResolvers.find((resolver) => resolver.name === name);
    if (target?.kind !== "subagent") return undefined;
    const nextNode = graph.nodesByNodeId.get(target.nodeId);
    if (nextNode === undefined) return undefined;
    node = nextNode;
  }
  return undefined;
}

function stubTargetKindOf(
  node: ResolvedRuntimeAgentNode,
  name: string,
  inSubagent: boolean,
): StubTargetKind | undefined {
  const tool = node.turnAgent.tools.find((tool) => tool.name === name);
  if (tool !== undefined) {
    if (inSubagent && isRootOnlyTool(tool)) return undefined;
    return tool.behavior?.handling?.kind === "provider-tool" ? "provider-tool" : "tool";
  }
  return hasStubTool(node, name) ? "tool" : undefined;
}

function hasStubTool(node: ResolvedRuntimeAgentNode, name: string): boolean {
  const subagent = node.subagentRegistry.dynamicResolvers.find(
    (resolver) => resolver.name === name,
  );
  if (subagent !== undefined) return subagent.tool !== false;
  if (eveNamespaceReservation(name) !== undefined) return false;
  for (const connection of node.agent.connections) {
    const prefix = connectionToolName(connection.connectionName, "");
    if (name.startsWith(prefix)) return name.length > prefix.length;
  }
  for (const resolver of declared(node.agent, "connection")) {
    const prefix = connectionToolName(resolver.slug, "");
    if (name.startsWith(prefix) && name.length > prefix.length) return true;
    const local = unqualifiedName(name, resolver.extensionNamespace);
    const separator = local.indexOf("__");
    if (
      separator > 0 &&
      separator + 2 < local.length &&
      CONNECTION_SLUG_PATTERN.test(local.slice(0, separator))
    )
      return true;
  }
  if (!TOOL_SLUG_PATTERN.test(name)) return false;
  return (
    declared(node.agent, "tool").some(
      (resolver) =>
        resolver.slug === name ||
        TOOL_SLUG_PATTERN.test(unqualifiedName(name, resolver.extensionNamespace)),
    ) ||
    declared(node.agent, "memory").some(
      (memory) => memory.offersTools === true && name.startsWith(`${memory.slot}__`),
    ) ||
    declared(node.agent, "schedules").some(
      (collection) =>
        collection.offersTools === true &&
        isScheduleCollectionTool(scheduleCollectionToolSlot(collection), name),
    )
  );
}

function unqualifiedName(name: string, namespace: string | undefined): string {
  if (namespace === undefined) return name;
  const prefix = `${namespace}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : "";
}
