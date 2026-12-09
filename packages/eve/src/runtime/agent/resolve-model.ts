import { randomUUID } from "node:crypto";
import { localGatewayModel } from "#internal/model-auth/transport.js";
import type { LanguageModel } from "ai";
import { normalizeAgentPromptCache } from "#internal/authored-definition/core.js";
import {
  formatLanguageModelGatewayId,
  isRuntimeLanguageModel,
  isAgentReasoningDefinition,
  toAiSdkLanguageModel,
  type RuntimeModel,
} from "#internal/runtime-model.js";
import type {
  RuntimeDynamicModelReference,
  RuntimeModelReference,
} from "#runtime/agent/bootstrap.js";
import { resolveBootstrapRuntimeModel } from "#runtime/agent/bootstrap-model.js";
import { type DefinedModel, isDefinedModel } from "#models/definition.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import { selectionModel } from "#models/options.js";
import {
  type AgentModelOptionsDefinition,
  type PublicAgentDynamicModelDefinition,
  type PublicAgentDynamicModelResult,
  type PublicAgentModelSelectionDefinition,
  type PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { mergeObjects } from "#shared/objects.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { EveLanguageModel } from "#shared/agent-definition.js";
import {
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
  type ModelCatalogEntry,
  type ModelMetadata,
} from "#internal/model-catalog.js";

const MOCK_AUTHORED_MODELS_ENV = "EVE_MOCK_AUTHORED_MODELS";

export function shouldMockAuthoredRuntimeModels(): boolean {
  return process.env.NODE_ENV === "test" || process.env[MOCK_AUTHORED_MODELS_ENV] === "1";
}

export class InvalidRuntimeModelSelectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidRuntimeModelSelectionError";
  }
}

export interface RuntimeModelResolutionScope {
  readonly graph?: {
    readonly nodesByNodeId: ReadonlyMap<
      string,
      {
        readonly agent: {
          readonly config?: {
            readonly compaction?: { readonly model?: RuntimeModelReference };
            readonly dynamicModel?: RuntimeDynamicModelReference;
            readonly model?: RuntimeModelReference;
          };
          readonly tools: readonly {
            readonly agentToolModels?: import("#tools/agent-models.js").AgentToolModelsConfig;
            readonly sourceId: string;
          }[];
        };
      }
    >;
  };
  readonly nodeId: string | undefined;
}

export type { RuntimeModel } from "#internal/runtime-model.js";

const liveRuntimeModels = eveGlobal(
  "eve.runtime.live-models",
  () => new Map<string, EveLanguageModel | DefinedModel>(),
);

const liveModelFinalizers = new FinalizationRegistry<readonly string[]>((ids) => {
  for (const id of ids) liveRuntimeModels.delete(id);
});

export function bindLiveRuntimeModelsToOwner(owner: object, ids: readonly string[]): void {
  if (ids.length === 0) return;
  liveModelFinalizers.register(owner, ids);
}

export function registerLiveRuntimeModel(model: EveLanguageModel | DefinedModel): string {
  const id = `live-model:${randomUUID()}`;
  liveRuntimeModels.set(id, model);
  return id;
}

export interface ResolvedRuntimeModelSelection {
  readonly model?: RuntimeModel;
  readonly reference: RuntimeModelReference;
}

export async function resolveRuntimeModelReference(
  reference: RuntimeModelReference,
  scope?: RuntimeModelResolutionScope,
): Promise<RuntimeModel> {
  if (reference.liveModelId !== undefined) {
    const live = liveRuntimeModels.get(reference.liveModelId);
    if (live === undefined) {
      throw new Error(
        `Live runtime model "${reference.id}" (${reference.liveModelId}) is no longer registered in this process.`,
      );
    }
    if (isMockModel(live) || !shouldMockAuthoredRuntimeModels()) {
      return isDefinedModel(live) ? live : toAiSdkLanguageModel(live);
    }
  }

  const bootstrapModel = resolveBootstrapRuntimeModel(reference);

  if (bootstrapModel !== null) {
    return bootstrapModel;
  }

  if (shouldMockAuthoredRuntimeModels()) {
    const { resolveMockAuthoredRuntimeModel } = await import("./mock-model-adapter.js");
    const mockModel = resolveMockAuthoredRuntimeModel(reference);

    if (mockModel !== null) {
      return mockModel;
    }
  }

  if (isSourceBackedRuntimeModelReference(reference)) {
    return await loadSourceBackedRuntimeModelReference(reference, scope);
  }

  if (reference.credentialed === true) {
    throw new Error(
      `The dynamic model function failed, and the "${reference.id}" model needs it to run on the caller's credential.`,
    );
  }

  return localGatewayModel(reference.id) ?? reference.id;
}

