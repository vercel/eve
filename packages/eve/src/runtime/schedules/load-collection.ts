import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { normalizeScheduleCollectionDefinition } from "#internal/authored-definition/schedule-collection.js";
import type { DynamicSchedulesDefinition } from "#public/schedules/subscription.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { namedScopeDefinition } from "#runtime/schedules/named-scope.js";
import type { AgentNodeBundle } from "#runtime/graph.js";
import { declared } from "#runtime/types.js";

export class ScheduleCollectionNotDeployedError extends Error {}

export async function loadScheduleCollectionDefinition(
  bundle: Pick<AgentNodeBundle, "compiledArtifactsSource" | "moduleMap" | "nodeId"> & {
    readonly resolvedAgent?: AgentNodeBundle["resolvedAgent"];
  },
  collection: string,
  options: { readonly manifest?: CompiledAgentManifest; readonly providerKind?: string } = {},
): Promise<DynamicSchedulesDefinition<unknown>> {
  if (bundle.resolvedAgent !== undefined) {
    const live = declared(bundle.resolvedAgent, "schedules").find(
      (item) =>
        item.name === collection &&
        (options.providerKind === undefined ||
          item.definition.provider.kind === options.providerKind),
    );
    if (live !== undefined) {
      return live.namedScope === undefined
        ? (live.definition as DynamicSchedulesDefinition<unknown>)
        : namedScopeDefinition(
            live.definition as DynamicSchedulesDefinition<unknown>,
            live.namedScope.name,
          );
    }
  }
  if (bundle.compiledArtifactsSource === undefined || bundle.moduleMap === undefined) {
    throw new ScheduleCollectionNotDeployedError(
      `Schedule collection "${collection}" is not deployed by this agent.`,
    );
  }
  const manifest =
    options.manifest ??
    (await loadCompiledManifest({ compiledArtifactsSource: bundle.compiledArtifactsSource }));
  const compiled = manifest.scheduleCollections.find(
    (item) =>
      item.name === collection &&
      (options.providerKind === undefined || item.providerKind === options.providerKind),
  );
  if (compiled === undefined)
    throw new ScheduleCollectionNotDeployedError(
      `Schedule collection "${collection}" is not deployed by this agent.`,
    );
  const exported = await loadResolvedModuleExport({
    definition: compiled,
    kindLabel: "schedule collection",
    moduleMap: bundle.moduleMap,
    nodeId: bundle.nodeId,
  });
  const authored = normalizeScheduleCollectionDefinition(
    exported,
    `Invalid schedule collection ${collection}.`,
  ) as DynamicSchedulesDefinition<unknown>;
  return compiled.namedScope === undefined
    ? authored
    : namedScopeDefinition(authored, compiled.namedScope.name);
}
