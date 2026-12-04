import { relative, resolve } from "node:path";

import { createCompiledBindingNamespaceLoader } from "#compiler/load-binding-namespace.js";
import type { CompiledAgentDefinition, CompiledRuntimeModelReference } from "#compiler/manifest.js";
import {
  loadModuleBackedDefinition,
  type ManifestCompileContext,
} from "#compiler/normalize-helpers.js";
import type { AgentModuleBinding } from "#compiler/source-graph.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import { formatLanguageModelGatewayId, isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import { isDefinedAgent } from "#public/definitions/agent.js";
import {
  isDynamicModelDefinition,
  type AgentPromptCacheDefinition,
  type ModelRouting,
  type PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export async function compileAgentConfig(
  manifest: AgentSourceManifest,
  context: ManifestCompileContext,
  options: {
    readonly binding: AgentModuleBinding;
    readonly definition?: unknown;
    readonly source: ModuleSourceRef;
  },
): Promise<CompiledAgentDefinition> {
  const { source } = options;
  const configModulePath = formatAgentConfigModulePath(manifest, source, options.binding);
  const authored = Object.hasOwn(options, "definition")
    ? options.definition
    : await loadModuleBackedDefinition({
        binding: options.binding,
        displayPath: configModulePath,
        kind: "agent config",
        loadNamespace: createCompiledBindingNamespaceLoader({
          appRoot: manifest.appRoot,
          bindings: { [source.sourceId]: options.binding },
        }),
        source,
      });
  if (!isDefinedAgent(authored) && !isDynamicSentinel(authored)) {
    throw new Error(`Export defineAgent({...}) from "${configModulePath}".`);
  }
  const definition = normalizeAgentDefinition(
    authored,
    `Expected the agent config export "${source.exportName ?? "default"}" from "${configModulePath}" to match the public eve shape.`,
  );
  const isDynamic = isDynamicModelDefinition(definition.model);
  const model = isDynamic
    ? undefined
    : await normalizeAuthoredModelReference({
        contextWindowTokens: definition.modelContextWindowTokens,
        modelCatalog: context.modelCatalog,
        promptCache: definition.modelOptions?.promptCache,
        providerOptions: definition.modelOptions?.providerOptions,
        purpose: "the primary compaction trigger model",
        source,
        sourcePath: configModulePath,
        value: definition.model as PublicAgentTurnModelDefinition,
      });
  const compaction: { model?: CompiledRuntimeModelReference; thresholdPercent?: number } = {};
  if (definition.compaction?.model !== undefined) {
    compaction.model = await normalizeAuthoredModelReference({
      contextWindowTokens: definition.compaction.modelContextWindowTokens,
      modelCatalog: context.modelCatalog,
      providerOptions: definition.modelOptions?.providerOptions,
      purpose: "the compaction summary model",
      source,
      sourceField: "compaction.model",
      sourcePath: configModulePath,
      value: definition.compaction.model,
    });
  }
  if (definition.compaction?.threshold !== undefined) {
    compaction.thresholdPercent = definition.compaction.threshold;
  }

  const exp = definition.experimental;
  const base = {
    ...(definition.approval !== undefined && { approval: true }),
    ...(definition.build !== undefined && {
      build: {
        externalDependencies:
          definition.build.externalDependencies === undefined
            ? undefined
            : [...definition.build.externalDependencies],
      },
    }),
    compaction,
    ...(definition.defaultTools !== undefined && { defaultTools: definition.defaultTools }),
    ...(definition.description !== undefined && { description: definition.description }),
    ...(exp !== undefined && {
      experimental: {
        ...(exp.compaction !== undefined && { compaction: true as const }),
        ...(exp.eagerToolExecution !== undefined && {
          eagerToolExecution: exp.eagerToolExecution,
        }),
        ...(exp.workflow !== undefined && {
          workflow: {
            modelCallsPerStep: exp.workflow.modelCallsPerStep,
            retention: exp.workflow.retention,
            world: exp.workflow.world,
          },
        }),
      },
    }),
    ...(definition.limits !== undefined && {
      limits: {
        sessionTimeoutMs: definition.limits.sessionTimeoutMs,
        sessionUsage:
          typeof definition.limits.sessionUsage === "function"
            ? true
            : definition.limits.sessionUsage,
      },
    }),
    name: manifest.agentId,
    ...(definition.reasoning !== undefined && { reasoning: definition.reasoning }),
    source: { ...source },
    ...(definition.tool !== undefined && { tool: definition.tool }),
  };

  if (isDynamic) {
    return {
      ...base,
      dynamicModel: {
        exportName: source.exportName,
        logicalPath: source.logicalPath,
        sourceId: source.sourceId,
        sourceKind: "module",
      },
    };
  }
  if (model === undefined) {
    throw new Error("Expected a static agent model to compile to a concrete model reference.");
  }
  return { ...base, model };
}

async function normalizeAuthoredModelReference(input: {
  readonly contextWindowTokens?: number;
  readonly modelCatalog: ManifestCompileContext["modelCatalog"];
  readonly promptCache?: AgentPromptCacheDefinition;
  readonly providerOptions?: Record<string, JsonObject>;
  readonly purpose: string;
  readonly source?: ModuleSourceRef;
  readonly sourceField?: CompiledRuntimeModelReference["sourceField"];
  readonly sourcePath?: string;
  readonly value: PublicAgentTurnModelDefinition;
}): Promise<CompiledRuntimeModelReference> {
  const providerOptions =
    input.providerOptions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(input.providerOptions).map(([k, v]) => [k, parseJsonObject(v)]),
        );

  if (typeof input.value === "string") {
    const routing = classifyModelRouting(input.value, input.providerOptions);
    rejectGatewayPromptCache(input, routing);
    return await withCompiledRuntimeModelLimits(
      {
        id: formatLanguageModelGatewayId(input.value),
        ...(input.promptCache !== undefined && { promptCache: input.promptCache }),
        providerOptions,
        routing,
      },
      input,
    );
  }

  const source = input.source;
  if (source === undefined) {
    throw new Error(
      `Expected ${input.purpose} to provide a valid AI SDK language model reference.`,
    );
  }
  const sourceRef = {
    exportName: source.exportName,
    logicalPath: source.logicalPath,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
  };
  const sharedExtras = {
    ...(input.promptCache !== undefined && { promptCache: input.promptCache }),
    providerOptions,
    source: sourceRef,
    ...(input.sourceField !== undefined && { sourceField: input.sourceField }),
  };

  if (isDefinedModel(input.value)) {
    return await withCompiledRuntimeModelLimits(
      {
        ...sharedExtras,
        id: input.value.id,
        routing: classifyModelRouting(input.value, input.providerOptions),
      },
      input,
    );
  }

  if (!isRuntimeLanguageModel(input.value)) {
    throw new Error(
      `Expected the authored agent config export "${source.exportName ?? "default"}" from "${input.sourcePath ?? source.logicalPath}" to provide a valid AI SDK language model.`,
    );
  }
  const routing = classifyModelRouting(input.value, input.providerOptions);
  rejectGatewayPromptCache(input, routing);
  const ref: CompiledRuntimeModelReference = {
    ...sharedExtras,
    id: formatLanguageModelGatewayId(input.value),
    routing,
  };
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
  return await withCompiledRuntimeModelLimits(ref, input);
}

