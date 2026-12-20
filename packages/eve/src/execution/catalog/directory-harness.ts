import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import type { ToolTable } from "#definitions/harness/stack.js";
import { isRootOnlyTool } from "#harness/execute-tool.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import {
  defineHarness,
  EMPTY_TOOL_DIRECTORY,
  type Harness,
  type HarnessAnnouncementInput,
  type HarnessDefinition,
  type ToolDirectory,
} from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import {
  CATALOG_BOUND_TOOL,
  stepCatalogOfDirectory,
  TOOL_WHEN,
  type StepCatalog,
} from "#shared/step-catalog.js";
import type { DynamicToolEntry, ToolContext } from "#tools/definition.js";

import {
  CALL_TOOL_DESCRIPTION,
  CONNECTIONS_CLAUSE,
  defineCatalogCallTool,
  searchWithActiveCatalog,
} from "./catalog-tools.js";
import { dynamicToolAnnouncements } from "./dynamic-tools.js";
import { catalogAnnouncements } from "./listing.js";
import {
  SEARCH_INPUT_SCHEMA,
  SEARCH_LABEL,
  searchDescription,
  type SearchReach,
} from "./search.js";
import type { Callable } from "./step-catalog.js";

const FRAMEWORK_TOOL = Symbol.for("eve.framework-tool");
const DEFAULT_STICKY_STATE_KEY = "tool-catalog.offered";

export interface DirectorySearchResult {
  readonly name: string;
  readonly kind: string;
  readonly description: string;
  readonly details?: JsonValue;
}

export interface SearchableSource {
  readonly kind: string;
  readonly ownerTool?: string;
  search(
    query: string,
    ctx: { readonly directory: ToolDirectory; readonly limit?: number },
  ): Promise<readonly DirectorySearchResult[]> | readonly DirectorySearchResult[];
  announce?(ctx: {
    readonly directory: ToolDirectory;
  }): HarnessAnnouncementInput | readonly HarnessAnnouncementInput[] | undefined;
}

export interface DirectoryHarnessOptions {
  readonly searchToolName?: string;
  readonly callToolName?: string;
  readonly includeCallTool?: boolean;
  readonly sources?: readonly SearchableSource[];
  readonly trackDynamicTools?: boolean;
  readonly stickyStateKey?: string;
}

interface OfferedDirectoryState {
  readonly connections: boolean;
  readonly search: boolean;
  readonly tools: boolean;
}

interface CatalogAnnouncementSnapshot {
  readonly catalogEntries?: Readonly<
    Record<string, ReturnType<typeof catalogAnnouncements>[string]>
  >;
  readonly dynamicEntries?: Readonly<
    Record<string, ReturnType<typeof dynamicToolAnnouncements>[string]>
  >;
}

const offeredStates = new Map<string, StateHandle<OfferedDirectoryState>>();

function offeredStateFor(key: string): StateHandle<OfferedDirectoryState> {
  let handle = offeredStates.get(key);
  if (handle === undefined) {
    handle = defineState<OfferedDirectoryState>(key, () => ({
      connections: false,
      search: false,
      tools: false,
    }));
    offeredStates.set(key, handle);
  }
  return handle;
}

function readOfferedState(handle: StateHandle<OfferedDirectoryState>): OfferedDirectoryState {
  try {
    return handle.get();
  } catch {
    return { connections: false, search: false, tools: false };
  }
}

export function activeSourcesOf(
  sources: readonly SearchableSource[],
  directory: ToolDirectory,
): readonly SearchableSource[] {
  return sources.filter(
    (source) => source.ownerTool === undefined || directory.has(source.ownerTool),
  );
}

function toRequestAnnouncements(
  snapshot: CatalogAnnouncementSnapshot,
  searchToolName: string,
): readonly HarnessAnnouncementInput[] {
  const entries: HarnessAnnouncementInput[] = [];
  if (snapshot.catalogEntries !== undefined) {
    for (const [key, entry] of Object.entries(snapshot.catalogEntries)) {
      const { metadata, ...rest } = entry;
      entries.push((req) =>
        Object.hasOwn(req.tools, searchToolName)
          ? {
              ...rest,
              key,
              ...(metadata !== undefined && {
                metadata: metadata as Readonly<Record<string, never>>,
              }),
            }
          : undefined,
      );
    }
  }
  if (snapshot.dynamicEntries !== undefined) {
    for (const [key, entry] of Object.entries(snapshot.dynamicEntries)) {
      const { metadata, ...rest } = entry;
      entries.push({
        ...rest,
        key,
        ...(metadata !== undefined && {
          metadata: metadata as Readonly<Record<string, never>>,
        }),
      });
    }
  }
  return entries;
}

