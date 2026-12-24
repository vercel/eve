import { withAgentApproval } from "#approval/agent.js";
import type { ContextReader } from "#context/key.js";
import type { LazyToolSource, ToolEntry, ToolTable } from "#definitions/harness/stack-model.js";
import { isRootOnlyTool, type HarnessToolDefinition } from "#harness/execute-tool.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type {
  ToolDirectory,
  ToolDirectoryEntry,
  ToolDirectoryFilter,
} from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import type {
  Callable as CoreCallable,
  CatalogChannel,
  Route,
  RouteContext,
  StepCatalog,
} from "#shared/step-catalog.js";
import { serializeInputSchema, type ToolSchemaSource } from "#tools/schema.js";

export function matchesDirectoryFilter(e: ToolDirectoryEntry, f?: ToolDirectoryFilter): boolean {
  if (!f) return true;
  if (f.visibility && e.visibility !== f.visibility) return false;
  if (f.namespace && e.name !== f.namespace && !e.name.startsWith(`${f.namespace}__`)) return false;
  const q = f.query?.trim().toLowerCase();
  if (!q) return true;
  const hay = `${e.name} ${e.description}`.toLowerCase();
  return q.split(/\s+/u).every((tok) => hay.includes(tok));
}

export function buildToolDirectory(
  catalog: StepCatalog,
  sources?: ReadonlyMap<string, string>,
  lazySource?: LazyToolSource,
  routeDefs?: ReadonlyMap<string, HarnessToolDefinition>,
): ToolDirectory {
  const all = new Map<string, HarnessToolDefinition>(catalog.entries);
  for (const [n, d] of catalog.advertised) if (!all.has(n)) all.set(n, d);
  for (const [n, d] of routeDefs ?? []) if (!all.has(n) && d.deferred !== true) all.set(n, d);
  const toEntry = (
    name: string,
    d: HarnessToolDefinition,
    schemas: boolean,
  ): ToolDirectoryEntry => {
    const ser = (s: unknown) =>
      schemas && s ? (serializeInputSchema(s as ToolSchemaSource) ?? undefined) : undefined;
    const raw = sources?.get(name) ?? d.source;
    const isAgent =
      d.behavior?.handling?.kind === "dispatch" &&
      d.behavior.handling.target.kind !== "workflow-tool-call";
    return definedFields<ToolDirectoryEntry>({
      description: catalog.describe(d),
      inputSchema: ser(d.inputSchema),
      name,
      outputSchema: ser(d.outputSchema),
      source: isAgent && !raw?.startsWith("subagent:") ? `agent:${name}` : raw,
      visibility:
        catalog.deferred.has(name) || (!catalog.advertised.has(name) && d.deferred === true)
          ? "deferred"
          : "direct",
    });
  };
  const entries = Object.freeze([...all].map(([n, d]) => toEntry(n, d, false)));
  return Object.freeze<ToolDirectory>({
    describe: async (n) =>
      all.has(n) ? toEntry(n, all.get(n)!, true) : await lazySource?.describe(n),
    entries,
    has: (n) => all.has(n) || lazySource?.get?.(n) !== undefined,
    list: async (f) => {
      const out = entries.filter((e) => matchesDirectoryFilter(e, f));
      if (f?.visibility === "direct" || !lazySource) return out;
      const extra = await lazySource.list(f);
      return extra.length ? [...out, ...extra.filter((e) => !all.has(e.name))] : out;
    },
    namespaces: Object.freeze(lazySource?.namespaces ?? []),
  });
}

export interface CoreStepCatalogHooks {
  readonly ctx?: ContextReader;
  readonly defer?: boolean;
  readonly describe?: (definition: HarnessToolDefinition, callable: CoreCallable) => string;
  readonly extraNarrow?: (
    catalog: StepCatalog,
    advertised: Map<string, HarnessToolDefinition>,
    excluded: ReadonlySet<string>,
  ) => void;
  readonly registry?: ConnectionRegistry;
  readonly wrapDefinition?: (definition: HarnessToolDefinition) => HarnessToolDefinition;
}

