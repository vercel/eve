import type { ApprovalPolicy } from "#approval/definition.js";
import type {
  CompiledAgentNodeManifest,
  CompiledAgentResources,
  CompiledScheduleCollectionDefinition,
  CompiledRuntimeModelReference,
} from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import type { AgentSourceOwner } from "#compiler/source-graph.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import { registerLiveRuntimeModel } from "#runtime/agent/resolve-model.js";
import { resolveChannelDefinition } from "#runtime/resolve-channel.js";
import { resolveConnectionDefinition } from "#runtime/resolve-connection.js";
import { resolveDefinition, resolveScheduleCollection } from "#runtime/resolve-definition.js";
import {
  createResolvedModuleSourceRef,
  loadResolvedModuleExport,
} from "#runtime/resolve-helpers.js";
import { resolveSandboxDefinition } from "#runtime/resolve-sandbox.js";
import { resolveToolDefinition } from "#runtime/resolve-tool.js";
import type {
  ResolvedAgent,
  ResolvedAgentDefinition,
  ResolvedDefinition,
  ResolvedScheduleCollection,
} from "#runtime/types.js";
import {
  isDynamicModelDefinition,
  type PublicAgentDynamicModelDefinition,
  type SessionUsageLimit,
} from "#shared/agent-definition.js";
import { type CompactionStrategy, compactionStrategy } from "#shared/compaction-strategy.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";

export async function resolveAgent(input: {
  /** The serving deployment's schedule collections by name: when given, they stand in for this manifest's. */
  hostScheduleCollections?: ReadonlyMap<string, ResolvedScheduleCollection>;
  inlineLiveModels?: boolean;
  manifest: CompiledAgentNodeManifest | CompiledAgentResources;
  moduleMap: CompiledModuleMap;
  nodeId?: string;
}): Promise<ResolvedAgent> {
  const { manifest, moduleMap, nodeId } = input;
  const scope = { moduleMap, nodeId, toolFiles: toolFileNames(manifest) };
  const hostCollections = input.hostScheduleCollections;
  const scheduleCollections =
    hostCollections === undefined
      ? manifest.scheduleCollections.map((collection) =>
          resolveScheduleCollection(collection, scope),
        )
      : manifest.scheduleCollections.flatMap((collection) => {
          const host = hostCollections.get(collection.name);
          return host === undefined ? [] : [hostScheduleCollection(host, collection, scope)];
        });
  const [channels, tools, definitions, connections, sandbox] = await Promise.all([
    Promise.all(
      manifest.channelRoutes.effective.map((entry) =>
        resolveChannelDefinition(entry, moduleMap, nodeId),
      ),
    ),
    Promise.all(
      manifest.tools.map((tool) =>
        resolveToolDefinition(
          tool,
          moduleMap,
          nodeId,
          requireBindingOwner(manifest, tool.sourceId),
        ),
      ),
    ),
    Promise.all([
      ...manifest.definitions.map((definition) => resolveDefinition(definition, scope)),
      ...scheduleCollections,
    ]),
    Promise.all(
      manifest.connections.map((conn) => resolveConnectionDefinition(conn, moduleMap, nodeId)),
    ),
    resolveSandboxDefinition(manifest.sandbox, moduleMap, nodeId),
  ]);
  const skills = manifest.skills.map((skill) => ({
    ...skill,
    metadata: skill.metadata === undefined ? undefined : { ...skill.metadata },
    owner: requireCompiledSourceOwner(manifest, skill),
  }));
  const instructions = manifest.instructions.map((entry) => ({
    content: entry.content,
    logicalPath: entry.logicalPath,
    name: entry.name,
    owner: requireCompiledSourceOwner(manifest, entry),
    role: entry.role,
    sourceId: entry.sourceId,
    sourceKind: entry.sourceKind,
  }));
  const resolved: ResolvedAgent = {
    channels,
    connections,
    definitions,
    instructions,
    metadata: {
      agentRoot: manifest.agentRoot,
      appRoot: manifest.appRoot,
      diagnosticsSummary: { ...manifest.diagnosticsSummary },
    },
    sandbox,
    ...(manifest.schedules.length > 0 && { schedules: manifest.schedules }),
    skills,
    tools,
    workspaceResourceRoot: manifest.workspaceResourceRoot,
    workspaceSpec: {
      rootEntries: [...manifest.workspaceResourceRoot.rootEntries],
    },
  };
  if (!("config" in manifest)) return resolved;
  const fns = await resolveAgentConfigFunctions(
    manifest,
    moduleMap,
    nodeId,
    input.inlineLiveModels === true,
  );
  return { ...resolved, config: createResolvedAgentConfig(manifest, fns) };
}

