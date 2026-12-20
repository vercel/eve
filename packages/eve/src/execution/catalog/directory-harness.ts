import { activeAlsContext, readActiveContextKey } from "#context/container.js";
import { HistoryStateKey } from "#context/keys.js";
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
  type HarnessTool,
  type ToolDirectory,
} from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import { CATALOG_BOUND_TOOL, TOOL_WHEN } from "#shared/step-catalog.js";
import type { DynamicToolEntry, ToolContext } from "#tools/definition.js";

import {
  CALL_TOOL_DESCRIPTION,
  CONNECTIONS_CLAUSE,
  defineCatalogCallTool,
} from "./catalog-tools.js";
import { dynamicToolAnnouncements } from "./dynamic-tools.js";
import { catalogAnnouncements } from "./listing.js";
import {
  SEARCH_CANDIDATES,
  SEARCH_INPUT_SCHEMA,
  SEARCH_LABEL,
  searchDescription,
  searchDirectoryCatalog,
  type SearchCandidateCollector,
  type SearchReach,
} from "./search.js";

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
  hasEntries?(ctx?: { readonly directory?: ToolDirectory }): boolean;
  listedNames?(): readonly string[];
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
  readonly skills: boolean;
  readonly subscriptions: boolean;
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

const EMPTY_OFFERED_STATE: OfferedDirectoryState = {
  connections: false,
  search: false,
  skills: false,
  subscriptions: false,
  tools: false,
};

const offeredStates = new Map<string, StateHandle<OfferedDirectoryState>>();

function offeredStateFor(key: string): StateHandle<OfferedDirectoryState> {
  let handle = offeredStates.get(key);
  if (handle === undefined) {
    handle = defineState<OfferedDirectoryState>(key, () => ({ ...EMPTY_OFFERED_STATE }));
    offeredStates.set(key, handle);
  }
  return handle;
}

