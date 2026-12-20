import type { ApprovalPolicy } from "#approval/definition.js";
import { HistoryStateKey, SessionIdKey, type OfferedCatalogTools } from "#context/keys.js";
import { catalogReach, catalogTools } from "#execution/catalog/catalog-tools.js";
import { dynamicToolAnnouncements } from "#execution/catalog/dynamic-tools.js";
import { catalogAnnouncements } from "#execution/catalog/listing.js";
import {
  buildStepCatalog,
  type Callable,
  callableOf,
  type StepCatalog,
} from "#execution/catalog/step-catalog.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
} from "#execution/skills/instructions.js";
import { cachedSlot, readSlot } from "#definitions/cached-slot.js";
import {
  INTERNAL_HARNESS_LAYER,
  requestToolTableOf,
  type HarnessLayer,
  type InternalLayerRun,
  type StepInfo,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  defineHarness,
  type Harness,
  type HarnessAnnouncementInput,
  type HarnessDefinition,
} from "#shared/harness-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { modelSkillRootOf } from "./skills.js";

const SPEC = { id: "eve.catalog", label: "eve's catalog tools" };

export interface CatalogLayerOptions {
  readonly agentApproval?: ApprovalPolicy;
  readonly channels?: readonly CatalogChannel[];
  readonly skillRoot?: string;
  readonly trackDynamicTools?: boolean;
}

interface CatalogAnnouncementSnapshot {
  readonly catalogEntries?: Readonly<
    Record<string, ReturnType<typeof catalogAnnouncements>[string]>
  >;
  readonly dynamicEntries?: Readonly<
    Record<string, ReturnType<typeof dynamicToolAnnouncements>[string]>
  >;
}

function withCatalogMeta(
  table: ToolTable,
  options?: Pick<CatalogLayerOptions, "agentApproval" | "channels">,
): ToolTable {
  const addApproval = options?.agentApproval !== undefined && table.agentApproval === undefined;
  const addChannels = options?.channels !== undefined && table.channels === undefined;
  if (!addApproval && !addChannels) return table;
  return {
    ...table,
    ...(addApproval && { agentApproval: options.agentApproval }),
    ...(addChannels && { channels: options.channels }),
  };
}

