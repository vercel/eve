import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import { resolveApprovalPolicy, type Approval, type ApprovalPolicy } from "#approval/definition.js";
import { withAgentApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import { normalizeApprovalStatus } from "#approval/status.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { dynamicConnectionVersions } from "#definitions/cached-slot.js";
import {
  buildCoreStepCatalog,
  matchesDirectoryFilter,
  type LazyToolSource,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { buildRouteTool } from "./route-tool.js";

import type { ContextReader } from "#context/key.js";
import { ConnectionRegistryKey, ToolStubsKey } from "#context/keys.js";
import { isProgramTool } from "#harness/execute-tool.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { Callable as CoreCallable, StepCatalog } from "#shared/step-catalog.js";
import type { HarnessSession } from "#harness/types.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { localSkillInput } from "./skills.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ToolDirectoryEntry } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#compiler/types.js";
import { withToolStub } from "#tool-stubs/execute.js";
import { toInputSchema, type ToolSchemaSource } from "#tools/schema.js";
import { guardSchema } from "#tools/schema-combinators.js";

import { listToolMetadata } from "./connection-auth.js";
import { programEntry } from "./program-entry.js";
import { connectionEntry, connectionSignInEntry } from "./connection-entry.js";
import { programOutputNote } from "./signatures.js";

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
  agentApproval?: Approval,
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
    visibility: "deferred",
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

export function buildStepCatalog(input: CatalogInput): StepCatalog {
  const { agentApproval, connections } = input.table;
  const registry = input.ctx.get(ConnectionRegistryKey);
  const versions = dynamicConnectionVersions(input.ctx);
  const wrapIfStubbed = (definition: HarnessToolDefinition): HarnessToolDefinition =>
    withToolStub(definition, input.ctx.get(ToolStubsKey));
  const denyOnly = agentApproval === undefined ? undefined : denyOnlyApproval(agentApproval);
  const entries = new Map(
    (() => {
      const nonRoute = new Map(
        [...input.table.entries].flatMap(([name, entry]) =>
          entry.route === undefined ? [[name, wrapIfStubbed(entry.definition)] as const] : [],
        ),
      );
      const approved = withAgentApprovalOnEntries(nonRoute, agentApproval);
      return [...input.table.entries].map(([name, entry]): [string, ToolEntry] => {
        if (entry.route !== undefined) {
          return [
            name,
            entry.route.build === undefined
              ? { ...entry, route: { ...entry.route, build: buildRouteTool } }
              : entry,
          ];
        }
        const raw = nonRoute.get(name)!;
        const definition =
          agentApproval !== undefined && isProgramTool(raw)
            ? { ...raw, approval: withAgentApproval(denyOnly, raw.approval) }
            : (approved.get(name) ?? raw);
        if (
          name === SKILL_TOOL_NAME &&
          definition.skillLoad &&
          !connections.some((c) => c.skills)
        ) {
          return [name, { ...entry, definition: { ...definition, inputSchema: localSkillInput } }];
        }
        return [name, { ...entry, definition }];
      });
    })(),
  );
  const applyLazyApproval = (
    name: string,
    found: HarnessToolDefinition,
    activeConnections: readonly ResolvedConnectionDefinition[],
  ): HarnessToolDefinition => {
    if (agentApproval === undefined) return found;
    if (registry !== undefined) {
      const connDef = connectionEntryNamed(
        name,
        registry,
        activeConnections,
        versions,
        agentApproval,
      );
      if (connDef !== undefined) {
        return {
          ...found,
          approval: connDef.approval,
          execute: connDef.execute,
          ...(connDef.version !== undefined && { version: connDef.version }),
        };
      }
    }
    return withAgentApprovalOnEntries(new Map([[name, found]]), agentApproval).get(name) ?? found;
  };
  const wrapLazy = (
    source: LazyToolSource,
    activeConnections: readonly ResolvedConnectionDefinition[],
    activeExcluded?: ReadonlySet<string>,
  ): LazyToolSource => {
    const hasExcluded = activeExcluded !== undefined && activeExcluded.size > 0;
    const baseGet =
      source.get ??
      (registry === undefined
        ? undefined
        : (name: string) =>
            connectionEntryNamed(name, registry, activeConnections, versions, agentApproval));
    return {
      ...source,
      ...(hasExcluded && {
        describe: async (name) =>
          activeExcluded.has(name) ? undefined : await source.describe(name),
        list: async (filter) =>
          (await source.list(filter)).filter((entry) => !activeExcluded.has(entry.name)),
      }),
      ...(baseGet !== undefined && {
        get: (name) => {
          if (activeExcluded?.has(name)) return undefined;
          const found = baseGet(name);
          return found === undefined
            ? undefined
            : wrapIfStubbed(applyLazyApproval(name, found, activeConnections));
        },
      }),
      ...(source.narrow !== undefined && {
        narrow: (excluded) =>
          wrapLazy(
            source.narrow!(excluded),
            activeConnections.filter((c) => !excluded.has(c.connectionName)),
            activeExcluded ? new Set([...activeExcluded, ...excluded]) : excluded,
          ),
      }),
      resolve: async (name) => {
        if (activeExcluded?.has(name)) return undefined;
        const resolved = await source.resolve(name);
        if (resolved === undefined) return undefined;
        return {
          ...resolved,
          definition: wrapIfStubbed(
            applyLazyApproval(name, resolved.definition, activeConnections),
          ),
        };
      },
    };
  };
  const rawLazy =
    input.table.lazySource ??
    (connections.length > 0
      ? createConnectionLazySource(
          connections,
          registry,
          input.ctx,
          agentApproval,
          input.table.excludedTools,
        )
      : undefined);
  const lazySource =
    rawLazy === undefined ? undefined : wrapLazy(rawLazy, connections, input.table.excludedTools);
  return buildCoreStepCatalog(
    {
      ...input.table,
      channels: input.table.channels ?? [],
      entries,
      ...(lazySource && { lazySource }),
    },
    input.session.rootSessionId !== undefined,
    undefined,
    {
      ctx: input.ctx,
      ...(input.defer !== undefined && { defer: input.defer }),
      describe: (definition, callable) => {
        const hasProgramTool = [...callable.entries.values()].some(
          (d) => isProgramTool(d) && !d.workflowProgram?.exclude?.includes(definition.name),
        );
        return describeEntry(definition, input.endsTurn, hasProgramTool ? callable : undefined);
      },
      extraNarrow: (_catalog, advertised, excluded) => {
        const skillEntry = advertised.get(SKILL_TOOL_NAME);
        if (
          skillEntry?.skillLoad &&
          !connections.some((c) => c.skills && !excluded.has(c.connectionName))
        ) {
          advertised.set(SKILL_TOOL_NAME, { ...skillEntry, inputSchema: localSkillInput });
        }
        const callEntry = advertised.get(CALL_TOOL_NAME);
        if (callEntry === undefined) return;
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
      },
      ...(registry !== undefined && { registry }),
      wrapDefinition: wrapIfStubbed,
    },
  );
}

function describeEntry(
  definition: HarnessToolDefinition,
  endsTurn: boolean,
  programs: CoreCallable | undefined,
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

function connectionEntryNamed(
  name: string,
  registry: ConnectionRegistry,
  connections: readonly ResolvedConnectionDefinition[],
  versions: ReadonlyMap<string, string>,
  agentApproval: Approval | undefined,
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
        connectionEntry(registry, connection, name.slice(prefix.length), agentApproval),
      );
    }
  }
  return undefined;
}

function denyOnlyApproval(policy: Approval): ApprovalPolicy {
  return async (ctx) => {
    const status = normalizeApprovalStatus(await resolveApprovalPolicy(policy)(ctx));
    const type = typeof status === "object" ? status.type : status;
    return type === "denied" ? status : "approved";
  };
}

function failure(path: readonly string[], message: string): StandardSchemaV1.FailureResult {
  return { issues: [{ message, path: [...path] }] };
}
