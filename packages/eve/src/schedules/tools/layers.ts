import { toolsLayer, type DynamicToolNodeInfo } from "#compiler/stack/tools.js";
import type { ResolvedScheduleCollection } from "#compiler/types.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { namedScopeCollectionName, namedScopeDefinition } from "#schedules/runtime/named-scope.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import {
  isScheduleCollectionDefinition,
  stampScheduleCollectionSource,
} from "#shared/schedule-collection-definition.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";

const MOUNTED_HOST_SCHEDULE = Symbol.for("eve:mounted-host-schedule-collection");

export function markMountedHostScheduleCollection(def: object): void {
  Object.defineProperty(def, MOUNTED_HOST_SCHEDULE, {
    configurable: true,
    enumerable: false,
    value: true,
  });
}

function ensureScheduleStamped(
  def: DynamicSchedulesDefinition<any, any, any>,
  agentName: string,
  collection: string,
  slug: string,
): void {
  if (!(MOUNTED_HOST_SCHEDULE in def)) {
    stampScheduleCollectionSource(def, {
      application: agentName,
      collection,
      logicalPath: `schedules/${slug}.ts`,
      sourceId: `schedules/${slug}.ts`,
    });
  }
}

function assertScheduleCollectionNameAvailable(
  compiled: readonly ResolvedScheduleCollection[],
  collection: ResolvedScheduleCollection,
  staticScheduleNames: ReadonlySet<string>,
): void {
  if (staticScheduleNames.has(collection.name)) {
    throw new Error(
      `Schedule collection "${collection.logicalPath}" and schedule "schedules/${collection.name}.ts" both resolve to the name "${collection.name}". Set a different "id" on the collection, or rename one of the files.`,
    );
  }
  for (const existing of compiled) {
    if (existing.name === collection.name) {
      throw new Error(
        `Schedule collections "${existing.logicalPath}" and "${collection.logicalPath}" both resolve to the name "${collection.name}". Set a different "id" on one of them, or rename its file.`,
      );
    }
    const toolSlot = scheduleCollectionToolSlot(collection);
    if (
      scheduleCollectionToolSlot(existing) === toolSlot &&
      (collection.namedScope === undefined ||
        existing.namedScope?.definition !== collection.namedScope.definition ||
        existing.sourceId !== collection.sourceId)
    ) {
      throw new Error(
        `Schedule collections "${existing.logicalPath}" ("${existing.name}") and "${collection.logicalPath}" ("${collection.name}") both name their tools "${toolSlot}". Set a different "id" on one of them, or rename its file.`,
      );
    }
  }
}

export function resolveInlineScheduleCollections(
  schedules: Readonly<Record<string, unknown>> | undefined,
  agentName: string,
): readonly ResolvedScheduleCollection[] {
  if (schedules === undefined) return [];
  const staticScheduleNames = new Set(
    Object.entries(schedules)
      .filter(
        ([, raw]) =>
          raw !== null &&
          typeof raw === "object" &&
          !isScheduleCollectionDefinition(raw) &&
          typeof (raw as { readonly cron?: unknown }).cron === "string",
      )
      .map(([slug]) => slug),
  );
  const collections: ResolvedScheduleCollection[] = [];
  for (const [slug, raw] of Object.entries(schedules)) {
    if (!isScheduleCollectionDefinition(raw)) continue;
    const def = raw as DynamicSchedulesDefinition<any, any, any>;
    const baseName = def.id ?? slug;
    ensureScheduleStamped(def, agentName, baseName, slug);
    const offersTools = def.tool !== false;
    const baseMeta = {
      application: agentName,
      exportName: "default" as const,
      kind: "schedules" as const,
      logicalPath: `schedules/${slug}.ts`,
      sourceId: `inline:${agentName}:schedules:${slug}`,
      sourceKind: "module" as const,
    };
    if (def.scopes !== undefined) {
      for (const [scopeName, scopeSpec] of Object.entries(def.scopes)) {
        const scopedDef = namedScopeDefinition(def, scopeName);
        const scopeCollectionName = namedScopeCollectionName(baseName, scopeName, scopeSpec);
        ensureScheduleStamped(scopedDef, agentName, scopeCollectionName, slug);
        const entry: ResolvedScheduleCollection = {
          ...baseMeta,
          definition: scopedDef,
          name: scopeCollectionName,
          namedScope: {
            definition: baseName,
            ...(typeof scopeSpec !== "function" &&
              scopeSpec.description !== undefined && { description: scopeSpec.description }),
            name: scopeName,
          },
          ...(offersTools && { offersTools: true as const }),
        };
        assertScheduleCollectionNameAvailable(collections, entry, staticScheduleNames);
        collections.push(entry);
      }
    } else {
      const entry: ResolvedScheduleCollection = {
        ...baseMeta,
        definition: def,
        name: baseName,
        ...(offersTools && { offersTools: true as const }),
      };
      assertScheduleCollectionNameAvailable(collections, entry, staticScheduleNames);
      collections.push(entry);
    }
  }
  return collections;
}

export function scheduleToolsLayers(
  collections: readonly ResolvedScheduleCollection[],
  toolNode?: DynamicToolNodeInfo,
): readonly HarnessLayer[] {
  const scoped = new Map<string, ResolvedScheduleCollection[]>();
  const layers: HarnessLayer[] = [];
  for (const collection of collections) {
    const slug = scheduleCollectionToolSlot(collection);
    const source = { logicalPath: `tools/${slug}.ts`, slug };
    if (collection.namedScope === undefined) {
      layers.push(
        toolsLayer(
          source,
          async (ctx) => {
            const { scheduleCollectionTools } = await import("#schedules/tools/collection.js");
            return scheduleCollectionTools(collection.definition, collection.name, ctx.ctx);
          },
          toolNode,
        ),
      );
      continue;
    }
    const existing = scoped.get(slug);
    if (existing !== undefined) {
      existing.push(collection);
      continue;
    }
    const opened = [collection];
    scoped.set(slug, opened);
    layers.push(
      toolsLayer(
        source,
        async (ctx) => {
          const { scheduleScopesTools } = await import("#schedules/tools/collection.js");
          return scheduleScopesTools(
            opened.map((scope) => ({
              collection: scope.name,
              definition: scope.definition,
              description: scope.namedScope!.description,
              scope: scope.namedScope!.name,
            })),
            slug,
            ctx.ctx,
          );
        },
        toolNode,
      ),
    );
  }
  return layers;
}
