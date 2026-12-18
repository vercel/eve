import { relative, resolve } from "node:path";

import type { CompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { ProjectedAgentSources, ProjectedSource } from "#compiler/project-sources.js";
import {
  canonicalSourceSlot,
  composeAgentModuleCandidates,
  type AgentModuleBinding,
  type AgentSourceCandidate,
  type ComposedAgentModuleCandidates,
} from "#compiler/source-graph.js";
import { isDefinedAgent } from "#definitions/authoring/agent.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import { formatLanguageModelGatewayId, isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import {
  deriveMemorySlot,
  resolveAgentConfig,
  type StaticAgentConfigFacts,
} from "#runtime/resolve-resources.js";
import type { ResolvedAgentDefinition, ResolvedScheduleCollection } from "#runtime/types.js";
import {
  isDynamicModelDefinition,
  type AgentPromptCacheDefinition,
  type InternalAgentModelDefinition,
  type ModelRouting,
  type PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export interface ComposedNodeSourceGraph {
  composed: ComposedAgentModuleCandidates;
  readonly orderedCandidates: readonly AgentSourceCandidate[];
  readonly projected: ProjectedAgentSources;
  readonly sourcesBySourceId: ReadonlyMap<string, ProjectedSource>;
}

export async function compileAgentConfig(
  manifest: AgentSourceManifest,
  modelCatalog: CompiledRuntimeModelCatalogLoader,
  options: {
    readonly binding: AgentModuleBinding;
    readonly definition: unknown;
    readonly source: ModuleSourceRef;
  },
): Promise<{ readonly config: ResolvedAgentDefinition; readonly facts: StaticAgentConfigFacts }> {
  const { source } = options;
  const configPath =
    options.binding.backing.kind === "programmatic"
      ? source.logicalPath
      : normalizeLogicalPath(
          relative(
            isPathInsideOrEqual(resolve(manifest.agentRoot), resolve(manifest.appRoot, "agent"))
              ? resolve(manifest.appRoot, "agent")
              : resolve(manifest.appRoot),
            options.binding.backing.sourcePath,
          ),
        );
  if (!isDefinedAgent(options.definition) && !isDynamicSentinel(options.definition)) {
    throw new Error(`Export defineAgent({...}) from "${configPath}".`);
  }
  const def = normalizeAgentDefinition(
    options.definition,
    `Expected the agent config export "${source.exportName ?? "default"}" from "${configPath}" to match the public eve shape.`,
  );
  const resolveModel = async (
    value: PublicAgentTurnModelDefinition,
    purpose: string,
    extra: {
      readonly contextWindowTokens?: number;
      readonly promptCache?: AgentPromptCacheDefinition;
      readonly experimentalCacheAwareWaits?: boolean;
      readonly sourceField?: InternalAgentModelDefinition["sourceField"];
    },
  ) =>
    normalizeModelRef({
      ...extra,
      gatewayAgentTag: def.modelOptions?.gatewayAgentTag,
      modelCatalog,
      providerOptions: def.modelOptions?.providerOptions,
      purpose,
      source,
      sourcePath: configPath,
      value,
    });
  const isDynamic = isDynamicModelDefinition(def.model);
  const model = isDynamic
    ? undefined
    : await resolveModel(
        def.model as PublicAgentTurnModelDefinition,
        "the primary compaction trigger model",
        {
          contextWindowTokens: def.modelContextWindowTokens,
          promptCache: def.modelOptions?.promptCache,
          experimentalCacheAwareWaits: def.modelOptions?.experimentalCacheAwareWaits,
        },
      );
  const compactionModel =
    def.compaction?.model === undefined
      ? undefined
      : await resolveModel(def.compaction.model, "the compaction summary model", {
          contextWindowTokens: def.compaction.modelContextWindowTokens,
          sourceField: "compaction.model",
        });
  const stripRouting = (m: InternalAgentModelDefinition & { readonly routing: ModelRouting }) => {
    const { routing: _r, ...rest } = m;
    return rest;
  };
  const configSource: ModuleSourceRef = {
    ...(source.exportName !== undefined && { exportName: source.exportName }),
    logicalPath: source.logicalPath,
    sourceId: source.sourceId,
    sourceKind: "module",
  };
  const facts: StaticAgentConfigFacts = {
    ...(def.build !== undefined && {
      build: {
        externalDependencies: def.build.externalDependencies && [...def.build.externalDependencies],
      },
    }),
    compaction: {
      ...(compactionModel !== undefined && { model: stripRouting(compactionModel) }),
      ...(def.compaction?.threshold !== undefined && {
        thresholdPercent: def.compaction.threshold,
      }),
    },
    ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
    ...(def.description !== undefined && { description: def.description }),
    ...(def.disallowedTools !== undefined && { disallowedTools: [...def.disallowedTools] }),
    ...(isDynamic && { dynamicModel: configSource }),
    ...((def.experimental?.eagerToolExecution !== undefined ||
      def.experimental?.workflow !== undefined) && {
      experimental: {
        ...(def.experimental.eagerToolExecution !== undefined && {
          eagerToolExecution: def.experimental.eagerToolExecution,
        }),
        ...(def.experimental.workflow !== undefined && {
          workflow: { ...def.experimental.workflow },
        }),
      },
    }),
    ...(def.limits !== undefined && {
      limits: {
        ...(def.limits.maxSteps !== undefined && {
          maxSteps: def.limits.maxSteps,
        }),
        ...(def.limits.sessionTimeoutMs !== undefined && {
          sessionTimeoutMs: def.limits.sessionTimeoutMs,
        }),
        ...(def.limits.sessionUsage === false && { sessionUsage: false as const }),
      },
    }),
    ...(model !== undefined && { model: stripRouting(model), modelRouting: model.routing }),
    name: manifest.agentId,
    ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
    source: configSource,
    ...(def.tool !== undefined && { tool: def.tool }),
    ...(def.tools !== undefined && { tools: [...def.tools] }),
  };
  return { config: resolveAgentConfig(facts, options.definition), facts };
}

export async function normalizeModelRef(input: {
  readonly contextWindowTokens?: number;
  readonly gatewayAgentTag?: boolean;
  readonly modelCatalog: CompiledRuntimeModelCatalogLoader;
  readonly promptCache?: AgentPromptCacheDefinition;
  readonly experimentalCacheAwareWaits?: boolean;
  readonly providerOptions?: Record<string, JsonObject>;
  readonly purpose: string;
  readonly source: ModuleSourceRef;
  readonly sourceField?: InternalAgentModelDefinition["sourceField"];
  readonly sourcePath: string;
  readonly value: PublicAgentTurnModelDefinition;
}): Promise<InternalAgentModelDefinition & { routing: ModelRouting }> {
  const providerOptions =
    input.providerOptions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(input.providerOptions).map(([k, v]) => [k, parseJsonObject(v)]),
        );
  const checkCache = (routing: ModelRouting) => {
    if (
      input.promptCache !== undefined &&
      routing.kind === "gateway" &&
      routing.target !== "anthropic"
    ) {
      throw new Error(
        `${input.sourcePath}: modelOptions.promptCache applies to Anthropic models and to models eve calls directly, but "${formatLanguageModelGatewayId(input.value)}" routes through AI Gateway, which manages its own prompt caching. Remove promptCache, or configure Gateway caching with providerOptions.gateway.caching.`,
      );
    }
  };
  const withLimits = async (m: InternalAgentModelDefinition & { routing: ModelRouting }) => {
    if (input.contextWindowTokens !== undefined)
      return { ...m, contextWindowTokens: input.contextWindowTokens };
    const limits = await input.modelCatalog.getModelLimits(m.id).catch((error: unknown) => {
      throw new Error(
        `Failed to load AI Gateway model metadata for ${input.purpose} "${m.id}". ${toErrorMessage(error)}`,
        {
          cause: error,
        },
      );
    });
    if (limits === null) {
      throw new Error(
        `Cannot compile agent compaction because ${input.purpose} "${m.id}" does not have known AI Gateway context window metadata.`,
      );
    }
    return {
      ...m,
      contextWindowTokens: limits.contextWindowTokens,
      maxOutputTokens: limits.maxOutputTokens,
    };
  };
  const options = {
    ...(input.gatewayAgentTag !== undefined && { gatewayAgentTag: input.gatewayAgentTag }),
    ...(input.promptCache !== undefined && { promptCache: input.promptCache }),
    ...(input.experimentalCacheAwareWaits !== undefined && {
      experimentalCacheAwareWaits: input.experimentalCacheAwareWaits,
    }),
    providerOptions,
  };
  if (typeof input.value === "string") {
    const routing = classifyModelRouting(input.value, input.providerOptions);
    checkCache(routing);
    return await withLimits({ ...options, id: formatLanguageModelGatewayId(input.value), routing });
  }
  const shared = {
    ...options,
    source: { ...input.source, sourceKind: "module" as const },
    ...(input.sourceField !== undefined && { sourceField: input.sourceField }),
  };
  if (isDefinedModel(input.value)) {
    return await withLimits({
      ...shared,
      id: input.value.id,
      routing: classifyModelRouting(input.value, input.providerOptions),
    });
  }
  if (!isRuntimeLanguageModel(input.value)) {
    throw new Error(
      `Expected the authored agent config export "${input.source.exportName ?? "default"}" from "${input.sourcePath}" to provide a valid AI SDK language model.`,
    );
  }
  const routing = classifyModelRouting(input.value, input.providerOptions);
  checkCache(routing);
  const ref = { ...shared, id: formatLanguageModelGatewayId(input.value), routing };
  if (input.contextWindowTokens === undefined) {
    if (isChatGptModelRouting(routing)) return { ...ref, contextWindowTokens: 200_000 };
    if (isMockModel(input.value)) return { ...ref, contextWindowTokens: 1_000_000 };
    try {
      const hit = await input.modelCatalog.getByProviderModelId(
        input.value.provider,
        input.value.modelId,
      );
      if (hit) {
        return {
          ...ref,
          contextWindowTokens: hit.contextWindowTokens,
          id: hit.slug,
          maxOutputTokens: hit.maxOutputTokens,
        };
      }
    } catch {}
  }
  return await withLimits(ref);
}