export function buildCoreStepCatalog(
  table: ToolTable,
  subagent: boolean,
  narrowedExcluded?: ReadonlySet<string>,
  hooks?: CoreStepCatalogHooks,
): StepCatalog {
  const { connections, lazySource } = table;
  const excluded =
    table.excludedTools && narrowedExcluded
      ? new Set([...table.excludedTools, ...narrowedExcluded])
      : (table.excludedTools ?? narrowedExcluded);
  const entries = new Map<string, HarnessToolDefinition>();
  const deferred = new Map<string, HarnessToolDefinition>();
  const routes = new Map<string, Route>();
  const routeDefs = new Map<string, HarnessToolDefinition>();
  const sources = new Map<string, string>();
  const visible: [string, ToolEntry][] = [];
  for (const pair of table.entries) {
    const [name, e] = pair;
    if ((subagent && isRootOnlyTool(e.definition)) || excluded?.has(name)) continue;
    visible.push(pair);
    if (e.source !== undefined) sources.set(name, e.source);
    if (e.route) {
      routes.set(name, e.route);
      routeDefs.set(name, e.definition);
    } else {
      entries.set(name, e.definition);
      if (hooks?.defer !== false && e.definition.deferred) deferred.set(name, e.definition);
    }
  }
  const advertised = new Map<string, HarnessToolDefinition>();
  const wrapIf = (d?: HarnessToolDefinition) =>
    d && hooks?.wrapDefinition ? hooks.wrapDefinition(d) : d;
  const callableGet = (name: string) => {
    const direct = entries.get(name);
    if (direct) return wrapIf(direct);
    if (excluded?.has(name)) return undefined;
    const d = lazySource?.get?.(name);
    return wrapIf(
      !d ||
        hooks ||
        !table.agentApproval ||
        d.agentApprovalIncluded ||
        d.behavior?.handling?.kind === "provider-tool" ||
        d.frameworkAction !== undefined ||
        d.interactionOnly
        ? d
        : { ...d, approval: withAgentApproval(table.agentApproval, d.approval) },
    );
  };
  const get = (name: string) => wrapIf(advertised.get(name)) ?? callableGet(name);
  const base: CoreCallable & { readonly channels?: readonly CatalogChannel[] } = {
    agentApproval: table.agentApproval,
    ...(table.channels && { channels: table.channels }),
    connections,
    deferred,
    describe: (d) => (hooks?.describe ? hooks.describe(d, base) : d.description),
    entries,
    get: callableGet,
    registry: hooks?.registry,
    skills: table.skills,
    subagent,
  };
  const advertisedNames = new Set<string>();
  let directory: ToolDirectory | undefined;
  let routeCtx!: RouteContext;
  const catalog: StepCatalog = {
    ...base,
    advertised,
    callable: base,
    ...(hooks?.ctx && { ctx: hooks.ctx }),
    get directory() {
      return (directory ??= buildToolDirectory(catalog, sources, lazySource, routeDefs));
    },
    ...(excluded && { excluded }),
    get,
    narrow: (ex) => {
      if (!ex.size) return catalog;
      const { catalog: _c, ...rest } = table;
      return buildCoreStepCatalog(
        {
          ...rest,
          connections: connections.filter((c) => !ex.has(c.connectionName)),
          entries: new Map([...table.entries].filter(([n]) => !ex.has(n))),
          ...(lazySource && { lazySource: lazySource.narrow?.(ex) ?? lazySource }),
        },
        subagent,
        narrowedExcluded ? new Set([...narrowedExcluded, ...ex]) : ex,
        hooks,
      );
    },
    resolve: (call) => {
      const route = advertised.has(call.toolName) ? routes.get(call.toolName) : undefined;
      if (!route) {
        const d = wrapIf(advertised.get(call.toolName));
        return d && { call, definition: d };
      }
      const t = route.target(call.input, routeCtx);
      if ("issue" in t || routes.has(t.name)) return undefined;
      const d = get(t.name);
      return d && { call: { ...call, input: t.input, toolName: t.name }, definition: d };
    },
    routes,
    sources,
  };
  routeCtx = { advertisedNames, callable: base, catalog };
  for (const [name, e] of visible) {
    if (e.route ? !e.definition.deferred : !deferred.has(name)) {
      advertisedNames.add(name);
      advertised.set(
        name,
        e.route
          ? (e.route.build?.(e.definition, e.route, catalog, routeCtx) ?? e.definition)
          : e.definition,
      );
    }
  }
  if (narrowedExcluded?.size) hooks?.extraNarrow?.(catalog, advertised, narrowedExcluded);
  return catalog;
}

export const finalizeToolTable = (table: ToolTable, subagent = false): ToolTable => {
  if (table.catalog !== undefined) return table;
  const reply = table.entries.get(REPLY_TOOL_NAME);
  let active = table;
  if (reply) {
    const entries = new Map(table.entries);
    entries.delete(REPLY_TOOL_NAME);
    entries.set(REPLY_TOOL_NAME, reply);
    active = { ...table, entries };
  }
  return {
    ...active,
    catalog: active.buildCatalog
      ? active.buildCatalog(active)
      : buildCoreStepCatalog(active, subagent),
  };
};

export const stepCatalogFromTable = (table: ToolTable, subagent: boolean): StepCatalog =>
  finalizeToolTable(table, subagent).catalog!;