function rejectGatewayPromptCache(
  input: {
    readonly promptCache?: AgentPromptCacheDefinition;
    readonly sourcePath?: string;
    readonly value: PublicAgentTurnModelDefinition;
  },
  routing: ModelRouting,
): void {
  if (
    input.promptCache === undefined ||
    routing.kind !== "gateway" ||
    routing.target === "anthropic"
  ) {
    return;
  }
  throw new Error(
    `${input.sourcePath ?? "agent.ts"}: modelOptions.promptCache applies to Anthropic models and to models eve calls directly, but "${formatLanguageModelGatewayId(input.value)}" routes through AI Gateway, which manages its own prompt caching. Remove promptCache, or configure Gateway caching with providerOptions.gateway.caching.`,
  );
}

function formatAgentConfigModulePath(
  manifest: AgentSourceManifest,
  configModule: ModuleSourceRef,
  binding: AgentModuleBinding,
): string {
  if (binding.backing.kind === "programmatic") return configModule.logicalPath;
  const appRoot = resolve(manifest.appRoot);
  const nestedAgentRoot = resolve(appRoot, "agent");
  const topLevel = isPathInsideOrEqual(resolve(manifest.agentRoot), nestedAgentRoot)
    ? nestedAgentRoot
    : appRoot;
  return normalizeLogicalPath(relative(topLevel, binding.backing.sourcePath));
}

async function withCompiledRuntimeModelLimits(
  model: CompiledRuntimeModelReference,
  input: {
    readonly contextWindowTokens?: number;
    readonly modelCatalog: ManifestCompileContext["modelCatalog"];
    readonly purpose: string;
  },
): Promise<CompiledRuntimeModelReference> {
  if (input.contextWindowTokens !== undefined) {
    return { ...model, contextWindowTokens: input.contextWindowTokens };
  }
  const limits = await input.modelCatalog.getModelLimits(model.id).catch((error: unknown) => {
    throw new Error(
      `Failed to load AI Gateway model metadata for ${input.purpose} "${model.id}". ${toErrorMessage(error)}`,
      { cause: error },
    );
  });
  if (limits === null) {
    throw new Error(
      `Cannot compile agent compaction because ${input.purpose} "${model.id}" does not have known AI Gateway context window metadata.`,
    );
  }
  return {
    ...model,
    contextWindowTokens: limits.contextWindowTokens,
    maxOutputTokens: limits.maxOutputTokens,
  };
}