async function loadSourceBackedRuntimeModelReference(
  reference: RuntimeModelReference & {
    readonly source: NonNullable<RuntimeModelReference["source"]>;
  },
  scope: RuntimeModelResolutionScope | undefined,
): Promise<RuntimeModel> {
  const graph = scope?.graph;
  if (graph === undefined) {
    throw new Error(
      `Expected a resolved agent graph scope to resolve the authored runtime model "${reference.id}".`,
    );
  }
  const targetNodeId = reference.sourceNodeId ?? scope?.nodeId ?? ROOT_COMPILED_AGENT_NODE_ID;
  const node = graph.nodesByNodeId.get(targetNodeId);
  if (node === undefined) {
    throw new Error(
      `Missing resolved agent node "${targetNodeId}" while resolving runtime model "${reference.id}".`,
    );
  }
  if (reference.sourceModelOption !== undefined) {
    const tool = node.agent.tools.find((t) => t.sourceId === reference.source.sourceId);
    const models = tool?.agentToolModels;
    const option =
      models?.kind === "static" ? models.options.get(reference.sourceModelOption) : undefined;
    if (option === undefined) {
      throw new Error(
        `The model option "${reference.sourceModelOption}" this session chose is no longer one of the agent({ models }) options in "${reference.source.logicalPath}".`,
      );
    }
    const model = selectionModel(option.selection);
    if (typeof model === "string") {
      throw new Error(
        `Expected the agent({ models }) option "${reference.sourceModelOption}" in "${reference.source.logicalPath}" to hold a provider model.`,
      );
    }
    return isDefinedModel(model) ? model : toAiSdkLanguageModel(model);
  }
  if (reference.sourceModelResolver === true) {
    throw new Error(
      `The agent({ models }) resolver for "${reference.id}" in "${reference.source.logicalPath}" must evaluate before the model is called.`,
    );
  }
  const resolvedRef =
    reference.sourceField === "compaction.model"
      ? node.agent.config?.compaction?.model
      : node.agent.config?.model;
  if (resolvedRef?.liveModelId !== undefined) {
    const live = liveRuntimeModels.get(resolvedRef.liveModelId);
    if (live !== undefined) {
      return isDefinedModel(live) ? live : toAiSdkLanguageModel(live);
    }
  }
  throw new Error(
    `Expected the authored agent config export "${reference.source.exportName ?? "default"}" from "${reference.source.logicalPath}" to provide a runtime model at "${reference.sourceField ?? "model"}".`,
  );
}

function isSourceBackedRuntimeModelReference(
  reference: RuntimeModelReference,
): reference is RuntimeModelReference & {
  readonly source: NonNullable<RuntimeModelReference["source"]>;
} {
  return reference.source !== undefined;
}

export type LoadedDynamicRuntimeModel = RuntimeDynamicModelReference & {
  readonly definition: PublicAgentDynamicModelDefinition;
};

export async function loadDynamicRuntimeModel(input: {
  readonly dynamicModel: RuntimeDynamicModelReference;
  readonly scope?: RuntimeModelResolutionScope;
}): Promise<LoadedDynamicRuntimeModel> {
  const own = input.dynamicModel;
  if (own.definition !== undefined) {
    return { ...own, definition: own.definition };
  }
  const targetNodeId = input.scope?.nodeId ?? ROOT_COMPILED_AGENT_NODE_ID;
  const fromGraph = input.scope?.graph?.nodesByNodeId.get(targetNodeId)?.agent.config?.dynamicModel;
  if (fromGraph?.definition !== undefined) {
    return { ...fromGraph, definition: fromGraph.definition };
  }
  throw new Error(
    `Expected dynamic runtime model "${own.logicalPath}" to carry a resolved definition.`,
  );
}

export interface RuntimeModelSelectionDefaults {
  readonly contextWindowTokens?: number;
  readonly id: string;
  readonly reasoning?: import("#shared/agent-definition.js").AgentReasoningDefinition;
}

