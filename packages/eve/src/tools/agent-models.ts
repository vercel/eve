import type { DynamicModelContext } from "#dynamic/definition.js";
import {
  isModelOptions,
  normalizeModelOptions,
  type ModelOptions,
  type NormalizedModelOption,
} from "#models/options.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelResult,
} from "#shared/agent-definition.js";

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

export function readAgentToolModels(value: unknown): AgentToolModelsConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as AgentToolModelsCarrier)[AGENT_TOOL_MODELS];
}