function readOfferedState(handle: StateHandle<OfferedDirectoryState>): OfferedDirectoryState {
  try {
    return handle.get();
  } catch {
    return EMPTY_OFFERED_STATE;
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

function candidateCollectorOf(source: SearchableSource): SearchCandidateCollector | undefined {
  const collector = Reflect.get(source, SEARCH_CANDIDATES);
  return typeof collector === "function" ? (collector as SearchCandidateCollector) : undefined;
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

function directoryEntryAsCatalogDef(entry: ToolDirectory["entries"][number]) {
  return {
    ...((entry.source?.startsWith("subagent:") === true ||
      entry.source?.startsWith("agent:") === true) && {
      behavior: {
        availability: [],
        handling: {
          kind: "dispatch" as const,
          target: {
            kind: "subagent-call" as const,
            nodeId: "",
            subagentName: entry.name,
          },
        },
      },
    }),
    ...(entry.visibility === "hidden" && { deferred: true as const }),
    description: entry.description,
    inputSchema: {} as never,
    name: entry.name,
    ...(entry.source !== undefined && { source: entry.source }),
  };
}

export function announcementsFromDirectory(
  directory: ToolDirectory,
  options: {
    readonly dynamicHistory?: Readonly<Record<string, string>>;
    readonly searchToolName?: string;
    readonly sources?: readonly SearchableSource[];
    readonly trackDynamicTools: boolean;
  },
): readonly HarnessAnnouncementInput[] {
  const searchToolName = options.searchToolName ?? SEARCH_TOOL_NAME;
  const hidden = directory.entries.filter((e) => e.visibility === "hidden");
  const entries = new Map(directory.entries.map((e) => [e.name, directoryEntryAsCatalogDef(e)]));
  const deferred = new Map(hidden.map((e) => [e.name, directoryEntryAsCatalogDef(e)]));
  const connections = directory.namespaces
    .filter((n) => n.kind === "connection")
    .map((n) => ({ connectionName: n.name, description: n.description }) as never);
  const dynamicDeferred = hidden
    .filter(
      (e) =>
        e.source !== undefined &&
        (e.source.startsWith("tool:") || e.source.startsWith("subagent:")),
    )
    .map((e) => e.name);
  const dynamicHistory =
    options.dynamicHistory ?? readActiveContextKey(HistoryStateKey)?.announcements;
  const activeSources = activeSourcesOf(options.sources ?? [], directory);
  const skills = new Map<string, { readonly deferred: boolean; readonly name: string }>();
  for (const source of activeSources) {
    if (source.kind !== "skill" || source.listedNames === undefined) continue;
    for (const name of source.listedNames()) {
      skills.set(name, { deferred: true, name });
    }
  }
  const base = toRequestAnnouncements(
    {
      catalogEntries: catalogAnnouncements({
        channels: [],
        connections,
        deferred,
        entries,
        skills: skills as never,
        subagent: false,
      }),
      ...(options.trackDynamicTools && {
        dynamicEntries: dynamicToolAnnouncements(dynamicDeferred, dynamicHistory),
      }),
    },
    searchToolName,
  );
  if (activeSources.length === 0) return base;
  const custom: HarnessAnnouncementInput[] = [];
  for (const source of activeSources) {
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
      const active = activeSourcesOf(sources, directory);
      const collectors: SearchCandidateCollector[] = [];
      const customSources: SearchableSource[] = [];
      for (const source of active) {
        const collector = candidateCollectorOf(source);
        if (collector !== undefined) collectors.push(collector);
        else customSources.push(source);
      }
      const input = rawInput as { readonly limit?: number; readonly query?: string };
      const ctx = activeAlsContext();
      let base: Awaited<ReturnType<typeof searchDirectoryCatalog>> | undefined;
      let baseError: unknown;
      try {
        base = await searchDirectoryCatalog({
          ...(ctx !== undefined && { ctx }),
          directory,
          extraCollectors: collectors,
          input,
        });
      } catch (error) {
        if (customSources.length === 0) throw error;
        baseError = error;
      }
      if (customSources.length === 0) return base!;
      const query = input.query ?? "";
      const batches = await Promise.all(
        customSources.map((source) =>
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
      const effectiveBase: Awaited<ReturnType<typeof searchDirectoryCatalog>> = base ?? {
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

function placeBeforeOwnerTools(
  tools: Record<string, HarnessTool>,
  insertedNames: readonly string[],
  ownerTools: ReadonlySet<string>,
): Record<string, HarnessTool> {
  if (ownerTools.size === 0 || insertedNames.length === 0) return tools;
  const inserted = new Set(insertedNames);
  const out: Record<string, HarnessTool> = {};
  let placed = false;
  for (const [name, tool] of Object.entries(tools)) {
    if (inserted.has(name)) continue;
    if (!placed && ownerTools.has(name)) {
      for (const key of insertedNames) {
        if (tools[key] !== undefined) out[key] = tools[key];
      }
      placed = true;
    }
    out[name] = tool;
  }
  if (!placed) {
    for (const key of insertedNames) {
      if (tools[key] !== undefined) out[key] = tools[key];
    }
  }
  return out;
}

export function buildDirectoryHarness(options?: DirectoryHarnessOptions): Harness {
  const searchToolName = options?.searchToolName ?? SEARCH_TOOL_NAME;
  const callToolName = options?.callToolName ?? CALL_TOOL_NAME;
  const includeCallTool = options?.includeCallTool !== false;
  const sources = options?.sources ?? [];
  const trackDynamicTools = options?.trackDynamicTools !== false;
  const offeredState = offeredStateFor(options?.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY);
  const ownerToolNames = new Set(
    sources.flatMap((source) => (source.ownerTool !== undefined ? [source.ownerTool] : [])),
  );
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
    sources.some(
      (source) =>
        (source.ownerTool === undefined || table.entries.has(source.ownerTool)) &&
        (source.hasEntries === undefined || source.hasEntries()),
    );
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
      [callToolName]: Object.assign(defineCatalogCallTool(false, callToolName), {
        [TOOL_WHEN]: offerTools,
      }),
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
          const searchDesc = ctx.request.tools[searchToolName]?.description ?? "";
          const hasConnections =
            searchDesc.includes("A connection that needs sign-in") ||
            Object.values(ctx.request.tools).some(
              (t) => t.source?.startsWith("connection:") === true,
            );
          const hasSkills = searchDesc.includes("A result with `skill`");
          const hasSubscriptions = searchDesc.includes("A result with `event`");
          if (offeredSearch) {
            try {
              const prev = offeredState.get();
              if (
                !prev.search ||
                (offeredCall && !prev.tools) ||
                (hasConnections && !prev.connections) ||
                (hasSkills && !prev.skills) ||
                (hasSubscriptions && !prev.subscriptions)
              ) {
                offeredState.update((cur) => ({
                  connections: cur.connections || hasConnections,
                  search: true,
                  skills: cur.skills || hasSkills,
                  subscriptions: cur.subscriptions || hasSubscriptions,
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
      const hasHidden = Object.values(lower).some(
        (t) => t.name !== searchToolName && t.name !== callToolName && t.visibility === "hidden",
      );
      const hasConnections = ctx.namespaces.length > 0;
      const availableSources = sources.filter(
        (source) =>
          (source.ownerTool === undefined || Object.hasOwn(lower, source.ownerTool)) &&
          (source.hasEntries === undefined || source.hasEntries()),
      );
      const hasSkillSource = availableSources.some((source) => source.kind === "skill");
      const hasSubscriptionSource = availableSources.some(
        (source) => source.kind === "subscription",
      );
      const prev = readOfferedState(offeredState);
      const offerTools = hasHidden || hasConnections || prev.tools;
      const offerConnections = hasConnections || prev.connections;
      const offerSkills = hasSkillSource || prev.skills;
      const offerSubscriptions = hasSubscriptionSource || prev.subscriptions;
      if (lower[searchToolName] !== undefined) {
        lower[searchToolName] = {
          ...lower[searchToolName],
          description: searchDescription({
            connections: offerConnections,
            skills: offerSkills,
            subscriptions: offerSubscriptions,
            tools: offerTools || (!offerSkills && !offerSubscriptions),
          }),
        };
      }
      if (offerConnections && includeCallTool && lower[callToolName] !== undefined) {
        lower[callToolName] = {
          ...lower[callToolName],
          description: `${CALL_TOOL_DESCRIPTION} ${CONNECTIONS_CLAUSE}`,
        };
      }
      return placeBeforeOwnerTools(
        lower,
        [searchToolName, ...(includeCallTool ? [callToolName] : [])],
        ownerToolNames,
      );
    },
  });
}