export async function resolveRuntimeModelSelection(input: {
  readonly agentModelOptions?: AgentModelOptionsDefinition;
  readonly defaults?: RuntimeModelSelectionDefaults;
  readonly durability: "durable" | "live";
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly selection: PublicAgentDynamicModelResult;
}): Promise<ResolvedRuntimeModelSelection> {
  if (input.selection === null || input.selection === undefined) {
    throw new InvalidRuntimeModelSelectionError(
      "The dynamic model returned no model. Return a model ID, a provider model, or { model, reasoning?, modelContextWindowTokens?, modelOptions? }.",
    );
  }

  let selection: PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition>;
  let providerOptions: Record<string, JsonObject> | undefined;
  let promptCache: ReturnType<typeof normalizeAgentPromptCache> | undefined;
  try {
    selection = normalizeDynamicModelSelection(input.selection);
    validateDynamicModelSelection(selection);
    const modelOptions = withAgentModelOptions(input.agentModelOptions, selection.modelOptions);
    providerOptions =
      modelOptions?.providerOptions === undefined
        ? undefined
        : parseProviderOptionsRecord(modelOptions.providerOptions);
    promptCache =
      modelOptions?.promptCache === undefined
        ? undefined
        : normalizeAgentPromptCache(
            modelOptions.promptCache,
            "Dynamic model resolver returned an invalid selection.",
          );
  } catch (error) {
    throw invalidSelectionError(error);
  }

  const reasoning = selection.reasoning ?? input.defaults?.reasoning;
  const defaultContextWindow = (id: string): number | undefined =>
    input.defaults?.id === id ? input.defaults.contextWindowTokens : undefined;

  const selectedModel = selection.model;
  if (typeof selectedModel === "string") {
    const id = formatLanguageModelGatewayId(selectedModel);
    if (promptCache !== undefined && !isAnthropicGatewayId(id)) throw gatewayPromptCacheError(id);
    const knownContextWindow = selection.modelContextWindowTokens ?? defaultContextWindow(id);
    const entry =
      knownContextWindow === undefined
        ? await lookupModelMetadata(input.modelMetadata, id, (metadata) =>
            lookupCatalogModelBySlug(metadata, id),
          )
        : undefined;
    return {
      reference: {
        id,
        contextWindowTokens: knownContextWindow ?? entry!.contextWindowTokens,
        maxOutputTokens: entry?.maxOutputTokens,
        promptCache,
        providerOptions,
        reasoning,
      },
    };
  }

  if (!isDefinedModel(selectedModel)) validateRuntimeLanguageModel(selectedModel);
  if (input.durability === "durable") {
    throw new InvalidRuntimeModelSelectionError(
      "Dynamic model selection returned a model object, but durable model selections must be serializable. Return a model id string.",
    );
  }

  if (isDefinedModel(selectedModel)) {
    const contextWindowTokens =
      selection.modelContextWindowTokens ??
      defaultContextWindow(selectedModel.id) ??
      (
        await lookupModelMetadata(input.modelMetadata, selectedModel.id, (metadata) =>
          lookupCatalogModelBySlug(metadata, selectedModel.id),
        )
      ).contextWindowTokens;
    return {
      model: selectedModel,
      reference: {
        id: selectedModel.id,
        contextWindowTokens,
        credentialed: true,
        promptCache,
        providerOptions,
        reasoning,
      },
    };
  }

  const formattedId = formatLanguageModelGatewayId(selectedModel);
  const routesThroughGateway = selectedModel.provider.split(".")[0] === "gateway";
  if (
    promptCache !== undefined &&
    routesThroughGateway &&
    !isAnthropicGatewayId(selectedModel.modelId)
  ) {
    throw gatewayPromptCacheError(formattedId);
  }
  let id = routesThroughGateway ? selectedModel.modelId : formattedId;
  let contextWindowTokens = selection.modelContextWindowTokens ?? defaultContextWindow(id);
  let maxOutputTokens: number | undefined;
  if (contextWindowTokens === undefined) {
    const entry = await lookupModelMetadata(input.modelMetadata, id, (metadata) =>
      routesThroughGateway
        ? lookupCatalogModelBySlug(metadata, selectedModel.modelId)
        : lookupCatalogModelByProviderModelId(
            metadata,
            selectedModel.provider,
            selectedModel.modelId,
          ),
    );
    if (!routesThroughGateway) id = entry.slug;
    contextWindowTokens = entry.contextWindowTokens;
    maxOutputTokens = entry.maxOutputTokens;
  }

  return {
    model: selectedModel,
    reference: {
      id,
      contextWindowTokens,
      maxOutputTokens,
      promptCache,
      providerOptions,
      reasoning,
    },
  };
}

function withAgentModelOptions(
  agent: AgentModelOptionsDefinition | undefined,
  selection: AgentModelOptionsDefinition | undefined,
): AgentModelOptionsDefinition | undefined {
  if (agent === undefined) return selection;
  return mergeObjects({ ...agent }, { ...selection }) as AgentModelOptionsDefinition;
}

