import { connectionToolName } from "#shared/connection-ownership.js";
import type { AlsContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { OfferedCatalogTools } from "#context/keys.js";
import type { ToolEntry } from "#definitions/harness/stack.js";
import type { Route, RouteMiss } from "./step-catalog.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  CALL_TOOL_NAME,
  SEARCH_TOOL_NAME,
  SKILL_ENTRY_NAME,
  SKILL_TOOL_NAME,
} from "#protocol/catalog-tools.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import {
  CATALOG_BOUND_TOOL,
  stepCatalogOfDirectory,
  type Callable as CoreCallable,
} from "#shared/step-catalog.js";
import { defineRouteTool } from "./route-tool.js";
import type { DynamicToolEntry, ToolContext } from "#tools/definition.js";
import { defineJsonSchema, toInputSchema, type ToolSchemaSource } from "#tools/schema.js";

import {
  searchCatalog,
  searchDescription,
  SEARCH_INPUT_SCHEMA,
  SEARCH_LABEL,
  type SearchOutput,
  type SearchReach,
} from "./search.js";
import { subscriptionSources, subscriptionTools } from "./subscription-tools.js";
import { entrySignature } from "./signatures.js";
import { unknownSkillMessage } from "./skills.js";
import type { Callable } from "./step-catalog.js";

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

export function catalogReach(callable: Callable): OfferedCatalogTools {
  const skills = [...callable.skills.values()];
  const connections = callable.connections.length > 0;
  const sources = subscriptionSources(callable);
  return {
    connections,
    searchableSkills: skills.some((skill) => skill.deferred),
    skills: skills.length > 0,
    subscriptions: sources.channels.length > 0 || sources.connections.length > 0,
    tools: connections || callable.deferred.size > 0,
  };
}

export async function searchWithActiveCatalog(
  rawInput: unknown,
  reach: SearchReach,
  directory: ToolDirectory | undefined,
  ctx?: AlsContext,
  fallback?: Callable,
): Promise<SearchOutput> {
  const active = stepCatalogOfDirectory(directory)?.callable ?? fallback;
  if (active === undefined) {
    throw new Error(`${SEARCH_TOOL_NAME} ran without an active step catalog.`);
  }
  const channels = (active as Partial<Callable>).channels ?? [];
  const subs = subscriptionSources({
    channels,
    connections: active.connections,
    subagent: active.subagent,
  });
  const deferred: HarnessToolDefinition[] = [...active.deferred.values()];
  if (active.registry === undefined && directory !== undefined && directory.namespaces.length > 0) {
    const known = new Set(deferred.map((entry) => entry.name));
    const lazyEntries = await directory.list({ visibility: "hidden" });
    for (const entry of lazyEntries) {
      if (known.has(entry.name)) continue;
      known.add(entry.name);
      deferred.push({
        deferred: true,
        description: entry.description,
        inputSchema: toInputSchema((entry.inputSchema ?? { type: "object" }) as ToolSchemaSource),
        name: entry.name,
        ...(entry.outputSchema !== undefined && {
          outputSchema: toInputSchema(entry.outputSchema as ToolSchemaSource),
        }),
        ...(entry.source !== undefined && { source: entry.source }),
      } as HarnessToolDefinition);
    }
  }
  return await searchCatalog(
    {
      connections: active.connections,
      deferred,
      describe: active.describe,
      reach,
      registry: active.registry,
      skills: [...active.skills.values()].filter((skill) => skill.deferred),
      subscriptions: subs,
    },
    rawInput as { readonly limit?: number; readonly query?: string },
    ctx,
  );
}

export function dynamicCallRoute(): Route {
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
      if (eveNamespaceReservation(name) !== undefined) {
        return miss(`"${name}" is in your tool list; call it directly.`);
      }
      const entry = callable.get(name);
      if (entry === undefined) return miss(unknownEntryMessage(name, callable));
      if (!callableByName(entry)) return miss(`"${name}" is in your tool list; call it directly.`);
      return { at: "input", input: (input as { readonly input?: unknown }).input ?? {}, name };
    },
  };
}

