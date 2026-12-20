import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { activeAlsContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { Route, RouteMiss } from "./step-catalog.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { EMPTY_TOOL_DIRECTORY } from "#shared/harness-definition.js";
import { isObject } from "#shared/guards.js";
import { CATALOG_BOUND_TOOL, type Callable as CoreCallable } from "#shared/step-catalog.js";
import { defineRouteTool } from "./route-tool.js";
import type { DynamicToolEntry, ToolContext } from "#tools/definition.js";

import {
  searchCatalog,
  searchDescription,
  searchDirectoryCatalog,
  SEARCH_INPUT_SCHEMA,
  SEARCH_LABEL,
  type SearchOutput,
  type SearchReach,
} from "./search.js";
import { entrySignature } from "./signatures.js";

const FRAMEWORK_TOOL = Symbol.for("eve.framework-tool");

export const CALL_TOOL_DESCRIPTION = `Call a tool that isn't in your tool list by its exact name from ${SEARCH_TOOL_NAME}, with \`input\` matching its signature.`;
export const CONNECTIONS_CLAUSE =
  "Prefer connected services over web search or general knowledge when a request relates to them.";
export const LISTED_SKILL_DESCRIPTION =
  "Load a skill's instructions when the request clearly matches one of your listed skills or the user asks for it, then follow them.";
export const SEARCHABLE_SKILL_DESCRIPTION = `Load a skill's instructions when the request clearly matches a listed skill or one ${SEARCH_TOOL_NAME} found, or the user asks for it, then follow them.`;

import { callableByName, programEntry, unknownEntryMessage } from "./program-entry.js";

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

export async function programSearch(
  callable: CoreCallable,
  input: unknown,
  ctx?: ContextReader,
  excludedTools?: readonly string[],
): Promise<SearchOutput> {
  const skills = [...callable.skills.values()].filter((skill) => skill.deferred);
  return await searchCatalog(
    {
      connections: callable.connections,
      deferred: [...callable.deferred.values()],
      describe: callable.describe,
      reach: {
        connections: callable.connections.length > 0,
        skills: skills.length > 0,
        subscriptions: false,
        tools: callable.connections.length > 0 || callable.deferred.size > 0,
      },
      registry: callable.registry,
      skills,
      subscriptions: { channels: [], connections: [] },
    },
    (input ?? {}) as { readonly limit?: number; readonly query?: string },
    ctx,
    excludedTools,
  );
}

export function dynamicCallRoute(callToolName: string = CALL_TOOL_NAME): Route {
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
          description: `The tool's exact name, as ${SEARCH_TOOL_NAME} returns it.`,
        },
        input: {
          type: "object",
          description: "Arguments matching the tool's signature. Defaults to {}.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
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

export function defineCatalogSearchTool(reach: SearchReach): DynamicToolEntry {
  const entry: DynamicToolEntry = {
    description: searchDescription(reach),
    inputSchema: SEARCH_INPUT_SCHEMA,
  };
  return Object.assign(entry, {
    execute: (rawInput: unknown, toolCtx: ToolContext) => {
      const ctx = activeAlsContext();
      return searchDirectoryCatalog({
        ...(ctx !== undefined && { ctx }),
        directory: toolCtx.toolDirectory ?? EMPTY_TOOL_DIRECTORY,
        input: rawInput as { readonly limit?: number; readonly query?: string },
      });
    },
    label: SEARCH_LABEL,
    [CATALOG_BOUND_TOOL]: true,
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

export function defineCatalogCallTool(
  connections = false,
  callToolName: string = CALL_TOOL_NAME,
): DynamicToolEntry {
  const route = dynamicCallRoute(callToolName);
  return defineRouteTool({
    description: connections
      ? `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`
      : CALL_TOOL_DESCRIPTION,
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
