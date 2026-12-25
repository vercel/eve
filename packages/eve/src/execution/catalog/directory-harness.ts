import { activeAlsContext, readActiveContextKey } from "#context/container.js";
import { HistoryStateKey } from "#context/keys.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import {
  defineHarness,
  EMPTY_TOOL_DIRECTORY,
  type Harness,
  type HarnessAnnouncementInput,
  type HarnessTool,
  type ToolDirectory,
  type ToolDirectoryNamespace,
} from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { DynamicToolEntry, ToolContext } from "#tools/definition.js";

import { callToolDescription, defineCatalogCallTool } from "./catalog-tools.js";
import { dynamicToolAnnouncements } from "./dynamic-tools.js";
import { catalogAnnouncementsFromInput, namespaceOf } from "./listing.js";
import {
  SEARCH_INPUT_SCHEMA,
  SEARCH_LABEL,
  searchDescription,
  searchDirectoryCatalog,
  type SearchCandidateCollector,
  type SearchInput,
  type SearchReach,
} from "./search.js";
import { commitAfterTurnCall, createStickyState, toHarnessAnnouncement } from "./sticky-state.js";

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
  hasEntries?(ctx?: {
    readonly directory?: ToolDirectory;
    readonly tools?: Readonly<Record<string, HarnessTool>>;
  }): boolean;
  listedNames?(): readonly string[];
  candidates?: SearchCandidateCollector;
  search?(
    query: string,
    ctx: { readonly directory: ToolDirectory; readonly limit?: number },
  ): Promise<readonly DirectorySearchResult[]> | readonly DirectorySearchResult[];
  announce?(ctx: {
    readonly directory: ToolDirectory;
  }): HarnessAnnouncementInput | readonly HarnessAnnouncementInput[] | undefined;
}

export interface DirectoryHarnessOptions {
  readonly prune?: boolean;
  readonly searchToolName?: string;
  readonly callToolName?: string;
  readonly includeCallTool?: boolean;
  readonly sources?: readonly SearchableSource[];
  readonly trackDynamicTools?: boolean;
  readonly stickyStateKey?: string;
}

interface OfferedDirectoryState {
  readonly connections: boolean;
  readonly kinds: readonly string[];
  readonly search: boolean;
  readonly tools: boolean;
}

const emptyOfferedState = (): OfferedDirectoryState => ({
  connections: false,
  kinds: [],
  search: false,
  tools: false,
});

const offeredKindsOf = (state: OfferedDirectoryState): ReadonlySet<string> => {
  const legacy = state as OfferedDirectoryState & {
    readonly skills?: boolean;
    readonly subscriptions?: boolean;
  };
  return new Set([
    ...(state.kinds ?? []),
    ...(legacy.skills === true ? ["skill"] : []),
    ...(legacy.subscriptions === true ? ["subscription"] : []),
  ]);
};

export function activeSourcesOf(
  sources: readonly SearchableSource[],
  directory: ToolDirectory,
): readonly SearchableSource[] {
  return sources.filter(
    (source) => source.ownerTool === undefined || directory.has(source.ownerTool),
  );
}

