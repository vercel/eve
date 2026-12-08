import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import {
  AgentSessionRuntimeOverridesKey,
  DynamicSubagentAgentConfigKey,
  type LiveDynamicModelSelection,
} from "#context/keys.js";
import type { DynamicModelContext } from "#dynamic/definition.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { formatLanguageModelGatewayId, isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  loadDynamicRuntimeModelDefinition,
  resolveRuntimeModelSelection,
  shouldMockAuthoredRuntimeModels,
} from "#runtime/agent/resolve-model.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonValue } from "#shared/json.js";
import {
  readAgentToolModels,
  type AgentToolModelResolver,
  type AgentToolResolvedModelSelection,
} from "#tools/agent-models.js";
import { decideModel } from "./combine.js";
import {
  authoredEvaluate,
  type Contribution,
  type Definition,
  type DefinitionContext,
  type InternalContext,
  type Kept,
} from "./definition.js";

const MODEL_REACTION_ID = "model:agent";
const DYNAMIC_MODEL_SELECTION_ERROR_CODE = "EVE_DYNAMIC_MODEL_SELECTION_FAILED";

export class DynamicModelSelectionError extends Error {
  readonly code = DYNAMIC_MODEL_SELECTION_ERROR_CODE;
  override readonly name = "DynamicModelSelectionError";

  constructor(error: unknown) {
    super(toErrorMessage(error), { cause: error });
  }
}

export function isDynamicModelSelectionError(error: unknown): error is DynamicModelSelectionError {
  return (
    error instanceof DynamicModelSelectionError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { readonly code?: unknown }).code === DYNAMIC_MODEL_SELECTION_ERROR_CODE)
  );
}

export type ModelChoice = LiveDynamicModelSelection;

interface ModelSlotValue {
  readonly reference: LiveDynamicModelSelection["reference"];
}

export async function loadModelDefinition(bundle: CompiledBundle): Promise<Definition | undefined> {
  const dynamicModel = bundle.turnAgent.dynamicModel;
  if (dynamicModel === undefined) return undefined;
  const definition = await loadDynamicRuntimeModelDefinition({
    dynamicModel,
    scope: { moduleMap: bundle.moduleMap, nodeId: bundle.nodeId },
  });
  return modelDefinition(bundle.modelMetadata, {
    choose: authoredEvaluate(dynamicEvaluate(definition)),
    id: MODEL_REACTION_ID,
    label: `${dynamicModel.logicalPath}#model`,
  });
}

function modelDefinition(
  modelMetadata: () => Promise<ModelMetadata>,
  input: {
    readonly id: string;
    readonly label: string;
    readonly choose: (ctx: InternalContext) => unknown;
  },
): Definition {
  return {
    contribute: (ctx) => ({
      model: async () => {
        const kept = await ctx.keep(
          async (evaluation) => {
            const result = await input.choose(evaluation);
            try {
              return await keptModel(result, modelMetadata);
            } catch (error) {
              throw new DynamicModelSelectionError(error);
            }
          },
          { choosesModel: true },
        );
        const value = kept?.value as ModelSlotValue | null | undefined;
        if (value === null || value === undefined) return undefined;
        return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
      },
    }),
    id: input.id,
    label: input.label,
  };
}

async function keptModel(
  result: unknown,
  modelMetadata: () => Promise<ModelMetadata>,
): Promise<Kept> {
  const selection = await resolveRuntimeModelSelection({
    durability: "live",
    modelMetadata,
    selection: result as PublicAgentDynamicModelResult,
  });
  const live =
    selection.model === undefined ||
    (!isMockModel(selection.model) && shouldMockAuthoredRuntimeModels())
      ? undefined
      : selection;
  const value: ModelSlotValue = { reference: selection.reference };
  return { live, value: parseJsonValue(value) };
}

export const ChosenModelKey = new ContextKey<{ readonly reference: RuntimeModelReference }>(
  "eve.model",
);

export async function chooseModel(
  contributions: readonly Contribution[],
  ctx: ContextAccessor,
): Promise<ModelChoice | undefined> {
  const choice = await decideModel(contributions);
  if (choice !== undefined) {
    ctx.set(ChosenModelKey, { reference: choice.reference });
  }
  return choice;
}

export function currentModel(ctx: Pick<ContextReader, "get">): RuntimeModelReference | undefined {
  return (
    ctx.get(ChosenModelKey)?.reference ?? givenModel(ctx) ?? compiledBundleOf(ctx)?.turnAgent.model
  );
}

export function effectiveModelId(ctx: Pick<ContextReader, "get">): string | undefined {
  return currentModel(ctx)?.id;
}

function givenModel(ctx: Pick<ContextReader, "get">): RuntimeModelReference | undefined {
  return (
    ctx.get(AgentSessionRuntimeOverridesKey)?.model ?? ctx.get(DynamicSubagentAgentConfigKey)?.model
  );
}

