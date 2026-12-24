import type { ModelMetadata } from "#compiler/model-catalog.js";
import { restoreDynamicSlot } from "#definitions/restore-dynamic.js";
import type { DynamicModelContext } from "#dynamic/definition.js";
import { resolveOpenAgentModel } from "#models/gateway-model-resolution.js";
import {
  isModelOptions,
  normalizeModelOptions,
  selectionModel,
  type ModelOptions,
  type NormalizedModelOption,
} from "#models/options.js";
import {
  InvalidRuntimeModelSelectionError,
  resolveRuntimeModelSelection,
} from "#models/resolve-model.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelResult,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";

export const EMPTY_AGENT_MODEL_METADATA: () => Promise<ModelMetadata> = async () => ({
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
});

/**
 * The AI Gateway model selection resolved from a tool call, passed to an
 * {@link AgentToolModelResolver} before the delegated session runs.
 */
export interface AgentToolResolvedModelSelection {
  /** Canonical AI Gateway model ID, such as `"anthropic/claude-opus-5.5"`. */
  readonly model: string;
  /** Reasoning effort for the delegated session, or `"provider-default"` when omitted. */
  readonly reasoning: AgentReasoningDefinition;
  /** Context window reported by AI Gateway for `model`, in tokens, when known. */
  readonly modelContextWindowTokens?: number;
}

/**
 * Resolves an AI Gateway model selection chosen by the model into the turn model for the
 * delegated session. Runs inside the child session before each model call with the same
 * context and return value as `defineDynamic()` from `eve/models`.
 */
export type AgentToolModelResolver = (
  selection: AgentToolResolvedModelSelection,
  ctx: DynamicModelContext,
) => PublicAgentDynamicModelResult | Promise<PublicAgentDynamicModelResult>;

export type AgentToolModelsConfig =
  | {
      readonly kind: "static";
      readonly options: ReadonlyMap<string, NormalizedModelOption>;
    }
  | { readonly kind: "any" }
  | { readonly kind: "resolver"; readonly resolve: AgentToolModelResolver };

const AGENT_TOOL_MODELS = Symbol.for("eve.agent-tool-models");

type AgentToolModelsCarrier = {
  readonly [AGENT_TOOL_MODELS]?: AgentToolModelsConfig;
};

export function parseAgentToolModels(models: unknown): AgentToolModelsConfig {
  if (models === "*") return { kind: "any" };
  if (typeof models === "function") {
    return { kind: "resolver", resolve: models as AgentToolModelResolver };
  }
  if (!isModelOptions(models)) {
    throw new TypeError(
      'agent({ models }) requires "*", a resolver function, or a record of description strings, keyed by AI Gateway model ID, or { model, description, reasoning?, modelContextWindowTokens?, modelOptions? } entries.',
    );
  }
  const options = normalizeModelOptions(models as ModelOptions);
  if (options.length === 0) {
    throw new TypeError("agent({ models }) requires at least one model.");
  }
  return {
    kind: "static",
    options: new Map(options.map((option) => [option.key, option])),
  };
}

export function attachAgentToolModels<TDefinition extends object>(
  definition: TDefinition,
  models: AgentToolModelsConfig,
): TDefinition {
  Object.defineProperty(definition, AGENT_TOOL_MODELS, {
    configurable: false,
    enumerable: false,
    value: models,
    writable: false,
  });
  return definition;
}

export interface AgentToolDynamicOrigin {
  readonly exportName?: string;
  readonly logicalPath: string;
  readonly slotScope: string;
  readonly sourceId: string;
  readonly toolName: string;
}

type StaticModuleSource = NonNullable<RuntimeModelReference["source"]>;

const agentToolOrigins = /*#__PURE__*/ new WeakMap<object, AgentToolDynamicOrigin>();
const agentToolStaticSources = /*#__PURE__*/ new WeakMap<object, StaticModuleSource>();

export function attachAgentToolOrigin(tool: object, origin: AgentToolDynamicOrigin): void {
  agentToolOrigins.set(tool, origin);
}

export function readAgentToolOrigin(tool: unknown): AgentToolDynamicOrigin | undefined {
  return typeof tool === "object" && tool !== null ? agentToolOrigins.get(tool) : undefined;
}

export function attachAgentToolStaticSource(tool: object, source: StaticModuleSource): void {
  agentToolStaticSources.set(tool, source);
}

export function readAgentToolStaticSource(tool: unknown): StaticModuleSource | undefined {
  return typeof tool === "object" && tool !== null ? agentToolStaticSources.get(tool) : undefined;
}

export function extractAgentToolModelsFromDynamicResult(
  raw: unknown,
  toolName: string | undefined,
): AgentToolModelsConfig | undefined {
  const direct = readAgentToolModels(raw);
  if (direct !== undefined) return direct;
  if (
    typeof raw === "object" &&
    raw !== null &&
    toolName !== undefined &&
    Object.hasOwn(raw, toolName)
  ) {
    return readAgentToolModels((raw as Record<string, unknown>)[toolName]);
  }
  return undefined;
}

export interface DynamicToolRestoreCandidate {
  readonly evaluate: (ctx: unknown) => unknown;
  readonly logicalPath: string;
  readonly sourceId?: string;
}

export async function restoreDynamicAgentToolModels(input: {
  readonly dynamicTools: readonly DynamicToolRestoreCandidate[];
  readonly purpose: string;
  readonly reference: RuntimeModelReference;
}): Promise<AgentToolModelsConfig | undefined> {
  const { dynamicTools, purpose, reference } = input;
  const { dynamicBinding, dynamicSlotScope, dynamicToolName, source } = reference;
  if (dynamicBinding === undefined || dynamicSlotScope === undefined) return undefined;
  const resolver = dynamicTools.find(
    (candidate) =>
      source === undefined ||
      (candidate.sourceId !== undefined && candidate.sourceId === source.sourceId) ||
      candidate.logicalPath === source.logicalPath,
  );
  if (resolver === undefined) return undefined;
  const restored = await restoreDynamicSlot({
    allowMissingHost: true,
    binding: dynamicBinding,
    evaluate: (ctx) => resolver.evaluate(ctx),
    label: resolver.logicalPath,
    purpose,
    restoring: `${purpose} is built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with`,
    scope: dynamicSlotScope,
  });
  return extractAgentToolModelsFromDynamicResult(restored, dynamicToolName);
}

export function readAgentToolModels(value: unknown): AgentToolModelsConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as AgentToolModelsCarrier)[AGENT_TOOL_MODELS];
}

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
