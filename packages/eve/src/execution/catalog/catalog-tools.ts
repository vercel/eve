import { connectionToolName } from "#shared/connection-ownership.js";
import type { AlsContext } from "#context/container.js";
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
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { isObject } from "#shared/guards.js";
import { defineJsonSchema } from "#tools/schema.js";

import { createSearchTool, type SearchOutput } from "./search.js";
import { subscriptionSources, subscriptionTools } from "./subscription-tools.js";
import { entrySignature } from "./signatures.js";
import { unknownSkillMessage } from "./skills.js";
import type { Callable as CoreCallable } from "#shared/step-catalog.js";
import type { Callable } from "./step-catalog.js";

const CALL_TOOL_DESCRIPTION = `Call a tool that isn't in your tool list by its exact name from ${SEARCH_TOOL_NAME}, with \`input\` matching its signature.`;
const CONNECTIONS_CLAUSE =
  "Prefer connected services over web search or general knowledge when a request relates to them.";
const LISTED_SKILL_DESCRIPTION =
  "Load a skill's instructions when the request clearly matches one of your listed skills or the user asks for it, then follow them.";
const SEARCHABLE_SKILL_DESCRIPTION = `Load a skill's instructions when the request clearly matches a listed skill or one ${SEARCH_TOOL_NAME} found, or the user asks for it, then follow them.`;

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
  ctx?: AlsContext,
  excludedTools?: readonly string[],
): Promise<SearchOutput> {
  const skills = [...callable.skills.values()].filter((skill) => skill.deferred);
  const tool = createSearchTool({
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
  });
  return (await tool.execute!(input ?? {}, {
    ctx,
    excludedTools,
    messages: [],
    toolCallId: "",
  })) as SearchOutput;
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
  const listed = new Set([
    ...subscription.keys(),
    ...(search ? [SEARCH_TOOL_NAME] : []),
    ...(offered.tools ? [CALL_TOOL_NAME] : []),
    ...(offered.skills ? [SKILL_TOOL_NAME] : []),
  ]);
  const tools = new Map<string, ToolEntry>();
  if (search) {
    tools.set(SEARCH_TOOL_NAME, {
      announcements: announcements.catalog,
      definition: createSearchTool({
        connections: callable.connections,
        deferred: [...callable.deferred.values()],
        describe: callable.describe,
        reach: {
          connections: offered.connections,
          skills: offered.searchableSkills,
          subscriptions: offered.subscriptions,
          tools: offered.tools,
        },
        registry: callable.registry,
        skills: [...callable.skills.values()].filter((skill) => skill.deferred),
        subscriptions: subscriptionSources(callable),
      }),
    });
  }
  if (offered.tools) tools.set(CALL_TOOL_NAME, callRoute(callable, listed, offered));
  for (const [name, entry] of subscription) tools.set(name, entry);
  if (offered.skills) {
    tools.set(SKILL_TOOL_NAME, {
      ...skillRoute(callable, listed, offered),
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

function callRoute(
  callable: Callable,
  listed: ReadonlySet<string>,
  offered: OfferedCatalogTools,
): ToolEntry {
  const description = offered.connections
    ? `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`
    : CALL_TOOL_DESCRIPTION;
  return routeEntry(CALL_TOOL_NAME, description, {
    explain: (entry, issues) =>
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
    target: (input) => {
      const name = targetName(input);
      if (name === undefined) return miss(`Name the tool to call.`);
      if (listed.has(name)) return miss(`"${name}" is in your tool list; call it directly.`);
      const entry = callable.get(name);
      if (entry === undefined) return miss(unknownEntryMessage(name, callable));
      if (!callableByName(entry)) return miss(`"${name}" is in your tool list; call it directly.`);
      return { at: "input", input: (input as { readonly input?: unknown }).input ?? {}, name };
    },
  });
}

function skillRoute(
  callable: Callable,
  listed: ReadonlySet<string>,
  offered: OfferedCatalogTools,
): ToolEntry {
  const searchable = offered.searchableSkills;
  const description = searchable ? SEARCHABLE_SKILL_DESCRIPTION : LISTED_SKILL_DESCRIPTION;
  return routeEntry(SKILL_TOOL_NAME, description, {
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
    target: (input) => {
      const name = targetName(input);
      if (name === undefined) return miss(`Name the skill to load.`);
      if (callable.skills.has(name)) return { input: { name }, name: SKILL_ENTRY_NAME };
      const connections = callable.connections.map((connection) => connection.connectionName);
      if (listed.has(name)) {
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
