import type { ModelMetadata } from "#models/catalog.js";
import { resolveOpenAgentModel } from "#models/gateway-model-resolution.js";
import { selectionModel } from "#models/options.js";
import {
  InvalidRuntimeModelSelectionError,
  resolveRuntimeModelSelection,
} from "#models/resolve-model.js";
import type { AgentReasoningDefinition, RuntimeModelReference } from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import type { AgentToolModelsConfig } from "#tools/agent-models.js";

export async function resolveAgentToolModelsOverride(input: {
  readonly attachSource: (
    reference: RuntimeModelReference,
    marker: { readonly sourceModelOption: string } | { readonly sourceModelResolver: true },
  ) => RuntimeModelReference;
  readonly model: unknown;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly models: AgentToolModelsConfig;
  readonly reasoning: AgentReasoningDefinition | undefined;
  readonly registerLiveModel?: (
    model: Exclude<
      Awaited<ReturnType<typeof resolveRuntimeModelSelection>>["model"],
      string | undefined
    >,
  ) => string;
  readonly toolName: string;
}): Promise<{
  readonly model: RuntimeModelReference;
  readonly reasoning?: AgentReasoningDefinition;
}> {
  const { attachSource, model, modelMetadata, models, reasoning, registerLiveModel, toolName } =
    input;
  if (models.kind === "static") {
    const option = typeof model === "string" ? models.options.get(model) : undefined;
    if (option === undefined) {
      throw new Error(
        `The "${toolName}" tool has no model ${JSON.stringify(model)}. Use one of its agent({ models }) keys, or omit model to use the current model.`,
      );
    }
    let reference: RuntimeModelReference;
    let resolvedLiveModel: Awaited<ReturnType<typeof resolveRuntimeModelSelection>>["model"];
    try {
      ({ model: resolvedLiveModel, reference } = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: option.selection,
      }));
    } catch (error) {
      if (error instanceof InvalidRuntimeModelSelectionError) {
        throw new Error(
          `The "${toolName}" tool could not resolve its model "${option.key}": ${toErrorMessage(error)}`,
        );
      }
      throw error;
    }
    const withLive: RuntimeModelReference =
      registerLiveModel !== undefined &&
      resolvedLiveModel !== undefined &&
      typeof resolvedLiveModel !== "string"
        ? { ...reference, liveModelId: registerLiveModel(resolvedLiveModel) }
        : reference;
    const finalModel =
      typeof selectionModel(option.selection) === "string"
        ? withLive
        : attachSource(withLive, { sourceModelOption: option.key });
    return { model: finalModel, ...(reasoning !== undefined && { reasoning }) };
  }

  if (typeof model !== "string") {
    throw new Error(
      `The "${toolName}" tool expects model to be an AI Gateway model ID or model name string.`,
    );
  }
  const resolved = await resolveOpenAgentModel({ model, modelMetadata, reasoning, toolName });
  return {
    model:
      models.kind === "resolver" ? attachSource(resolved, { sourceModelResolver: true }) : resolved,
  };
}