export function dynamicSkillRoute(searchable: boolean): Route {
  return {
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: searchable
            ? `The skill's name, from your listed skills or ${SEARCH_TOOL_NAME}.`
            : "The skill's name, from your listed skills.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    target: (input, { advertisedNames, callable }) => {
      const name = targetName(input);
      if (name === undefined) return miss(`Name the skill to load.`);
      if (callable.skills.has(name)) return { input: { name }, name: SKILL_ENTRY_NAME };
      const connections = callable.connections.map((connection) => connection.connectionName);
      if (advertisedNames.has(name)) {
        return miss(`"${name}" is a tool in your tool list, not a skill; call it directly.`);
      }
      const tool = connections.includes(name) ? undefined : callable.get(name);
      if (tool !== undefined) {
        return miss(
          tool.deferred === true
            ? `"${name}" is a tool, not a skill; call it with ${CALL_TOOL_NAME}({ name: "${name}" }).`
            : `"${name}" is a tool in your tool list, not a skill; call it directly.`,
        );
      }
      return miss(unknownSkillMessage(name, callable.skills, connections, searchable));
    },
  };
}

export function defineCatalogSearchTool(reach: SearchReach): DynamicToolEntry {
  const entry: DynamicToolEntry = {
    description: searchDescription(reach),
    inputSchema: SEARCH_INPUT_SCHEMA,
  };
  return Object.assign(entry, {
    execute: (rawInput: unknown, toolCtx: ToolContext) =>
      searchWithActiveCatalog(rawInput, reach, toolCtx.toolDirectory),
    label: SEARCH_LABEL,
    [CATALOG_BOUND_TOOL]: true,
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

export function defineCatalogCallTool(connections = false): DynamicToolEntry {
  const route = dynamicCallRoute();
  return defineRouteTool({
    description: connections
      ? `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`
      : CALL_TOOL_DESCRIPTION,
    frameworkTool: true,
    inputSchema: route.inputSchema,
    route,
  });
}

export function defineCatalogSkillTool(searchable = false): DynamicToolEntry {
  const route = dynamicSkillRoute(searchable);
  return defineRouteTool({
    description: searchable ? SEARCHABLE_SKILL_DESCRIPTION : LISTED_SKILL_DESCRIPTION,
    frameworkTool: true,
    inputSchema: route.inputSchema,
    route,
  });
}

export function catalogTools(
  callable: Callable,
  offered: OfferedCatalogTools,
  announcements: {
    readonly catalog: Readonly<Record<string, Announcement>>;
    readonly skills: Readonly<Record<string, Announcement>>;
  },
): ReadonlyMap<string, ToolEntry> {
  const search = offered.tools || offered.searchableSkills || offered.subscriptions;
  const subscription = subscriptionTools(callable);
  const tools = new Map<string, ToolEntry>();
  if (search) {
    const reach: SearchReach = {
      connections: offered.connections,
      skills: offered.searchableSkills,
      subscriptions: offered.subscriptions,
      tools: offered.tools,
    };
    const definition: HarnessToolDefinition & { readonly [CATALOG_BOUND_TOOL]?: true } = {
      description: searchDescription(reach),
      execute: (rawInput: unknown, options) =>
        searchWithActiveCatalog(rawInput, reach, options?.toolDirectory, options?.ctx, callable),
      frameworkTool: true,
      inputSchema: SEARCH_INPUT_SCHEMA,
      label: SEARCH_LABEL,
      name: SEARCH_TOOL_NAME,
      [CATALOG_BOUND_TOOL]: true,
    };
    tools.set(SEARCH_TOOL_NAME, {
      announcements: announcements.catalog,
      definition,
    });
  }
  if (offered.tools) {
    const route = dynamicCallRoute();
    const description = offered.connections
      ? `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`
      : CALL_TOOL_DESCRIPTION;
    tools.set(CALL_TOOL_NAME, routeEntry(CALL_TOOL_NAME, description, route));
  }
  for (const [name, entry] of subscription) tools.set(name, entry);
  if (offered.skills) {
    const searchable = offered.searchableSkills;
    const route = dynamicSkillRoute(searchable);
    const description = searchable ? SEARCHABLE_SKILL_DESCRIPTION : LISTED_SKILL_DESCRIPTION;
    tools.set(SKILL_TOOL_NAME, {
      ...routeEntry(SKILL_TOOL_NAME, description, route),
      announcements: announcements.skills,
    });
  }
  return tools;
}

function routeEntry(name: string, description: string, route: Route): ToolEntry {
  return {
    definition: {
      description,
      frameworkTool: true,
      inputSchema: defineJsonSchema(route.inputSchema),
      name,
    },
    route,
  };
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