function invalidSelectionError(error: unknown): InvalidRuntimeModelSelectionError {
  if (error instanceof InvalidRuntimeModelSelectionError) return error;
  return new InvalidRuntimeModelSelectionError(
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

function isAnthropicGatewayId(modelId: string): boolean {
  return modelId.split("/")[0] === "anthropic";
}

function gatewayPromptCacheError(modelId: string): Error {
  return new InvalidRuntimeModelSelectionError(
    `The dynamic model selected "${modelId}" with modelOptions.promptCache, from the selection or the agent's modelOptions, but "${modelId}" routes through AI Gateway. promptCache applies to Anthropic models and to models eve calls directly; Gateway manages its own prompt caching for other models through providerOptions.gateway.caching.`,
  );
}

async function lookupModelMetadata(
  loadModelMetadata: () => Promise<ModelMetadata>,
  modelLabel: string,
  find: (metadata: ModelMetadata) => ModelCatalogEntry | null,
): Promise<ModelCatalogEntry> {
  const metadata = await loadModelMetadata();
  const entry = find(metadata);
  if (entry !== null) return entry;
  throw new InvalidRuntimeModelSelectionError(
    metadata.fetchedAt === null
      ? `Cannot select model "${modelLabel}" because this build couldn't read the AI Gateway model catalog, so it has no context window for the model. Return modelContextWindowTokens with this selection, or rebuild with network access to ai-gateway.vercel.sh.`
      : `Cannot select model "${modelLabel}" because the AI Gateway model catalog this build read at ${metadata.fetchedAt} has no context window for it. Return modelContextWindowTokens with this selection for an unlisted or custom model, or rebuild to pick up a newly published one.`,
  );
}

const DYNAMIC_MODEL_SELECTION_KEYS = new Set([
  "model",
  "modelContextWindowTokens",
  "modelOptions",
  "reasoning",
]);

function validateDynamicModelSelection(
  selection: PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition>,
): void {
  const unknownKeys = Object.keys(selection).filter(
    (key) => !DYNAMIC_MODEL_SELECTION_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    throw new Error(
      `A dynamic model returns only runtime settings: model, reasoning, modelContextWindowTokens, and modelOptions. It returned ${unknownKeys.map((key) => `"${key}"`).join(", ")}, which can't vary per session; declare ${unknownKeys.length === 1 ? "it" : "them"} on defineAgent() instead.`,
    );
  }

  if (selection.reasoning !== undefined && !isAgentReasoningDefinition(selection.reasoning)) {
    throw new Error(
      "Dynamic model resolver returned an invalid reasoning effort. Expected provider-default, none, minimal, low, medium, high, or xhigh.",
    );
  }

  const contextWindowTokens = selection.modelContextWindowTokens;
  if (
    contextWindowTokens !== undefined &&
    (!Number.isInteger(contextWindowTokens) || contextWindowTokens <= 0)
  ) {
    throw new Error(
      "Dynamic model resolver returned an invalid modelContextWindowTokens value. Expected a positive integer.",
    );
  }

  if (typeof selection.model === "string" && selection.model.trim() === "") {
    throw new Error("Dynamic model resolver returned an empty model id.");
  }
}

function normalizeDynamicModelSelection(
  result: NonNullable<PublicAgentDynamicModelResult>,
): PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition> {
  if (isModelSelectionDefinition(result)) {
    return result;
  }

  return { model: result as PublicAgentTurnModelDefinition };
}

function isModelSelectionDefinition(
  value: unknown,
): value is PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition> {
  return (
    typeof value === "object" &&
    value !== null &&
    "model" in value &&
    !isRuntimeLanguageModel(value)
  );
}

function validateRuntimeLanguageModel(model: unknown): asserts model is LanguageModel {
  if (!isRuntimeLanguageModel(model)) {
    throw new InvalidRuntimeModelSelectionError(
      "Dynamic model resolver returned an invalid model. Return an AI Gateway model id string, an AI SDK language model, a defineModel value, or { model, modelContextWindowTokens?, modelOptions? }.",
    );
  }
}

function parseProviderOptionsRecord(
  value: AgentModelOptionsDefinition["providerOptions"],
): Record<string, JsonObject> | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized: Record<string, JsonObject> = {};

  for (const [provider, entry] of Object.entries(value)) {
    normalized[provider] = parseJsonObject(entry);
  }

  return normalized;
}