/**
 * A collection this manifest declares, run by the host's definition. The definition names the host
 * as its application, so what it arms is delivered to the host. A collection the host does not
 * mount is dropped by the caller: nothing could deliver what it armed.
 */
function hostScheduleCollection(
  host: ResolvedScheduleCollection,
  collection: CompiledScheduleCollectionDefinition,
  scope: { readonly toolFiles: ReadonlySet<string> },
): ResolvedDefinition & { readonly kind: "schedules" } {
  const offersTools =
    host.definition.tool !== false &&
    !scope.toolFiles.has(
      scheduleCollectionToolSlot({ name: collection.name, namedScope: host.namedScope }),
    );

  return {
    definition: host.definition,
    kind: "schedules",
    logicalPath: collection.logicalPath,
    name: collection.name,
    ...(host.namedScope !== undefined && { namedScope: host.namedScope }),
    ...(offersTools && { offersTools: true as const }),
    sourceId: collection.sourceId,
    sourceKind: "module",
  };
}

interface AgentConfigFunctions {
  readonly approval?: ApprovalPolicy;
  readonly compact?: CompactionStrategy;
  readonly compactionLiveModelId?: string;
  readonly dynamicModelDefinition?: PublicAgentDynamicModelDefinition;
  readonly liveModelId?: string;
  readonly sessionUsage?: SessionUsageLimit | false;
}