export function announcementsFromDirectory(
  directory: ToolDirectory,
  options: {
    readonly dynamicHistory?: (
      catalog: StepCatalog,
    ) => Readonly<Record<string, string>> | undefined;
    readonly searchToolName?: string;
    readonly sources?: readonly SearchableSource[];
    readonly trackDynamicTools: boolean;
  },
): readonly HarnessAnnouncementInput[] {
  const searchToolName = options.searchToolName ?? SEARCH_TOOL_NAME;
  const catalog = stepCatalogOfDirectory(directory);
  let base: readonly HarnessAnnouncementInput[];
  if (catalog !== undefined) {
    const callable = catalog.callable as Callable;
    const listed: Callable = {
      ...callable,
      channels: callable.channels ?? [],
    };
    const dynamicDeferred = [...listed.deferred.keys()].filter((name) => {
      const source = catalog.sources?.get(name) ?? listed.deferred.get(name)?.source;
      return source !== undefined && (source.startsWith("tool:") || source.startsWith("subagent:"));
    });
    base = toRequestAnnouncements(
      {
        catalogEntries: catalogAnnouncements(listed),
        ...(options.trackDynamicTools && {
          dynamicEntries: dynamicToolAnnouncements(
            dynamicDeferred,
            options.dynamicHistory?.(catalog),
          ),
        }),
      },
      searchToolName,
    );
  } else {
    const hidden = directory.entries.filter((e) => e.visibility === "hidden");
    const entries = new Map(
      directory.entries.map((e) => [
        e.name,
        { description: e.description, inputSchema: {} as never, name: e.name },
      ]),
    );
    const deferred = new Map(
      hidden.map((e) => [
        e.name,
        { deferred: true, description: e.description, inputSchema: {} as never, name: e.name },
      ]),
    );
    const connections = directory.namespaces
      .filter((n) => n.kind === "connection")
      .map((n) => ({ connectionName: n.name, description: n.description }) as never);
    base = toRequestAnnouncements(
      {
        catalogEntries: catalogAnnouncements({
          channels: [],
          connections,
          deferred,
          entries,
          skills: new Map(),
          subagent: false,
        }),
      },
      searchToolName,
    );
  }
  const extra = options.sources ?? [];
  if (extra.length === 0) return base;
  const custom: HarnessAnnouncementInput[] = [];
  for (const source of activeSourcesOf(extra, directory)) {
    const announced = source.announce?.({ directory });
    if (announced === undefined) continue;
    if (Array.isArray(announced)) custom.push(...announced);
    else custom.push(announced as HarnessAnnouncementInput);
  }
  return custom.length === 0 ? base : [...base, ...custom];
}

