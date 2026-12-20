import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import { resolveApprovalPolicy, type ApprovalPolicy } from "#approval/definition.js";
import { withAgentApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import { normalizeApprovalStatus } from "#approval/status.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { dynamicConnectionVersions } from "#definitions/cached-slot.js";
import {
  bindCatalogTool,
  buildToolDirectory,
  matchesDirectoryFilter,
  type LazyToolSource,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { buildRouteTool } from "./route-tool.js";

import type { ContextReader } from "#context/key.js";
import { ToolStubsKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { isProgramTool, startsTasks } from "#execution/tasks/tool-entry-point.js";
import { isRootOnlyTool, type HarnessToolDefinition } from "#harness/execute-tool.js";
import type { Callable as CoreCallable, RouteContext, StepCatalog } from "#shared/step-catalog.js";
import type { CallResolver, HarnessSession, HarnessToolMap } from "#harness/types.js";
import { CALL_TOOL_NAME, SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ToolDirectory, ToolDirectoryEntry } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#runtime/types.js";
import { withToolStub } from "#tool-stubs/execute.js";
import { toInputSchema, type ToolSchemaSource } from "#tools/schema.js";
import { guardSchema } from "#tools/schema-combinators.js";

import { listToolMetadata } from "./connection-auth.js";
import { programEntry } from "./program-entry.js";
import { connectionEntry, connectionSignInEntry } from "./connection-entry.js";
import { programOutputNote } from "./signatures.js";
import { createSkillLoader } from "./skills.js";

export interface Callable extends CoreCallable {
  readonly channels: readonly ResolvedChannelDefinition[];
}

export type {
  Route,
  RouteContext,
  RouteIssue,
  RouteMiss,
  RouteTarget,
  StepCatalog,
} from "#shared/step-catalog.js";

const ENDS_TURN_TOOL_NOTE =
  "Calling this tool ends your turn once it succeeds, after any other tool calls in the same step finish: do not write a reply, and you will not see those calls' results. If it fails, you will see the error and can continue.";

export interface CatalogInput {
  readonly table: ToolTable;
  readonly ctx: ContextReader;
  readonly defer?: boolean;
  readonly endsTurn: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId">;
}

export function createConnectionLazySource(
  connections: readonly ResolvedConnectionDefinition[],
  registry: ConnectionRegistry | undefined,
  ctx: ContextReader,
  agentApproval?: ApprovalPolicy,
  excludedTools?: ReadonlySet<string>,
): LazyToolSource {
  const namespaces = Object.freeze(
    connections.map((c) => ({
      description: c.description ?? "",
      kind: "connection",
      name: c.connectionName,
    })),
  );
  const versions = dynamicConnectionVersions(ctx);
  const findConn = (name: string) => {
    for (const c of connections) {
      const prefix = connectionToolName(c.connectionName, "");
      if (name.length > prefix.length && name.startsWith(prefix)) {
        return [c, name.slice(prefix.length)] as const;
      }
    }
    return undefined;
  };
  const toDirEntry = (
    connName: string,
    meta: {
      readonly description?: string;
      readonly inputSchema?: unknown;
      readonly name: string;
      readonly outputSchema?: unknown;
    },
    fullName = connectionToolName(connName, meta.name),
  ): ToolDirectoryEntry => ({
    description: meta.description ?? "",
    ...(meta.inputSchema !== undefined && { inputSchema: meta.inputSchema as JsonObject }),
    name: fullName,
    ...(meta.outputSchema !== undefined && { outputSchema: meta.outputSchema as JsonObject }),
    source: `connection:${connName}`,
    visibility: "hidden",
  });
  return {
    describe: async (name) => {
      if (registry === undefined || excludedTools?.has(name)) return undefined;
      const match = findConn(name);
      if (match === undefined) return undefined;
      const [conn, bare] = match;
      try {
        const meta = (await listToolMetadata(conn, registry.getClient(conn.connectionName))).find(
          (t) => t.name === bare,
        );
        return meta === undefined ? undefined : toDirEntry(conn.connectionName, meta, name);
      } catch {
        return undefined;
      }
    },
    get: (name) =>
      registry === undefined || excludedTools?.has(name)
        ? undefined
        : connectionEntryNamed(name, registry, connections, versions, agentApproval),
    list: async (filter) => {
      if (registry === undefined || connections.length === 0) return [];
      const ns = filter?.namespace;
      const matching =
        ns === undefined
          ? connections
          : connections.filter(
              (c) => c.connectionName === ns || ns.startsWith(`${c.connectionName}__`),
            );
      const out: ToolDirectoryEntry[] = [];
      const batches = await Promise.all(
        matching.map(async (conn) => {
          try {
            const tools = await listToolMetadata(conn, registry.getClient(conn.connectionName));
            return tools
              .map((t) => toDirEntry(conn.connectionName, t))
              .filter((e) => !excludedTools?.has(e.name) && matchesDirectoryFilter(e, filter));
          } catch {
            return [];
          }
        }),
      );
      for (const batch of batches) out.push(...batch);
      return out;
    },
    namespaces,
    narrow: (excluded) =>
      createConnectionLazySource(
        connections.filter((c) => !excluded.has(c.connectionName)),
        registry,
        ctx,
        agentApproval,
        excludedTools ? new Set([...excludedTools, ...excluded]) : excluded,
      ),
    resolve: async (name): Promise<ToolEntry | undefined> => {
      if (registry === undefined || excludedTools?.has(name)) return undefined;
      const match = findConn(name);
      if (match === undefined) return undefined;
      const [conn, bare] = match;
      try {
        const client = registry.getClient(conn.connectionName);
        const meta = (await listToolMetadata(conn, client)).find((t) => t.name === bare);
        if (meta === undefined) return undefined;
        const version = versions.get(conn.connectionName);
        const entry = connectionEntry(registry, conn, bare, agentApproval);
        const source = `connection:${conn.connectionName}`;
        return {
          definition: {
            ...entry,
            description: meta.description ?? "",
            ...(meta.inputSchema !== undefined && {
              inputSchema: toInputSchema(meta.inputSchema as ToolSchemaSource),
            }),
            source,
            ...(version !== undefined && { version }),
          },
          source,
        };
      } catch {
        return undefined;
      }
    },
  };
}

export function callableOf(input: CatalogInput): Callable {
  const { agentApproval, connections, skills } = input.table;
  const wrapIfStubbed = (definition: HarnessToolDefinition): HarnessToolDefinition =>
    withToolStub(definition, input.ctx.get(ToolStubsKey));
  const rawEntries = new Map(
    [...input.table.entries]
      .filter(
        ([, entry]) => entry.route === undefined && isVisible(entry.definition, input.session),
      )
      .map(([name, entry]): [string, HarnessToolDefinition] => [
        name,
        wrapIfStubbed(entry.definition),
      ]),
  );
  const entries = withAgentApprovalOnEntries(rawEntries, agentApproval);
  if (agentApproval !== undefined) {
    const denyOnly = denyOnlyApproval(agentApproval);
    for (const [name, definition] of rawEntries) {
      if (isProgramTool(definition) && entries.has(name)) {
        entries.set(name, {
          ...definition,
          approval: withAgentApproval(denyOnly, definition.approval),
        });
      }
    }
  }
  const registry = input.ctx.get(ConnectionRegistryKey);
  const versions = dynamicConnectionVersions(input.ctx);
  const programs = [...entries.values()].filter(isProgramTool);
  const callable: Callable = {
    agentApproval,
    channels: (input.table.channels as readonly ResolvedChannelDefinition[] | undefined) ?? [],
    connections,
    deferred:
      input.defer === false
        ? new Map()
        : new Map([...entries].filter(([, definition]) => definition.deferred === true)),
    describe: (definition) =>
      describeEntry(
        definition,
        input.endsTurn,
        programs.some((program) => !program.workflowProgram?.exclude?.includes(definition.name))
          ? callable
          : undefined,
      ),
    entries,
    get: (name, excluded) => {
      let entry = entries.get(name);
      if (entry === undefined) {
        if (input.table.lazySource?.get !== undefined) {
          const lazy = input.table.lazySource.get(name);
          entry =
            lazy === undefined
              ? undefined
              : agentApproval !== undefined && registry !== undefined
                ? (connectionEntryNamed(
                    name,
                    registry,
                    connections,
                    versions,
                    agentApproval,
                    excluded,
                  ) ?? lazy)
                : lazy;
        } else if (registry !== undefined) {
          entry = connectionEntryNamed(name, registry, connections, versions, agentApproval, excluded);
        }
      }
      return entry === undefined ? undefined : wrapIfStubbed(entry);
    },
    registry,
    skills,
    subagent: input.session.rootSessionId !== undefined,
  };
  return callable;
}

export function buildStepCatalog(input: CatalogInput, existing?: Callable): StepCatalog {
  const callable = existing ?? callableOf(input);
  const skillLoader = createSkillLoader(callable.skills);
  const get = (name: string) => (name === SKILL_ENTRY_NAME ? skillLoader : callable.get(name));
  const routes = new Map(
    [...input.table.entries].flatMap(([name, { route }]) =>
      route === undefined ? [] : [[name, route] as const],
    ),
  );
  const sources = new Map(
    [...input.table.entries].flatMap(([name, { source }]) =>
      source === undefined ? [] : [[name, source] as const],
    ),
  );
  const advertised: Map<string, HarnessToolDefinition> = new Map();
  const advertisedNames = new Set<string>();
  let directory: ToolDirectory | undefined;
  let routeCtx!: RouteContext;
  const lazySource =
    input.table.lazySource ??
    (callable.connections.length > 0
      ? createConnectionLazySource(
          callable.connections,
          callable.registry,
          input.ctx,
          callable.agentApproval,
        )
      : undefined);
  const catalog: StepCatalog = {
    advertised,
    callable,
    connections: callable.connections,
    ctx: input.ctx,
    deferred: callable.deferred,
    describe: callable.describe,
    get directory() {
      return (directory ??= buildToolDirectory(catalog, sources, lazySource));
    },
    entries: callable.entries,
    get,
    narrow: (excluded) => narrowStepCatalog(catalog, excluded),
    resolve: (toolCall) => {
      const route = routes.get(toolCall.toolName);
      if (route === undefined) {
        const definition = advertised.get(toolCall.toolName);
        if (definition === undefined) return undefined;
        return {
          call: toolCall,
          definition: withToolStub(definition, input.ctx.get(ToolStubsKey)),
        };
      }
      const target = route.target(toolCall.input, routeCtx);
      if ("issue" in target) return undefined;
      const definition = get(target.name);
      return definition === undefined
        ? undefined
        : { call: { ...toolCall, input: target.input, toolName: target.name }, definition };
    },
    routes,
    skills: callable.skills,
    sources,
    subagent: callable.subagent,
  };
  routeCtx = { advertisedNames, callable, catalog };
  for (const [name, entry] of input.table.entries) {
    if (entry.route !== undefined) {
      if (isVisible(entry.definition, input.session) && entry.definition.deferred !== true) {
        advertisedNames.add(name);
        advertised.set(name, buildRouteTool(entry.definition, entry.route, catalog, routeCtx));
      }
    } else {
      const definition = callable.entries.get(name);
      if (definition !== undefined && !callable.deferred.has(name)) {
        advertisedNames.add(name);
        advertised.set(name, bindCatalogTool(definition, catalog));
      }
    }
  }
  return catalog;
}

export function narrowStepCatalog(
  catalog: StepCatalog,
  excluded: ReadonlySet<string>,
): StepCatalog {
  if (excluded.size === 0) return catalog;
  const withoutExcluded = (map: HarnessToolMap): HarnessToolMap =>
    new Map([...map].filter(([name]) => !excluded.has(name)));
  const entries = withoutExcluded(catalog.entries);
  const deferred = withoutExcluded(catalog.deferred);
  const advertised = new Map(withoutExcluded(catalog.advertised));
  const connections = catalog.connections.filter((c) => !excluded.has(c.connectionName));
  const callEntry = advertised.get(CALL_TOOL_NAME);
  if (callEntry !== undefined) {
    advertised.set(CALL_TOOL_NAME, {
      ...callEntry,
      inputSchema: guardSchema(callEntry.inputSchema, (value) => {
        if (
          typeof value === "object" &&
          value !== null &&
          typeof (value as { readonly name?: unknown }).name === "string" &&
          excluded.has((value as { readonly name: string }).name)
        ) {
          return failure(
            [],
            `${CALL_TOOL_NAME} reaches no entry named "${(value as { readonly name: string }).name}".`,
          );
        }
        return undefined;
      }),
    });
  }
  const callable: CoreCallable = {
    ...catalog.callable,
    connections,
    deferred,
    entries,
    get: (name) => (excluded.has(name) ? undefined : catalog.callable.get(name, excluded)),
  };
  const get = (name: string) => (excluded.has(name) ? undefined : catalog.get(name));
  const resolve: CallResolver = (toolCall) => {
    if (excluded.has(toolCall.toolName)) return undefined;
    const resolved = catalog.resolve(toolCall);
    if (resolved === undefined || excluded.has(resolved.call.toolName)) return undefined;
    return resolved;
  };
  const narrowedLazy =
    connections.length > 0
      ? createConnectionLazySource(
          connections,
          catalog.callable.registry,
          {
            get: () => undefined,
            has: () => false,
            require: () => {
              throw new Error("No context.");
            },
          },
          catalog.callable.agentApproval,
          excluded,
        )
      : undefined;
  const routes =
    catalog.routes === undefined
      ? undefined
      : new Map([...catalog.routes].filter(([name]) => !excluded.has(name)));
  const combinedExcluded = new Set([...(catalog.excluded ?? []), ...excluded]);
  let directory: ToolDirectory | undefined;
  const narrowed: StepCatalog = {
    ...catalog,
    advertised,
    callable,
    connections,
    deferred,
    get directory() {
      return (directory ??= buildToolDirectory(narrowed, catalog.sources, narrowedLazy));
    },
    entries,
    excluded: combinedExcluded,
    get,
    narrow: (more) => narrowStepCatalog(catalog, new Set([...excluded, ...more])),
    resolve,
    ...(routes !== undefined && { routes }),
  };
  return narrowed;
}

export function sessionOffersTasks(input: {
  readonly hasDynamicSubagents?: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId">;
  readonly tools: readonly HarnessToolDefinition[];
}): boolean {
  return (
    input.hasDynamicSubagents === true ||
    input.tools.some(
      (definition) =>
        isVisible(definition, input.session) &&
        (startsTasks(definition) || definition.promotesToTask === true),
    )
  );
}

function describeEntry(
  definition: HarnessToolDefinition,
  endsTurn: boolean,
  programs: Callable | undefined,
): string {
  const note =
    endsTurn && definition.endsTurn === true
      ? ENDS_TURN_TOOL_NOTE
      : programs !== undefined &&
          definition.deferred !== true &&
          "entry" in programEntry(programs, definition.name)
        ? programOutputNote(definition)
        : undefined;
  return note === undefined
    ? definition.description
    : `${definition.description}\n\n${note}`.trimStart();
}

function isVisible(
  definition: HarnessToolDefinition,
  session: Pick<HarnessSession, "rootSessionId">,
): boolean {
  return session.rootSessionId === undefined || !isRootOnlyTool(definition);
}

function connectionEntryNamed(
  name: string,
  registry: ConnectionRegistry,
  connections: readonly ResolvedConnectionDefinition[],
  versions: ReadonlyMap<string, string>,
  agentApproval: ApprovalPolicy | undefined,
  excluded?: ReadonlySet<string>,
): HarnessToolDefinition | undefined {
  for (const connection of connections) {
    const version = versions.get(connection.connectionName);
    const versioned = (entry: HarnessToolDefinition) =>
      version === undefined ? entry : { ...entry, version };
    if (name === connection.connectionName) {
      return versioned(connectionSignInEntry(registry, connection));
    }
    const prefix = connectionToolName(connection.connectionName, "");
    if (name.length > prefix.length && name.startsWith(prefix)) {
      return versioned(
        connectionEntry(registry, connection, name.slice(prefix.length), agentApproval, excluded),
      );
    }
  }
  return undefined;
}

function denyOnlyApproval(policy: ApprovalPolicy): ApprovalPolicy {
  return async (ctx) => {
    const status = normalizeApprovalStatus(await resolveApprovalPolicy(policy)(ctx));
    const type = typeof status === "object" ? status.type : status;
    return type === "denied" ? status : "approved";
  };
}

function failure(path: readonly string[], message: string): StandardSchemaV1.FailureResult {
  return { issues: [{ message, path: [...path] }] };
}