export function agentModel(bundle: CompiledBundle): Definition | undefined {
  const reference = bundle.turnAgent.model;
  if (reference === undefined) return undefined;
  return {
    contribute: () => ({ model: () => ({ reference }) }),
    id: "eve.model",
    label: "agent.ts#model",
  };
}

export const parentModel: Definition = {
  contribute: (ctx) => ({
    model: async () => {
      const reference = givenModel(ctx.container);
      if (reference === undefined) return undefined;
      if (reference.sourceModelResolver !== true) return { reference };
      return await resolveParentModelResolver(ctx, reference);
    },
  }),
  id: "eve.model.parent",
  label: "the model the session was given",
};

async function resolveParentModelResolver(
  ctx: DefinitionContext,
  reference: RuntimeModelReference,
): Promise<ModelChoice | undefined> {
  const kept = await ctx.keep(
    async (evaluation) => {
      const bundle = compiledBundleOf(ctx.container);
      if (bundle === undefined) {
        throw new DynamicModelSelectionError(
          new Error(
            `Cannot resolve agent({ models }) resolver for "${reference.id}" without a compiled agent bundle.`,
          ),
        );
      }
      const resolve = await loadAgentToolModelResolver(bundle, reference);
      const selection: AgentToolResolvedModelSelection = {
        model: reference.id,
        reasoning: reference.reasoning ?? "provider-default",
        ...(reference.contextWindowTokens !== undefined && {
          modelContextWindowTokens: reference.contextWindowTokens,
        }),
      };
      const result = await authoredEvaluate((dynCtx: DynamicModelContext) =>
        resolve(selection, dynCtx),
      )(evaluation);
      try {
        return await keptModel(applyResolverDefaults(result, reference), bundle.modelMetadata);
      } catch (error) {
        throw new DynamicModelSelectionError(error);
      }
    },
    { choosesModel: true },
  );
  const value = kept?.value as ModelSlotValue | null | undefined;
  if (value === null || value === undefined) return undefined;
  return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
}

async function loadAgentToolModelResolver(
  bundle: CompiledBundle,
  reference: RuntimeModelReference,
): Promise<AgentToolModelResolver> {
  const source = reference.source;
  const inline =
    source !== undefined &&
    (reference.sourceNodeId === undefined || reference.sourceNodeId === bundle.nodeId)
      ? bundle.resolvedAgent.tools.find(
          (tool) =>
            tool.sourceId === source.sourceId &&
            tool.exportName === source.exportName &&
            tool.logicalPath === source.logicalPath,
        )?.agentToolModels
      : undefined;
  let models = inline;
  if (models === undefined) {
    if (source === undefined) {
      throw new Error(
        `The agent({ models }) resolver this session chose for "${reference.id}" has no module source.`,
      );
    }
    if (bundle.moduleMap === undefined) {
      throw new Error(
        `Expected a compiled module-map scope to resolve the agent({ models }) resolver in "${source.logicalPath}".`,
      );
    }
    const definition = await loadResolvedModuleExport({
      definition: source,
      kindLabel: `agent({ models }) resolver for "${reference.id}"`,
      moduleMap: bundle.moduleMap,
      nodeId: reference.sourceNodeId ?? bundle.nodeId,
    });
    models = readAgentToolModels(definition);
  }
  if (models?.kind !== "resolver") {
    throw new Error(
      `The agent({ models }) resolver this session chose for "${reference.id}" is no longer a resolver function in "${source?.logicalPath ?? "the agent tool"}".`,
    );
  }
  return models.resolve;
}

function applyResolverDefaults(result: unknown, reference: RuntimeModelReference): unknown {
  if (result === null || result === undefined) return result;
  let selectionObject: Record<string, unknown> | undefined;
  let model: unknown;
  if (typeof result === "string" || isRuntimeLanguageModel(result) || isDefinedModel(result)) {
    model = result;
  } else if (typeof result === "object" && !Array.isArray(result) && "model" in result) {
    selectionObject = result as Record<string, unknown>;
    model = selectionObject.model;
  } else {
    return result;
  }
  const returnedId = returnedModelId(model);
  const needsContextWindow =
    reference.contextWindowTokens !== undefined &&
    returnedId === reference.id &&
    selectionObject?.modelContextWindowTokens === undefined;
  const needsReasoning =
    reference.reasoning !== undefined && selectionObject?.reasoning === undefined;
  if (!needsContextWindow && !needsReasoning) return result;
  return {
    ...(selectionObject ?? { model }),
    ...(needsContextWindow && { modelContextWindowTokens: reference.contextWindowTokens }),
    ...(needsReasoning && { reasoning: reference.reasoning }),
  };
}

function returnedModelId(model: unknown): string | undefined {
  if (typeof model === "string") return model;
  if (isDefinedModel(model)) return model.id;
  if (isRuntimeLanguageModel(model)) {
    return model.provider.split(".")[0] === "gateway"
      ? model.modelId
      : formatLanguageModelGatewayId(model);
  }
  return undefined;
}