export function announcementsFromDirectory(
  directory: ToolDirectory,
  options: {
    readonly callToolName?: string;
    readonly dynamicHistory?: Readonly<Record<string, string>>;
    readonly searchToolName?: string;
    readonly sources?: readonly SearchableSource[];
    readonly trackDynamicTools: boolean;
  },
): readonly HarnessAnnouncementInput[] {
  const searchToolName = options.searchToolName ?? SEARCH_TOOL_NAME;
  const callToolName = options.callToolName ?? CALL_TOOL_NAME;
  const deferredTools: string[] = [];
  const deferredAgents: string[] = [];
  const dynamicDeferred: string[] = [];
  const reachableNames = new Set<string>();
  for (const entry of directory.entries) {
    reachableNames.add(namespaceOf(entry.name));
    if (entry.visibility !== "deferred") continue;
    const isAgent =
      entry.source?.startsWith("subagent:") === true || entry.source?.startsWith("agent:") === true;
    if (isAgent) deferredAgents.push(entry.name);
    else deferredTools.push(entry.name);
    if (
      options.trackDynamicTools &&
      entry.source !== undefined &&
      (entry.source.startsWith("tool:") || entry.source.startsWith("subagent:"))
    ) {
      dynamicDeferred.push(entry.name);
    }
  }
  const connections = directory.namespaces
    .filter((ns) => ns.kind === "connection")
    .map((ns) => {
      reachableNames.add(ns.name);
      return { description: ns.description, name: ns.name };
    });
  const activeSources = activeSourcesOf(options.sources ?? [], directory);
  const deferredSkills: string[] = [];
  for (const source of activeSources) {
    if (source.listedNames === undefined) continue;
    for (const name of source.listedNames()) {
      reachableNames.add(namespaceOf(name));
      if (source.kind === "skill") deferredSkills.push(name);
    }
  }
  const out: HarnessAnnouncementInput[] = Object.entries(
    catalogAnnouncementsFromInput({
      callToolName,
      connections,
      deferredAgents,
      deferredSkills,
      deferredTools,
      reachableNames,
      searchToolName,
    }),
  ).map(([key, entry]) => {
    const announcement = toHarnessAnnouncement(key, entry);
    return (req) => (Object.hasOwn(req.tools, searchToolName) ? announcement : undefined);
  });
  if (options.trackDynamicTools) {
    const history = options.dynamicHistory ?? readActiveContextKey(HistoryStateKey)?.announcements;
    for (const [key, entry] of Object.entries(dynamicToolAnnouncements(dynamicDeferred, history))) {
      out.push(toHarnessAnnouncement(key, entry));
    }
  }
  for (const source of activeSources) {
    const announced = source.announce?.({ directory });
    if (announced === undefined) continue;
    if (Array.isArray(announced)) out.push(...announced);
    else out.push(announced as HarnessAnnouncementInput);
  }
  return out;
}

