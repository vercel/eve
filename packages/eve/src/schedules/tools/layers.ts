import type { ResolvedScheduleCollection } from "#compiler/types.js";
import { toolsLayer, type DynamicToolNodeInfo } from "#compiler/stack/tools.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { namedScopeCollectionName, namedScopeDefinition } from "#schedules/runtime/named-scope.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import {
  isScheduleCollectionDefinition,
  readScheduleCollectionSource,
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

export function resolveInlineScheduleCollections(
  schedules: Readonly<Record<string, unknown>> | undefined,
  agentName: string,
): readonly ResolvedScheduleCollection[] {
  if (schedules === undefined) return [];
  const collections: ResolvedScheduleCollection[] = [];
  for (const [slug, raw] of Object.entries(schedules)) {
    if (!isScheduleCollectionDefinition(raw)) continue;
    const def = raw as DynamicSchedulesDefinition<any, any, any>;
    const baseName = def.id ?? slug;
    if (
      !(MOUNTED_HOST_SCHEDULE in def) &&
      readScheduleCollectionSource(def, agentName)?.application !== agentName
    ) {
      stampScheduleCollectionSource(def, {
        application: agentName,
        collection: slug,
        logicalPath: `schedules/${slug}.ts`,
        sourceId: `schedules/${slug}.ts`,
      });
    }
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
        collections.push({
          ...baseMeta,
          definition: scopedDef,
          name: namedScopeCollectionName(baseName, scopeName, scopeSpec),
          namedScope: {
            definition: baseName,
            ...(typeof scopeSpec !== "function" &&
              scopeSpec.description !== undefined && { description: scopeSpec.description }),
            name: scopeName,
          },
          ...(offersTools && { offersTools: true as const }),
        });
      }
    } else {
      collections.push({
        ...baseMeta,
        definition: def,
        name: baseName,
        ...(offersTools && { offersTools: true as const }),
      });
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
          async () => {
            const { scheduleCollectionTools } = await import("#schedules/tools/collection.js");
            return scheduleCollectionTools(collection.definition, collection.name);
          },
          toolNode,
        ),
      );
      continue;
    }
    const scopes = scoped.get(slug);
    if (scopes !== undefined) {
      scopes.push(collection);
      continue;
    }
    const opened = [collection];
    scoped.set(slug, opened);
    layers.push(
      toolsLayer(
        source,
        async () => {
          const { scheduleScopesTools } = await import("#schedules/tools/collection.js");
          return scheduleScopesTools(
            opened.map((scope) => ({
              collection: scope.name,
              definition: scope.definition,
              scope: scope.namedScope!.name,
              description: scope.namedScope!.description,
            })),
            slug,
          );
        },
        toolNode,
      ),
    );
  }
  return layers;
}
