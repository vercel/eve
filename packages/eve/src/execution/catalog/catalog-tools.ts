import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import type { Route, RouteMiss } from "./step-catalog.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { isObject } from "#shared/guards.js";
import type { Callable as CoreCallable } from "#shared/step-catalog.js";
import type { DynamicToolEntry } from "#tools/definition.js";

import { callableByName, programEntry, unknownEntryMessage } from "./program-entry.js";
import { defineRouteTool } from "./route-tool.js";
import { entrySignature } from "./signatures.js";

export function callToolDescription(
  searchToolName = SEARCH_TOOL_NAME,
  connections = false,
): string {
  const base = `Call a tool that isn't in your tool list by its exact name from ${searchToolName}, with \`input\` matching its signature.`;
  return connections ? `${base} ${CONNECTIONS_CLAUSE}` : base;
}

export const CALL_TOOL_DESCRIPTION = /*#__PURE__*/ callToolDescription(SEARCH_TOOL_NAME, false);
export const CONNECTIONS_CLAUSE =
  "Prefer connected services over web search or general knowledge when a request relates to them.";
export const LISTED_SKILL_DESCRIPTION =
  "Load a skill's instructions when the request clearly matches one of your listed skills or the user asks for it, then follow them.";
export const SEARCHABLE_SKILL_DESCRIPTION = `Load a skill's instructions when the request clearly matches a listed skill or one ${SEARCH_TOOL_NAME} found, or the user asks for it, then follow them.`;

export { programEntry };

export function programInputIssue(
  callable: CoreCallable,
  entry: HarnessToolDefinition,
  message: string,
): string {
  return isConnectionTool(entry.name, callable.connections)
    ? message
    : `${message}\nSignature: ${entrySignature(entry)}`;
}

export function dynamicCallRoute(
  searchToolName = SEARCH_TOOL_NAME,
  callToolName = CALL_TOOL_NAME,
): Route {
  return {
    explain: (entry, issues, { callable }) =>
      isConnectionTool(entry.name, callable.connections)
        ? issues
        : [...issues, { message: `Signature: ${entrySignature(entry)}` }],
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: `The tool's exact name, as ${searchToolName} returns it.`,
        },
        input: {
          type: "object",
          description: "Arguments matching the tool's signature. Use {} when it takes none.",
        },
      },
      required: ["name", "input"],
      additionalProperties: false,
    },
    normalizeInput: (value) =>
      isObject(value) && !("input" in value) ? { ...value, input: {} } : value,
    prewarmTargetField: "name",
    target: (input, { callable }) => {
      const name = targetName(input);
      if (name === undefined) return miss(`Name the tool to call.`);
      if (name === callToolName || eveNamespaceReservation(name) !== undefined) {
        return miss(`"${name}" is in your tool list; call it directly.`);
      }
      const entry = callable.get(name);
      if (entry === undefined) return miss(unknownEntryMessage(name, callable));
      if (!callableByName(entry)) return miss(`"${name}" is in your tool list; call it directly.`);
      return { at: "input", input: (input as { readonly input?: unknown }).input ?? {}, name };
    },
  };
}

export function defineCatalogCallTool(
  connections = false,
  searchToolName = SEARCH_TOOL_NAME,
  callToolName = CALL_TOOL_NAME,
): DynamicToolEntry {
  const route = dynamicCallRoute(searchToolName, callToolName);
  return defineRouteTool({
    description: callToolDescription(searchToolName, connections),
    frameworkTool: true,
    inputSchema: route.inputSchema,
    route,
  });
}

function targetName(input: unknown): string | undefined {
  return isObject(input) && typeof input.name === "string" ? input.name : undefined;
}

function miss(issue: string): RouteMiss {
  return { issue, path: "name" };
}

function isConnectionTool(
  name: string,
  connections: readonly ResolvedConnectionDefinition[],
): boolean {
  return connections.some(({ connectionName }) =>
    name.startsWith(connectionToolName(connectionName, "")),
  );
}
