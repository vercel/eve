import type { OfferedCatalogTools } from "#context/keys.js";
import { catalogReach, catalogTools } from "#execution/catalog/catalog-tools.js";
import { dynamicToolAnnouncements } from "#execution/catalog/dynamic-tools.js";
import { catalogAnnouncements } from "#execution/catalog/listing.js";
import { buildStepCatalog, type Callable, callableOf } from "#execution/catalog/step-catalog.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
} from "#execution/skills/instructions.js";
import { cachedSlot } from "#definitions/cached-slot.js";
import type {
  HarnessLayer,
  InternalLayerRun,
  StepInfo,
  ToolTable,
} from "#definitions/harness/stack.js";
import { modelSkillRootOf } from "./skills.js";

const SPEC = { id: "eve.catalog", label: "eve's catalog tools" };

export function catalogLayerFor(options?: { readonly trackDynamicTools?: boolean }): HarnessLayer {
  const trackDynamicTools = options?.trackDynamicTools !== false;
  const dynamicTools = (run: InternalLayerRun, callable: Callable, table: ToolTable) =>
    trackDynamicTools
      ? dynamicToolAnnouncements(
          dynamicDeferredNames(callable, table),
          run.where.call?.historyState.announcements,
        )
      : {};
  return {
    ...SPEC,
    resolveAnnouncements: async (run, below) => {
      const existing = await below();
      const step = run.where.step;
      if (!trackDynamicTools || step === undefined) return existing;
      const table = await run.tools();
      const { callable, offered } = await reached(run, step, table);
      if (offered.tools || offered.searchableSkills || offered.subscriptions) return existing;
      return { ...existing, ...dynamicTools(run, callable, table) };
    },
    resolveTools: async (run, below) => {
      const table = await below();
      const step = run.where.step;
      if (step === undefined) return table;
      const { callable, offered: offeredTools } = await reached(run, step, table);
      const added = [
        ...catalogTools(callable, offeredTools, {
          catalog: { ...catalogAnnouncements(callable), ...dynamicTools(run, callable, table) },
          skills: {
            ...dynamicSkillAnnouncements(
              [...callable.skills.values()].filter(({ source }) => source !== undefined),
              { skillRoot: modelSkillRootOf(run.container) },
            ),
            ...(run.where.call?.skillCatalog === undefined
              ? {}
              : changedSkillAnnouncements(run.where.call.skillCatalog, run.where.call.record)),
          },
        }),
      ].filter(([name]) => !table.entries.has(name));
      const withCatalog = { ...table, entries: new Map([...table.entries, ...added]) };
      const built = buildStepCatalog({
        ctx: run.container,
        endsTurn: step.endsTurn,
        session: step.session,
        table: withCatalog,
      });
      return { ...withCatalog, catalog: built };
    },
  };
}

export const catalogLayer: HarnessLayer = catalogLayerFor();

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

async function offered(run: InternalLayerRun, callable: Callable): Promise<OfferedCatalogTools> {
  const reach = catalogReach(callable);
  const kept = await cachedSlot(run, SPEC, (_evaluation, previous) => {
    const combined = union(reach, previous as OfferedCatalogTools | null | undefined);
    return Object.values(combined).includes(true) ? { value: { ...combined } } : null;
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
