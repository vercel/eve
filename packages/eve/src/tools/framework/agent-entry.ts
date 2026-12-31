import type { ModelOption } from "#models/options.js";
import type { JsonValue } from "#shared/json.js";
import {
  parseAgentToolModels,
  type AgentToolModelResolver,
  type AgentToolResolvedModelSelection,
} from "#tools/agent-models.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { AgentModelsToolInput } from "#tools/framework/agent-contract.js";
import { agent as agentTool, createAgentResumableTool } from "#tools/framework/agent.js";

export type { AgentModelsToolInput, AgentToolModelResolver, AgentToolResolvedModelSelection };

/** The default `agent` tool: delegates to a copy of the root agent on its current model. */
export type AgentTool = typeof agentTool;

/** An `agent({ models })` tool: the model may run each new task on another model. */
export type AgentModelsTool = ToolDefinition<AgentModelsToolInput, JsonValue>;

/** One model an `agent({ models })` tool offers. */
export type AgentToolModel = ModelOption;

/**
 * Models an `agent({ models })` tool allows: a record of named model options, `"*"` for any
 * tool-capable AI Gateway model, or an {@link AgentToolModelResolver} callback.
 */
export type AgentToolModels<
  TModels extends Readonly<Record<string, AgentToolModel>> = Readonly<
    Record<string, AgentToolModel>
  >,
> = TModels | "*" | AgentToolModelResolver;

/**
 * Options for {@link agent}. Pass `models` to let the model choose which model each new task runs on.
 */
export interface AgentToolOptions<TModels extends AgentToolModels = AgentToolModels> {
  /**
   * Models a task may run on:
   * - A record of model options by key: the model sees each key and its description. A string
   *   entry is the description, and its key is the AI Gateway model ID. An object entry holds
   *   the model, an AI Gateway model ID or a live AI SDK model, with its description and
   *   optional `reasoning`, `modelContextWindowTokens`, and `modelOptions`.
   * - `"*"` to let the model pick any tool-capable AI Gateway model and optional reasoning effort.
   * - A resolver function `(selection, ctx) => ...` that wraps each AI Gateway model selection
   *   before the delegated session calls it.
   */
  readonly models?: TModels;
}

/**
 * The root agent's `agent` tool, which delegates a subtask to a copy of the root agent.
 *
 * Re-export the default to keep it, or call `agent({ models })` to let the model run each new
 * task on another model:
 *
 * ```ts
 * // agent/tools/agent.ts
 * import { agent } from "eve/tools/agent";
 * import { anthropic } from "@ai-sdk/anthropic";
 *
 * export default agent({
 *   models: {
 *     "openai/gpt-6-sol": "Difficult reasoning and engineering tasks",
 *     haiku: { model: anthropic("claude-haiku-5"), description: "Cheap lookups" },
 *   },
 * });
 * ```
 *
 * Pass `models: "*"` to let the model choose any tool-capable AI Gateway model and optional
 * reasoning effort, or pass a resolver `(selection, ctx) => ...` to wrap the resolved selection
 * (for example, with `defineModel()` or caller-specific provider options).
 *
 * A call that omits `model` runs on the current model, and without `models` the model sees no
 * model option. A task keeps the model and reasoning effort it started with. Subagents never get
 * this tool.
 */
export function agent(): AgentTool;
export function agent(options: AgentToolOptions & { readonly models?: undefined }): AgentTool;
export function agent(
  options: AgentToolOptions<"*" | AgentToolModelResolver> & {
    readonly models: "*" | AgentToolModelResolver;
  },
): AgentModelsTool;
export function agent<const TModels extends Readonly<Record<string, AgentToolModel>>>(
  options: AgentToolOptions<TModels> & { readonly models: TModels },
): AgentModelsTool;
export function agent(
  options: AgentToolOptions & { readonly models: AgentToolModels },
): AgentModelsTool;
export function agent(options: AgentToolOptions = {}): AgentTool | AgentModelsTool {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("agent options must be an object.");
  }
  const unknownKeys = Object.keys(options).filter((key) => key !== "models");
  if (unknownKeys.length > 0) {
    throw new TypeError(`agent options do not support ${unknownKeys.join(", ")}.`);
  }
  if (options.models === undefined) return agentTool;
  return createAgentResumableTool(parseAgentToolModels(options.models));
}

export default agentTool;