export function applyToolPolicies(
  graph: ComposedNodeSourceGraph,
  config: ResolvedAgentDefinition,
): void {
  const filterDefaults = (keepDefault: (slot: string) => boolean) => {
    graph.composed = composeAgentModuleCandidates(
      graph.orderedCandidates.filter(
        (c) => c.layer !== "framework-default" || keepDefault(canonicalSourceSlot(c.logicalPath)),
      ),
    );
  };
  if (config.tool === false) {
    const overridden = graph.orderedCandidates.some(
      (c) =>
        c.layer !== "framework-default" && canonicalSourceSlot(c.logicalPath) === "tools/agent",
    );
    if (!overridden) filterDefaults((slot) => slot !== "tools/agent");
  }
  if (config.defaultTools === false) {
    const overridden = new Set(
      graph.orderedCandidates
        .filter((c) => c.layer !== "framework-default")
        .map((c) => canonicalSourceSlot(c.logicalPath)),
    );
    filterDefaults((slot) => !slot.startsWith("tools/") || overridden.has(slot));
  }
}

export function canDisableToolWithoutSelectedSource(
  state: ComposedNodeSourceGraph,
  toolName: string,
  collections: readonly ResolvedScheduleCollection[],
): boolean {
  return (
    state.projected.subagents.some((e) => e.source.subagentId === toolName) ||
    collections.some((c) => scheduleCollectionToolSlot(c) === toolName) ||
    state.orderedCandidates.some((c) => {
      if (c.backing.kind === "resource") return false;
      const slot = canonicalSourceSlot(c.logicalPath);
      return (
        (slot === "memory" || slot.startsWith("memory/")) &&
        deriveMemorySlot(c.logicalPath) === toolName
      );
    })
  );
}