function createDirectorySearchTool(
  reach: SearchReach,
  sources: readonly SearchableSource[],
): DynamicToolEntry {
  const entry: DynamicToolEntry = {
    description: searchDescription(reach),
    inputSchema: SEARCH_INPUT_SCHEMA,
  };
  return Object.assign(entry, {
    execute: async (rawInput: unknown, toolCtx: ToolContext) => {
      const directory = toolCtx.toolDirectory ?? EMPTY_TOOL_DIRECTORY;
      const active = sources.length === 0 ? [] : activeSourcesOf(sources, directory);
      let base: Awaited<ReturnType<typeof searchWithActiveCatalog>> | undefined;
      let baseError: unknown;
      try {
        base = await searchWithActiveCatalog(rawInput, reach, directory);
      } catch (error) {
        if (active.length === 0) throw error;
        baseError = error;
      }
      if (active.length === 0) return base!;
      const input = rawInput as { readonly limit?: number; readonly query?: string };
      const query = input.query ?? "";
      const batches = await Promise.all(
        active.map((source) =>
          source.search(query, {
            directory,
            ...(input.limit !== undefined && { limit: input.limit }),
          }),
        ),
      );
      const extra = batches.flatMap((batch) =>
        batch.map((item) => ({
          description: item.description,
          ...(item.details !== undefined && { details: item.details }),
          kind: item.kind,
          name: item.name,
        })),
      );
      if (extra.length === 0) {
        if (baseError !== undefined) throw baseError;
        return base!;
      }
      const effectiveBase: Awaited<ReturnType<typeof searchWithActiveCatalog>> = base ?? {
        remaining: 0,
        results: [],
        searched: 0,
      };
      const merged = [...effectiveBase.results, ...extra];
      const maxResults =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(50, Math.floor(input.limit)))
          : 15;
      const results = merged.slice(0, maxResults);
      const overflow = Math.max(0, merged.length - results.length);
      const remaining = (effectiveBase.remaining ?? 0) + overflow;
      return {
        ...effectiveBase,
        ...(remaining > 0 && { remaining }),
        results,
        searched: effectiveBase.searched + extra.length,
      };
    },
    label: SEARCH_LABEL,
    [CATALOG_BOUND_TOOL]: true,
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

export function buildDirectoryHarness(options?: DirectoryHarnessOptions): Harness {
  const searchToolName = options?.searchToolName ?? SEARCH_TOOL_NAME;
  const callToolName = options?.callToolName ?? CALL_TOOL_NAME;
  const includeCallTool = options?.includeCallTool !== false;
  const sources = options?.sources ?? [];
  const trackDynamicTools = options?.trackDynamicTools !== false;
  const offeredState = offeredStateFor(options?.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY);
  const defaultReach: SearchReach = {
    connections: false,
    skills: false,
    subscriptions: false,
    tools: true,
  };

  const hasHiddenIn = (table: ToolTable, subagent: boolean): boolean => {
    for (const [name, { definition }] of table.entries) {
      if (name === searchToolName || name === callToolName) continue;
      if (subagent && isRootOnlyTool(definition)) continue;
      if (definition.deferred === true) return true;
    }
    return table.connections.length > 0;
  };
  const hasActiveSourceIn = (table: ToolTable): boolean =>
    sources.some((source) => source.ownerTool === undefined || table.entries.has(source.ownerTool));
  const offerTools = (table: ToolTable, subagent: boolean): boolean =>
    hasHiddenIn(table, subagent) || readOfferedState(offeredState).tools;
  const offerSearch = (table: ToolTable, subagent: boolean): boolean =>
    offerTools(table, subagent) ||
    hasActiveSourceIn(table) ||
    readOfferedState(offeredState).search;

  const searchEntry = Object.assign(createDirectorySearchTool(defaultReach, sources), {
    [TOOL_WHEN]: offerSearch,
  });
  const provideTools: Record<string, DynamicToolEntry> = {
    [searchToolName]: searchEntry,
    ...(includeCallTool && {
      [callToolName]: Object.assign(defineCatalogCallTool(false), { [TOOL_WHEN]: offerTools }),
    }),
  };

  const request: NonNullable<HarnessDefinition["request"]> = async (ctx, below) => {
    if (ctx.purpose === "turn") {
      const announcements = announcementsFromDirectory(ctx.toolDirectory, {
        searchToolName,
        sources,
        trackDynamicTools,
      });
      for (const entry of announcements) ctx.announce(entry);
    }
    return await below();
  };

  return defineHarness({
    async call(ctx, below) {
      let succeeded = false;
      try {
        const result = await below();
        succeeded = true;
        return result;
      } finally {
        if ((succeeded || ctx.hasEmittedOutput) && ctx.purpose === "turn") {
          const offeredSearch = Object.hasOwn(ctx.request.tools, searchToolName);
          const offeredCall = includeCallTool && Object.hasOwn(ctx.request.tools, callToolName);
          const hasConnections = Object.values(ctx.request.tools).some(
            (t) => t.source?.startsWith("connection:") === true,
          );
          if (offeredSearch) {
            try {
              const prev = offeredState.get();
              if (
                !prev.search ||
                (offeredCall && !prev.tools) ||
                (hasConnections && !prev.connections)
              ) {
                offeredState.update((cur) => ({
                  connections: cur.connections || hasConnections,
                  search: true,
                  tools: cur.tools || offeredCall,
                }));
              }
            } catch {
              void 0;
            }
          }
        }
      }
    },
    provideTools,
    request,
    async tools(ctx, below) {
      const lower = { ...(await below()) };
      const prev = readOfferedState(offeredState);
      const offerConnections = ctx.namespaces.length > 0 || prev.connections;
      if (offerConnections) {
        if (lower[searchToolName] !== undefined) {
          lower[searchToolName] = {
            ...lower[searchToolName],
            description: searchDescription({
              connections: true,
              skills: false,
              subscriptions: false,
              tools: true,
            }),
          };
        }
        if (includeCallTool && lower[callToolName] !== undefined) {
          lower[callToolName] = {
            ...lower[callToolName],
            description: `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`,
          };
        }
      }
      return lower;
    },
  });
}