function createDirectorySearchTool(
  reach: SearchReach,
  sources: readonly SearchableSource[],
  searchToolName: string,
): DynamicToolEntry {
  return Object.assign(
    { description: searchDescription(reach), inputSchema: SEARCH_INPUT_SCHEMA },
    {
      execute: async (rawInput: unknown, toolCtx: ToolContext) => {
        const directory = toolCtx.toolDirectory ?? EMPTY_TOOL_DIRECTORY;
        const active = activeSourcesOf(sources, directory);
        const collectors = active.flatMap((s) =>
          s.candidates !== undefined ? [s.candidates] : [],
        );
        const customSources = active.filter(
          (s): s is SearchableSource & Required<Pick<SearchableSource, "search">> =>
            s.candidates === undefined && s.search !== undefined,
        );
        const input = rawInput as SearchInput;
        const ctx = activeAlsContext();
        let base: Awaited<ReturnType<typeof searchDirectoryCatalog>> | undefined;
        let baseError: unknown;
        try {
          base = await searchDirectoryCatalog({
            ...(ctx !== undefined && { ctx }),
            directory,
            extraCollectors: collectors,
            input,
            searchToolName,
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
      [FRAMEWORK_TOOL]: true,
      [TOOL_BRAND]: true,
    },
  );
}

function placeBeforeOwnerTools(
  tools: Record<string, HarnessTool>,
  insertedNames: readonly string[],
  ownerTools: ReadonlySet<string>,
): Record<string, HarnessTool> {
  if (ownerTools.size === 0 || insertedNames.length === 0) return tools;
  const inserted = new Set(insertedNames);
  const out: Record<string, HarnessTool> = {};
  const emitInserted = () => {
    for (const key of insertedNames) {
      if (tools[key] !== undefined) out[key] = tools[key];
    }
  };
  let placed = false;
  for (const [name, tool] of Object.entries(tools)) {
    if (inserted.has(name)) continue;
    if (!placed && ownerTools.has(name)) {
      emitInserted();
      placed = true;
    }
    out[name] = tool;
  }
  if (!placed) emitInserted();
  return out;
}

const sharedGeneratedSearchDescriptions = new Set<string>();
const customSourceSearchTools = new WeakSet<HarnessTool>();

export function buildDirectoryHarness(options?: DirectoryHarnessOptions): Harness {
  const searchToolName = options?.searchToolName ?? SEARCH_TOOL_NAME;
  const callToolName = options?.callToolName ?? CALL_TOOL_NAME;
  const includeCallTool = options?.includeCallTool !== false;
  const sources = options?.sources ?? [];
  const trackDynamicTools = options?.trackDynamicTools !== false;
  const offered = createStickyState(
    options?.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY,
    emptyOfferedState,
  );
  const ownerToolNames = new Set(
    sources.flatMap((source) => (source.ownerTool !== undefined ? [source.ownerTool] : [])),
  );
  const availableSourcesFor = (
    tools: Readonly<Record<string, HarnessTool>>,
    directory?: ToolDirectory,
  ) =>
    sources.filter(
      (source) =>
        (source.ownerTool === undefined ||
          (directory !== undefined
            ? directory.has(source.ownerTool)
            : Object.hasOwn(tools, source.ownerTool))) &&
        (source.hasEntries === undefined ||
          source.hasEntries({ ...(directory !== undefined && { directory }), tools })),
    );

  const offeringsFor = (
    entries: readonly {
      readonly name: string;
      readonly source?: string;
      readonly visibility: string;
    }[],
    namespaces: readonly ToolDirectoryNamespace[],
    available: readonly SearchableSource[],
  ) => {
    const hasHidden = entries.some(
      (t) => t.name !== searchToolName && t.name !== callToolName && t.visibility === "deferred",
    );
    const hasConnections =
      namespaces.some((ns) => ns.kind === "connection") ||
      entries.some((t) => t.source?.startsWith("connection:") === true);
    const hasLazySources = namespaces.length > 0;
    const prev = offered.read();
    const offerTools = hasHidden || hasConnections || hasLazySources || prev.tools;
    const offerSearch = offerTools || available.length > 0 || prev.search;
    const offerConnections = hasConnections || prev.connections;
    const activeKinds = new Set([...offeredKindsOf(prev), ...available.map((s) => s.kind)]);
    const offerSkills = activeKinds.has("skill");
    const offerSubscriptions = activeKinds.has("subscription");
    const nextSearchDescription = searchDescription({
      callToolName,
      connections: offerConnections,
      skills: offerSkills,
      subscriptions: offerSubscriptions,
      tools: offerTools || (!offerSkills && !offerSubscriptions),
    });
    const nextCallDescription = callToolDescription(searchToolName, offerConnections);
    return {
      nextCallDescription,
      nextSearchDescription,
      offerConnections,
      offerSearch,
      offerTools,
    };
  };

  const generatedSearchDescriptions = sharedGeneratedSearchDescriptions;
  const defaultSearchReach: SearchReach = {
    callToolName,
    connections: false,
    skills: false,
    subscriptions: false,
    tools: true,
  };
  generatedSearchDescriptions.add(searchDescription(defaultSearchReach));

  const searchTool = createDirectorySearchTool(defaultSearchReach, sources, searchToolName);
  const callTool = includeCallTool
    ? defineCatalogCallTool(false, searchToolName, callToolName)
    : undefined;

  const inner = defineHarness({
    call: (ctx, below) =>
      commitAfterTurnCall(ctx, below, () => {
        if (!Object.hasOwn(ctx.request.tools, searchToolName)) return;
        const offeredCall = includeCallTool && Object.hasOwn(ctx.request.tools, callToolName);
        const hasConnections = Object.values(ctx.request.tools).some(
          (t) => t.source?.startsWith("connection:") === true,
        );
        const availableKinds = [
          ...new Set(availableSourcesFor(ctx.request.tools).map((s) => s.kind)),
        ];
        const prev = offered.read();
        const prevKinds = offeredKindsOf(prev);
        if (
          !prev.search ||
          (offeredCall && !prev.tools) ||
          (hasConnections && !prev.connections) ||
          availableKinds.some((kind) => !prevKinds.has(kind))
        ) {
          offered.update((cur) => ({
            connections: cur.connections || hasConnections,
            kinds: [...new Set([...offeredKindsOf(cur), ...availableKinds])].sort(),
            search: true,
            tools: cur.tools || offeredCall,
          }));
        }
      }),
    tools: {
      [searchToolName]: searchTool,
      ...(callTool !== undefined && { [callToolName]: callTool }),
    },
    async request(ctx, below) {
      const req = await below();
      if (ctx.purpose === "turn") {
        const toolDirectory = await ctx.getToolDirectory();
        for (const entry of announcementsFromDirectory(toolDirectory, {
          callToolName,
          searchToolName,
          sources,
          trackDynamicTools,
        })) {
          ctx.announce(entry);
        }
      }
      return req;
    },
    async selectTools(ctx, below) {
      const [base, namespaces] = await Promise.all([below(), ctx.getNamespaces()]);
      const lower = { ...base };
      const state = offeringsFor(Object.values(lower), namespaces, availableSourcesFor(lower));
      generatedSearchDescriptions.add(state.nextSearchDescription);
      if (lower[searchToolName] !== undefined) {
        const updatedSearch: HarnessTool = {
          ...lower[searchToolName],
          description: state.nextSearchDescription,
        };
        if (sources.length > 0 || customSourceSearchTools.has(lower[searchToolName])) {
          customSourceSearchTools.add(updatedSearch);
        }
        lower[searchToolName] = updatedSearch;
      }
      if (includeCallTool && lower[callToolName] !== undefined) {
        lower[callToolName] = {
          ...lower[callToolName],
          description: state.nextCallDescription,
        };
      }
      return placeBeforeOwnerTools(
        lower,
        [searchToolName, ...(includeCallTool ? [callToolName] : [])],
        ownerToolNames,
      );
    },
  });
  return options?.prune === true
    ? defineHarness({ use: [createDirectoryPruneHarness(options), inner] })
    : inner;
}

export function createDirectoryPruneHarness(options: DirectoryHarnessOptions = {}): Harness {
  const searchToolName = options.searchToolName ?? SEARCH_TOOL_NAME;
  const callToolName = options.callToolName ?? CALL_TOOL_NAME;
  const includeCallTool = options.includeCallTool !== false;
  const sources = options.sources ?? [];
  const offered = createStickyState(
    options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY,
    emptyOfferedState,
  );
  sharedGeneratedSearchDescriptions.add(
    searchDescription({
      callToolName,
      connections: false,
      skills: false,
      subscriptions: false,
      tools: true,
    }),
  );
  const generatedSearchDescriptions = sharedGeneratedSearchDescriptions;
  const generatedCallDescriptions = new Set<string>([
    callToolDescription(searchToolName, false),
    callToolDescription(searchToolName, true),
  ]);

  const availableSourcesFor = (tools: Readonly<Record<string, HarnessTool>>) =>
    sources.filter(
      (source) =>
        (source.ownerTool === undefined || Object.hasOwn(tools, source.ownerTool)) &&
        (source.hasEntries === undefined || source.hasEntries({ tools })),
    );

  return defineHarness({
    async selectTools(ctx, below) {
      const [lower, namespaces] = await Promise.all([below(), ctx.getNamespaces()]);
      const existingSearch = lower[searchToolName];
      const existingCall = includeCallTool ? lower[callToolName] : undefined;
      if (existingSearch === undefined && existingCall === undefined) return lower;
      const entries = Object.values(lower);
      const available = availableSourcesFor(lower);
      const hasHidden = entries.some(
        (t) => t.name !== searchToolName && t.name !== callToolName && t.visibility === "deferred",
      );
      const hasConnections =
        namespaces.some((ns) => ns.kind === "connection") ||
        entries.some((t) => t.source?.startsWith("connection:") === true);
      const hasLazySources = namespaces.length > 0;
      const prev = offered.read();
      const offerTools = hasHidden || hasConnections || hasLazySources || prev.tools;
      const hasCustomSearch =
        existingSearch !== undefined && customSourceSearchTools.has(existingSearch);
      const offerSearch = offerTools || available.length > 0 || prev.search || hasCustomSearch;
      const offerConnections = hasConnections || prev.connections;
      const activeKinds = new Set([...offeredKindsOf(prev), ...available.map((s) => s.kind)]);
      const offerSkills = activeKinds.has("skill");
      const offerSubscriptions = activeKinds.has("subscription");
      const nextSearchDescription = searchDescription({
        callToolName,
        connections: offerConnections,
        skills: offerSkills,
        subscriptions: offerSubscriptions,
        tools: offerTools || (!offerSkills && !offerSubscriptions),
      });
      const nextCallDescription = callToolDescription(searchToolName, offerConnections);
      generatedSearchDescriptions.add(nextSearchDescription);

      let next: Record<string, HarnessTool> | undefined;
      const ensure = () => (next ??= { ...lower });
      if (existingSearch !== undefined) {
        if (!offerSearch) {
          delete ensure()[searchToolName];
        } else if (
          existingSearch.description !== nextSearchDescription &&
          generatedSearchDescriptions.has(existingSearch.description)
        ) {
          ensure()[searchToolName] = { ...existingSearch, description: nextSearchDescription };
        }
      }
      if (existingCall !== undefined) {
        if (!offerTools) {
          delete ensure()[callToolName];
        } else if (
          existingCall.description !== nextCallDescription &&
          generatedCallDescriptions.has(existingCall.description)
        ) {
          ensure()[callToolName] = { ...existingCall, description: nextCallDescription };
        }
      }
      return next ?? lower;
    },
  });
}
