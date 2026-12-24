import { isDynamicSentinel } from "#dynamic/definition.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { CONNECTION_SLUG_PATTERN, TOOL_SLUG_PATTERN } from "#shared/grammar.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { isScheduleCollectionDefinition } from "#shared/schedule-collection-definition.js";
import {
  isScheduleCollectionTool,
  scheduleCollectionToolPrefix,
} from "#shared/schedule-collection-tools.js";
import type { ToolStub } from "#tool-stubs/types.js";
import { isDisabledToolSentinel } from "#tools/definition.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import { isWebSearchToolDefinition } from "#tools/provided/web-search.js";

export class InvalidToolStubTargetError extends Error {}

const DEFAULT_ROOT_ONLY_TOOLS = new Set([AGENT_TOOL_NAME]);
const DEFAULT_TOOL_NAMES = new Set<string>([
  "bash",
  "read_file",
  "write_file",
  "edit_file",
  "web_fetch",
  "web_search",
]);

function extensionNamespaceOf(key: string): string | undefined {
  const index = key.lastIndexOf("__");
  return index > 0 ? key.slice(0, index) : undefined;
}

function unqualifiedName(name: string, namespace: string | undefined): string {
  if (namespace === undefined) return name;
  const prefix = `${namespace}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : "";
}

export function validateToolStubTargets(
  rules: readonly ToolStub[],
  config: RuntimeAgentDefinition,
): void {
  for (const rule of rules) {
    const target = stubTargetKind(config, rule.tool.split("/"));
    if (target === undefined) {
      throw new InvalidToolStubTargetError(
        `Tool stub "${rule.id}" names an unknown or unsupported tool path "${rule.tool}".`,
      );
    }
    if (target === "provider-tool" && Object.keys(rule.match ?? {}).length > 0) {
      throw new InvalidToolStubTargetError(
        `Tool stub "${rule.id}" must be unconditional: the model provider runs "${rule.tool}", so this stub must answer every call. Remove match or set it to {}.`,
      );
    }
  }
}

type StubTargetKind = "tool" | "provider-tool";

function stubTargetKind(
  root: RuntimeAgentDefinition,
  path: readonly string[],
): StubTargetKind | undefined {
  if (path.some((part) => part.length === 0)) return undefined;
  let node = flattenAgentConfigExtensions(root);
  for (const [index, name] of path.entries()) {
    if (index === path.length - 1) return stubTargetKindOf(node, name, index > 0);
    if (index === 0 && name === AGENT_TOOL_NAME) {
      continue;
    }
    const sub = node.subagents?.[name];
    if (sub === undefined || isRemoteAgentDefinition(sub)) return undefined;
    node = flattenAgentConfigExtensions(sub as RuntimeAgentDefinition);
  }
  return undefined;
}

function stubTargetKindOf(
  node: RuntimeAgentDefinition,
  name: string,
  inSubagent: boolean,
): StubTargetKind | undefined {
  const staticTool = node.tools?.[name];
  if (staticTool !== undefined) {
    if (isDisabledToolSentinel(staticTool)) return undefined;
    if (inSubagent && DEFAULT_ROOT_ONLY_TOOLS.has(name)) return undefined;
    return isWebSearchToolDefinition(staticTool) ? "provider-tool" : "tool";
  }
  if (node.defaultTools !== false && DEFAULT_TOOL_NAMES.has(name)) {
    return name === "web_search" ? "provider-tool" : "tool";
  }
  const sub = node.subagents?.[name];
  if (sub !== undefined) {
    const toolFlag =
      typeof sub === "object" && sub !== null ? (Reflect.get(sub, "tool") as unknown) : undefined;
    if (toolFlag === false) {
      return undefined;
    }
    return "tool";
  }
  if (!inSubagent && name === AGENT_TOOL_NAME && node.tool !== false) return "tool";
  if (eveNamespaceReservation(name) !== undefined) return undefined;
  for (const [connName, connEntry] of Object.entries(node.connections ?? {})) {
    if (!isDynamicSentinel(connEntry)) {
      const prefix = connectionToolName(connName, "");
      if (name.startsWith(prefix)) return name.length > prefix.length ? "tool" : undefined;
    }
  }
  for (const [connName, connEntry] of Object.entries(node.connections ?? {})) {
    if (!isDynamicSentinel(connEntry)) continue;
    const prefix = connectionToolName(connName, "");
    if (name.startsWith(prefix) && name.length > prefix.length) return "tool";
    const local = unqualifiedName(name, extensionNamespaceOf(connName));
    const separator = local.indexOf("__");
    if (
      separator > 0 &&
      separator + 2 < local.length &&
      CONNECTION_SLUG_PATTERN.test(local.slice(0, separator))
    ) {
      return "tool";
    }
  }
  if (!TOOL_SLUG_PATTERN.test(name)) return undefined;
  for (const [toolKey, toolEntry] of Object.entries(node.tools ?? {})) {
    if (!isDynamicSentinel(toolEntry)) continue;
    if (
      toolKey === name ||
      TOOL_SLUG_PATTERN.test(unqualifiedName(name, extensionNamespaceOf(toolKey)))
    ) {
      return "tool";
    }
  }
  for (const [slot] of Object.entries((node.memory as Record<string, unknown> | undefined) ?? {})) {
    if (name.startsWith(`${slot}__`)) return "tool";
  }
  for (const [slug, sched] of Object.entries(node.schedules ?? {})) {
    if (
      isScheduleCollectionDefinition(sched) &&
      (sched as { readonly tool?: unknown }).tool !== false &&
      isScheduleCollectionTool(scheduleCollectionToolPrefix(slug), name)
    ) {
      return "tool";
    }
  }
  return undefined;
}