async function resolveAgentConfigFunctions(
  manifest: CompiledAgentNodeManifest,
  moduleMap: CompiledModuleMap,
  nodeId: string | undefined,
  inlineLiveModels: boolean,
): Promise<AgentConfigFunctions> {
  const sessionUsage = manifest.config.limits?.sessionUsage;
  const approval = manifest.config.approval === true;
  const compact = manifest.config.experimental?.compaction === true;
  const needsLiveModel =
    inlineLiveModels &&
    (manifest.config.model?.source !== undefined ||
      manifest.config.compaction?.model?.source !== undefined ||
      manifest.config.dynamicModel !== undefined);
  const source = manifest.config.source;
  if (approval && source === undefined) {
    throw new Error(
      'The compiled agent marks an "approval" policy but has no agent config module.',
    );
  }
  if (compact && source === undefined) {
    throw new Error(
      'The compiled agent marks an "experimental.compaction" strategy but has no agent config module.',
    );
  }
  if ((sessionUsage !== true && !approval && !compact && !needsLiveModel) || source === undefined) {
    return sessionUsage === false ? { sessionUsage: false } : {};
  }
  const definition = await loadResolvedModuleExport({
    definition: source,
    kindLabel: "agent config",
    moduleMap,
    nodeId,
  });
  const authored = normalizeAgentDefinition(
    definition,
    `Expected the authored agent config export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  if (approval && authored.approval === undefined) {
    throw new Error(
      `The compiled agent marks an "approval" policy, but "${source.logicalPath}" no longer exports one. Rebuild the agent.`,
    );
  }
  const compaction = authored.experimental?.compaction;
  if (compact && compaction === undefined) {
    throw new Error(
      `The compiled agent marks an "experimental.compaction" strategy, but "${source.logicalPath}" no longer exports one. Rebuild the agent.`,
    );
  }
  const toLiveId = (value: unknown): string | undefined =>
    isDefinedModel(value) || isRuntimeLanguageModel(value)
      ? registerLiveRuntimeModel(value)
      : undefined;
  return {
    ...(approval && { approval: authored.approval }),
    ...(compact &&
      compaction !== undefined && {
        compact: compactionStrategy(compaction, "experimental.compaction"),
      }),
    ...(inlineLiveModels &&
      manifest.config.model?.source !== undefined && { liveModelId: toLiveId(authored.model) }),
    ...(inlineLiveModels &&
      manifest.config.compaction?.model?.source !== undefined && {
        compactionLiveModelId: toLiveId(authored.compaction?.model),
      }),
    ...(inlineLiveModels &&
      manifest.config.dynamicModel !== undefined &&
      isDynamicModelDefinition(authored.model) && { dynamicModelDefinition: authored.model }),
    sessionUsage: sessionUsage === false ? false : authored.limits?.sessionUsage,
  };
}

function requireBindingOwner(
  manifest: CompiledAgentNodeManifest | CompiledAgentResources,
  sourceId: string,
): AgentSourceOwner {
  const binding = manifest.bindings[sourceId];
  if (binding === undefined) throw new Error(`Compiled source "${sourceId}" has no binding.`);
  return binding.owner;
}

function requireCompiledSourceOwner(
  manifest: CompiledAgentNodeManifest | CompiledAgentResources,
  source: { readonly owner?: AgentSourceOwner; readonly sourceId: string },
): AgentSourceOwner {
  const owner = manifest.bindings[source.sourceId]?.owner ?? source.owner;
  if (owner === undefined) throw new Error(`Compiled source "${source.sourceId}" has no owner.`);
  return owner;
}

function resolveModelRef(model: CompiledRuntimeModelReference, liveModelId?: string) {
  return {
    contextWindowTokens: model.contextWindowTokens,
    id: model.id,
    ...(liveModelId !== undefined && { liveModelId }),
    maxOutputTokens: model.maxOutputTokens,
    promptCache: model.promptCache,
    providerOptions: model.providerOptions,
    ...(model.source !== undefined && {
      source: {
        exportName: model.source.exportName,
        logicalPath: model.source.logicalPath,
        sourceId: model.source.sourceId,
        sourceKind: "module" as const,
      },
      ...(model.sourceField !== undefined && { sourceField: model.sourceField }),
    }),
  };
}

function createResolvedAgentConfig(
  manifest: CompiledAgentNodeManifest,
  {
    approval,
    compact,
    compactionLiveModelId,
    dynamicModelDefinition,
    liveModelId,
    sessionUsage,
  }: AgentConfigFunctions,
): ResolvedAgentDefinition {
  const c = manifest.config;
  const base = {
    name: c.name,
    ...(c.defaultTools !== undefined && { defaultTools: c.defaultTools }),
    ...(approval !== undefined && { approval }),
    ...(c.description !== undefined && { description: c.description }),
    ...(c.compaction !== undefined && {
      compaction: {
        ...(c.compaction.model !== undefined && {
          model: resolveModelRef(c.compaction.model, compactionLiveModelId),
        }),
        ...(c.compaction.thresholdPercent !== undefined && {
          thresholdPercent: c.compaction.thresholdPercent,
        }),
      },
    }),
    ...(c.experimental !== undefined && {
      experimental: {
        ...(compact !== undefined && { compaction: compact }),
        workflow:
          c.experimental.workflow === undefined
            ? undefined
            : {
                modelCallsPerStep: c.experimental.workflow.modelCallsPerStep,
                retention: c.experimental.workflow.retention,
                world: c.experimental.workflow.world,
              },
      },
    }),
    ...(c.reasoning !== undefined && { reasoning: c.reasoning }),
    ...(c.source !== undefined && { source: createResolvedModuleSourceRef(c.source) }),
    ...(c.tool !== undefined && { tool: c.tool }),
    ...(c.limits !== undefined && {
      limits: { sessionTimeoutMs: c.limits.sessionTimeoutMs, sessionUsage },
    }),
  };
  return c.dynamicModel !== undefined
    ? {
        ...base,
        dynamicModel: {
          ...createResolvedModuleSourceRef(c.dynamicModel),
          ...(dynamicModelDefinition !== undefined && { definition: dynamicModelDefinition }),
        },
      }
    : { ...base, model: resolveModelRef(c.model, liveModelId) };
}

function toolFileNames(
  manifest: CompiledAgentNodeManifest | CompiledAgentResources,
): ReadonlySet<string> {
  return new Set([
    ...manifest.tools.flatMap(({ name, sourceId }) =>
      manifest.bindings[sourceId]?.owner.kind === "framework" ? [] : [name],
    ),
    ...manifest.definitions.flatMap((definition) =>
      definition.kind === "tool" && definition.extensionNamespace === undefined
        ? [definition.slug]
        : [],
    ),
    ...disabledToolNames(manifest),
  ]);
}

export function disabledToolNames(
  manifest: Pick<CompiledAgentResources, "sourceComposition">,
): readonly string[] {
  return manifest.sourceComposition.entries.flatMap((entry) => {
    if (entry.kind !== "disabled" || !entry.source.logicalPath.startsWith("tools/")) return [];
    return [
      stripLogicalPathExtension(entry.source.logicalPath)
        .replace(/^tools\//, "")
        .replaceAll("/", "-"),
    ];
  });
}