function toRequestAnnouncements(
  snapshot: CatalogAnnouncementSnapshot,
): readonly HarnessAnnouncementInput[] {
  const entries: HarnessAnnouncementInput[] = [];
  if (snapshot.catalogEntries !== undefined) {
    for (const [key, entry] of Object.entries(snapshot.catalogEntries)) {
      const { metadata, ...rest } = entry;
      entries.push((req) =>
        Object.hasOwn(req.tools, SEARCH_TOOL_NAME)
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

const catalogAnnouncementMap = /*#__PURE__*/ new WeakMap<
  StepCatalog,
  readonly HarnessAnnouncementInput[]
>();

export function catalogLayerFor(options?: CatalogLayerOptions): HarnessLayer {
  const trackDynamicTools = options?.trackDynamicTools !== false;
  const request: NonNullable<HarnessDefinition["request"]> = async (ctx, below) => {
    if (ctx.purpose === "turn") {
      const catalog = requestToolTableOf(ctx)?.catalog;
      const announcements = catalog === undefined ? undefined : catalogAnnouncementMap.get(catalog);
      if (announcements !== undefined) {
        for (const entry of announcements) ctx.announce(entry);
      }
    }
    return await below();
  };
  return {
    ...SPEC,
    definition: { request },
    resolveTools: async (run, below) => {
      const table = withCatalogMeta(await below(), options);
      const step = run.where.step;
      if (step === undefined) return table;
      const { callable, offered: offeredTools } = await reached(run, step, table);
      const announced =
        run.where.call?.historyState.announcements ??
        run.container.get(HistoryStateKey)?.announcements;
      const showCatalog =
        offeredTools.tools || offeredTools.searchableSkills || offeredTools.subscriptions;
      const skillAnnouncements = {
        ...dynamicSkillAnnouncements(
          [...callable.skills.values()].filter(({ source }) => source !== undefined),
          { skillRoot: options?.skillRoot ?? modelSkillRootOf(run.container) },
        ),
        ...(offeredTools.skills && run.where.call !== undefined
          ? changedSkillAnnouncements(callable.skills, run.where.call.record)
          : {}),
      };
      const inputFor = (t: ToolTable) => ({
        ctx: run.container,
        endsTurn: step.endsTurn,
        session: step.session,
        table: t,
      });
      const toolsFor = (c: Callable, o: OfferedCatalogTools) =>
        catalogTools(c, o, { catalog: {}, skills: skillAnnouncements });
      const added = [...toolsFor(callable, offeredTools)].filter(
        ([name]) => !table.entries.has(name),
      );
      const addedNames = new Set(added.map(([name]) => name));
      const withCatalog =
        added.length === 0 ? table : { ...table, entries: new Map([...table.entries, ...added]) };
      const announcementsFor = (
        currentCallable: Callable,
        currentTable: ToolTable,
        excludedNames: ReadonlySet<string> = addedNames,
      ) => {
        const listed =
          excludedNames.size === 0
            ? currentCallable
            : {
                ...currentCallable,
                entries: new Map(
                  [...currentCallable.entries].filter(([name]) => !excludedNames.has(name)),
                ),
              };
        const reach = catalogReach(listed);
        const includeCatalog =
          showCatalog || reach.tools || reach.searchableSkills || reach.subscriptions;
        return toRequestAnnouncements({
          ...(includeCatalog && { catalogEntries: catalogAnnouncements(listed) }),
          ...(trackDynamicTools && {
            dynamicEntries: dynamicToolAnnouncements(
              dynamicDeferredNames(listed, currentTable),
              announced,
            ),
          }),
        });
      };
      const buildCatalog = (finalTable: ToolTable) => {
        const baseTable =
          addedNames.size === 0
            ? finalTable
            : {
                ...finalTable,
                entries: new Map([...finalTable.entries].filter(([name]) => !addedNames.has(name))),
              };
        const baseCallable = callableOf(inputFor(baseTable));
        const entries = new Map(finalTable.entries);
        const catalogNames = new Set(addedNames);
        let changed = false;
        for (const [name, entry] of toolsFor(
          baseCallable,
          union(catalogReach(baseCallable), offeredTools),
        )) {
          if (addedNames.has(name) ? entries.has(name) : !entries.has(name)) {
            entries.set(name, entry);
            catalogNames.add(name);
            changed = true;
          }
        }
        const rebuiltTable = changed ? { ...finalTable, entries } : finalTable;
        const catalog = buildStepCatalog(
          inputFor(rebuiltTable),
          changed || addedNames.size > 0 ? undefined : baseCallable,
        );
        catalogAnnouncementMap.set(
          catalog,
          announcementsFor(baseCallable, rebuiltTable, catalogNames),
        );
        return catalog;
      };
      const built = buildStepCatalog(
        inputFor(withCatalog),
        added.length === 0 ? callable : undefined,
      );
      catalogAnnouncementMap.set(built, announcementsFor(callable, table));
      return {
        ...withCatalog,
        buildCatalog,
        catalog: built,
      };
    },
  };
}

export function toolCatalogHarness(options?: CatalogLayerOptions): Harness {
  const layer = catalogLayerFor(options);
  const definition: HarnessDefinition = {
    request: layer.definition!.request,
    [INTERNAL_HARNESS_LAYER]: layer,
  } as HarnessDefinition;
  return defineHarness(definition);
}

export const catalogLayer: HarnessLayer = catalogLayerFor();

export function standaloneCatalogLayerFor(
  options?: Pick<CatalogLayerOptions, "agentApproval" | "channels">,
): HarnessLayer {
  return {
    id: "eve.tools.runtime",
    label: "eve's tool runtime",
    resolveTools: async (run, below) => {
      const table = withCatalogMeta(await below(), options);
      const step = run.where.step;
      if (step === undefined) return table;
      const buildCatalog = (finalTable: ToolTable) =>
        buildStepCatalog({
          ctx: run.container,
          defer: false,
          endsTurn: step.endsTurn,
          session: step.session,
          table: finalTable,
        });
      return { ...table, buildCatalog, catalog: buildCatalog(table) };
    },
  };
}

export const standaloneCatalogLayer: HarnessLayer = standaloneCatalogLayerFor();

async function reached(run: InternalLayerRun, step: StepInfo, table: ToolTable) {
  const callable = callableOf({
    ctx: run.container,
    endsTurn: step.endsTurn,
    session: step.session,
    table,
  });
  return { callable, offered: await offered(run, callable) };
}

function dynamicDeferredNames(callable: Callable, table: ToolTable): readonly string[] {
  return [...callable.deferred.keys()].filter((name) => {
    const source = table.entries.get(name)?.source;
    return source !== undefined && (source.startsWith("tool:") || source.startsWith("subagent:"));
  });
}

function sameOffered(a: OfferedCatalogTools, b: OfferedCatalogTools): boolean {
  return (
    a.connections === b.connections &&
    a.searchableSkills === b.searchableSkills &&
    a.skills === b.skills &&
    a.subscriptions === b.subscriptions &&
    a.tools === b.tools
  );
}

function anyOffered(value: OfferedCatalogTools): boolean {
  return (
    value.connections ||
    value.searchableSkills ||
    value.skills ||
    value.subscriptions ||
    value.tools
  );
}

async function offered(run: InternalLayerRun, callable: Callable): Promise<OfferedCatalogTools> {
  const reach = catalogReach(callable);
  if (run.container.get(SessionIdKey) === undefined) return reach;
  const previousSlot = readSlot(run.container, SPEC.id);
  const previous = previousSlot?.value as OfferedCatalogTools | null | undefined;
  const combined = union(reach, previous);
  if (previousSlot === undefined && !anyOffered(combined)) return combined;
  if (
    previous !== null &&
    previous !== undefined &&
    typeof previous === "object" &&
    sameOffered(combined, previous)
  ) {
    return combined;
  }
  const kept = await cachedSlot(run, SPEC, (_evaluation, prev) => {
    const next = union(reach, prev as OfferedCatalogTools | null | undefined);
    return anyOffered(next) ? { value: { ...next } } : null;
  });
  return union(reach, kept?.value as OfferedCatalogTools | null | undefined);
}

function union(
  reach: OfferedCatalogTools,
  before: OfferedCatalogTools | null | undefined,
): OfferedCatalogTools {
  return {
    connections: reach.connections || before?.connections === true,
    searchableSkills: reach.searchableSkills || before?.searchableSkills === true,
    skills: reach.skills || before?.skills === true,
    subscriptions: reach.subscriptions || before?.subscriptions === true,
    tools: reach.tools || before?.tools === true,
  };
}
