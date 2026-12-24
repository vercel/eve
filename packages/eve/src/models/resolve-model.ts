import { randomUUID } from "node:crypto";
import { localGatewayModel } from "#models/auth/transport.js";
import type { LanguageModel } from "ai";
import {
  normalizeAgentPromptCache,
  normalizeExperimentalCacheAwareWaits,
} from "#internal/authored-definition/core.js";
import {
  formatLanguageModelGatewayId,
  isRuntimeLanguageModel,
  isAgentReasoningDefinition,
  toAiSdkLanguageModel,
  type RuntimeModel,
} from "#internal/runtime-model.js";
import type { RuntimeDynamicModelReference, RuntimeModelReference } from "#models/bootstrap.js";
import { resolveBootstrapRuntimeModel } from "#models/bootstrap-model.js";
import { type DefinedModel, isDefinedModel } from "#models/definition.js";
import { isMockModel } from "#internal/mock-model-identity.js";
export { formatLanguageModelGatewayId, isMockModel };
import { restoreDynamicSlot } from "#definitions/restore-dynamic.js";
import { extractAgentToolModelsFromDynamicResult } from "#tools/agent-models.js";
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
import { liveRuntimeModelStore } from "#shared/live-models.js";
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
          readonly dynamicTools?: readonly {
            readonly evaluate: (ctx: unknown) => unknown;
            readonly logicalPath: string;
            readonly sourceId: string;
          }[];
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

export {
  isRuntimeLanguageModel,
  toAiSdkLanguageModel,
  type RuntimeModel,
} from "#internal/runtime-model.js";

const MAX_LIVE_RUNTIME_MODELS = 256;

const liveRuntimeModels = liveRuntimeModelStore<EveLanguageModel | DefinedModel>();

const liveRuntimeModelIds = new WeakMap<object, string>();

const liveModelFinalizers = new FinalizationRegistry<readonly string[]>((ids) => {
  for (const id of ids) liveRuntimeModels.delete(id);
});

function touchLiveRuntimeModel(
  id: string,
  model: EveLanguageModel | DefinedModel,
): EveLanguageModel | DefinedModel {
  liveRuntimeModels.delete(id);
  liveRuntimeModels.set(id, model);
  while (liveRuntimeModels.size > MAX_LIVE_RUNTIME_MODELS) {
    const oldest = liveRuntimeModels.keys().next().value;
    if (oldest === undefined) break;
    liveRuntimeModels.delete(oldest);
  }
  return model;
}

export function bindLiveRuntimeModelsToOwner(owner: object, ids: readonly string[]): void {
  if (ids.length === 0) return;
  liveModelFinalizers.register(owner, ids);
}

export function readLiveRuntimeModel(
  liveModelId: string,
): EveLanguageModel | DefinedModel | undefined {
  const model = liveRuntimeModels.get(liveModelId);
  return model === undefined ? undefined : touchLiveRuntimeModel(liveModelId, model);
}

export function registerLiveRuntimeModel(model: EveLanguageModel | DefinedModel): string {
  const existing = liveRuntimeModelIds.get(model);
  if (existing !== undefined && liveRuntimeModels.has(existing)) {
    touchLiveRuntimeModel(existing, model);
    return existing;
  }
  const id = existing ?? `live-model:${randomUUID()}`;
  liveRuntimeModelIds.set(model, id);
  touchLiveRuntimeModel(id, model);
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
      if (reference.source === undefined) {
        throw new Error(
          `Live runtime model "${reference.id}" (${reference.liveModelId}) is no longer registered in this process.`,
        );
      }
    } else if (isMockModel(live) || !shouldMockAuthoredRuntimeModels()) {
      return isDefinedModel(live) ? live : toAiSdkLanguageModel(live);
    }
  }

  const bootstrapModel = resolveBootstrapRuntimeModel(reference);

  if (bootstrapModel !== null) {
    return bootstrapModel;
  }

  if (shouldMockAuthoredRuntimeModels()) {
    const { resolveMockAuthoredRuntimeModel } = await import("./mock-model/mock-model-adapter.js");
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
    let models = node.agent.tools.find(
      (t) => t.sourceId === reference.source.sourceId,
    )?.agentToolModels;
    if (
      models === undefined &&
      reference.dynamicBinding !== undefined &&
      reference.dynamicSlotScope !== undefined
    ) {
      const resolver = node.agent.dynamicTools?.find(
        (d) =>
          d.sourceId === reference.source.sourceId ||
          d.logicalPath === reference.source.logicalPath,
      );
      if (resolver !== undefined) {
        const restored = await restoreDynamicSlot({
          binding: reference.dynamicBinding,
          evaluate: (ctx) => resolver.evaluate(ctx),
          label: resolver.logicalPath,
          purpose: "an agent({ models }) option",
          restoring:
            "an agent({ models }) option is built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
          scope: reference.dynamicSlotScope,
        });
        models = extractAgentToolModelsFromDynamicResult(restored, reference.dynamicToolName);
      }
    }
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

export async function loadDynamicRuntimeModelDefinition(input: {
  readonly dynamicModel: RuntimeDynamicModelReference;
  readonly scope?: RuntimeModelResolutionScope;
}): Promise<PublicAgentDynamicModelDefinition> {
  if (input.dynamicModel.definition !== undefined) {
    return input.dynamicModel.definition;
  }
  const targetNodeId = input.scope?.nodeId ?? ROOT_COMPILED_AGENT_NODE_ID;
  const fromGraph =
    input.scope?.graph?.nodesByNodeId.get(targetNodeId)?.agent.config?.dynamicModel?.definition;
  if (fromGraph !== undefined) {
    return fromGraph;
  }
  throw new Error(
    `Expected dynamic runtime model "${input.dynamicModel.logicalPath}" to carry a resolved definition.`,
  );
}

export interface RuntimeModelSelectionDefaults {
  readonly contextWindowTokens?: number;
  readonly id: string;
  readonly reasoning?: import("#shared/agent-definition.js").AgentReasoningDefinition;
}

export async function resolveRuntimeModelSelection(input: {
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
  let experimentalCacheAwareWaits: boolean | undefined;
  try {
    selection = normalizeDynamicModelSelection(input.selection);
    validateDynamicModelSelection(selection);
    providerOptions =
      selection.modelOptions?.providerOptions === undefined
        ? undefined
        : parseProviderOptionsRecord(selection.modelOptions.providerOptions);
    promptCache =
      selection.modelOptions?.promptCache === undefined
        ? undefined
        : normalizeAgentPromptCache(
            selection.modelOptions.promptCache,
            "Dynamic model resolver returned an invalid selection.",
          );
    experimentalCacheAwareWaits =
      selection.modelOptions?.experimentalCacheAwareWaits === undefined
        ? undefined
        : normalizeExperimentalCacheAwareWaits(
            selection.modelOptions.experimentalCacheAwareWaits,
            "Dynamic model resolver returned an invalid selection.",
          );
  } catch (error) {
    throw invalidSelectionError(error);
  }

  const options = {
    promptCache,
    experimentalCacheAwareWaits,
    providerOptions,
    gatewayAgentTag: selection.modelOptions?.gatewayAgentTag,
    reasoning: selection.reasoning ?? input.defaults?.reasoning,
  };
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
        ...options,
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
        ...options,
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
      ...options,
    },
  };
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
    `Dynamic model resolver returned modelOptions.promptCache for "${modelId}", which routes through AI Gateway. promptCache applies to Anthropic models and to models eve calls directly; Gateway manages its own prompt caching for other models through providerOptions.gateway.caching.`,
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
