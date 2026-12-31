import {
  markMountedHostScheduleCollection,
  resolveInlineScheduleCollections,
} from "#agent-config/schedules.js";
import type { ResolvedScheduleCollection } from "#agent-config/types.js";
import { toolsLayer, type DynamicToolNodeInfo } from "#runtime-stack/tools.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";

export { markMountedHostScheduleCollection, resolveInlineScheduleCollections };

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
