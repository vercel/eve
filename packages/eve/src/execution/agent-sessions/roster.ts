import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { ownerReference } from "#execution/agent-sessions/owner.js";
import type { AgentSessionRuntimeOverrides } from "#execution/agent-sessions/runtime-overrides.js";
import {
  type DynamicSubagentSelections,
  remoteAgentNames,
  resolveAgentAction,
  resolveAgentStartTarget,
  type AgentActionInput,
  type SubagentStartTarget,
} from "#execution/agent-sessions/target.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { DynamicSubagentAgentConfig } from "#subagents/dynamic-agent-config.js";
import type { RuntimeSubagentRegistry } from "#subagents/registry.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import { resolveOpenAgentModel } from "#models/gateway-model-resolution.js";
import {
  InvalidRuntimeModelSelectionError,
  resolveRuntimeModelSelection,
} from "#models/resolve-model.js";
import {
  type CompiledBundle,
  resolveSessionAgent,
} from "#execution/session/runtime-context-keys.js";
import type { RuntimeAgentDispatchRequest } from "#shared/action-types.js";
import {
  EXPLICIT_REASONING_LEVELS,
  type AgentReasoningDefinition,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { SubagentSandboxGraph } from "#subagents/tool.js";
import type {
  AgentSessionModelSelection,
  AgentSessionOptions,
} from "#tools/workflow-definition.js";
import type { AgentToolModelsConfig } from "#tools/agent-models.js";
import { selectionModel } from "#models/options.js";
import type { RuntimeModelReference } from "#models/bootstrap.js";

export type LocalStartTarget = Extract<SubagentStartTarget, { readonly kind: "local" }>;

const VALID_REASONING_LIST = ["provider-default", ...EXPLICIT_REASONING_LEVELS]
  .map((level) => JSON.stringify(level))
  .join(", ");

export interface AgentRoster {
  resolveAction(callId: string, input: AgentActionInput): RuntimeAgentDispatchRequest;
  remoteAgentNames(): readonly string[];
  startTarget(action: RuntimeAgentDispatchRequest, isRootSession: boolean): SubagentStartTarget;
  childRuntime(
    target: LocalStartTarget,
    overrides: AgentSessionRuntimeOverrides | undefined,
  ): SessionRuntimeConfig;
  runtimeOverrides(
    name: string,
    selection: AgentSessionOptions,
    toolName?: string,
  ): Promise<AgentSessionRuntimeOverrides>;
  readonly graph?: SubagentSandboxGraph;
  readonly remote?: CompiledBundle["subagentRegistry"];
}

export async function loadAgentRoster(context: AgentSessionContext): Promise<AgentRoster> {
  return (await resolveSessionAgent(ownerReference(context))).roster(context.dynamicSelections);
}

export interface AgentConfigRosterSource {
  readonly graph?: SubagentSandboxGraph;
  readonly modelMetadata?: CompiledBundle["modelMetadata"];
  readonly nodeId?: string;
  readonly resolveChildRuntime: (
    target: LocalStartTarget,
    overrides: AgentSessionRuntimeOverrides | undefined,
  ) => SessionRuntimeConfig;
  readonly subagentRegistry: RuntimeSubagentRegistry;
  readonly tools?: readonly CompiledBundle["resolvedAgent"]["tools"][number][];
}

const EMPTY_ROSTER_MODEL_METADATA: CompiledBundle["modelMetadata"] = async () => ({
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
});

export function agentConfigRoster(
  source: AgentConfigRosterSource,
  dynamicSelections: DynamicSubagentSelections,
): AgentRoster {
  const target = { nodeId: source.nodeId, subagentRegistry: source.subagentRegistry };
  const modelMetadata = source.modelMetadata ?? EMPTY_ROSTER_MODEL_METADATA;
  return {
    childRuntime: (localTarget, overrides) => source.resolveChildRuntime(localTarget, overrides),
    ...(source.graph !== undefined && { graph: source.graph }),
    remote: source.subagentRegistry,
    remoteAgentNames: () => remoteAgentNames(target, dynamicSelections),
    resolveAction: (callId, input) =>
      resolveAgentAction({ bundle: target, callId, dynamicSelections, input }),
    async runtimeOverrides(name, selection, toolName) {
      if (selection.reasoning !== undefined && !isAgentReasoningDefinition(selection.reasoning)) {
        throw new NonRetryableError(
          `Invalid reasoning effort ${JSON.stringify(selection.reasoning)}. Expected one of ${VALID_REASONING_LIST}.`,
        );
      }
      if (selection.model === undefined) {
        return { reasoning: selection.reasoning };
      }
      const tool = loadAgentModelsToolFromList(source.tools, toolName);
      if (tool !== undefined) {
        return await resolveAgentToolOverrides(
          modelMetadata,
          tool,
          selection.model,
          selection.reasoning,
        );
      }
      const modelReasoning =
        typeof selection.model === "object" && selection.model !== null
          ? selection.model.reasoning
          : undefined;
      if (
        modelReasoning !== undefined &&
        selection.reasoning !== undefined &&
        modelReasoning !== selection.reasoning
      ) {
        throw new NonRetryableError(
          `ctx.agent("${name}") received conflicting reasoning values: model.reasoning is ${JSON.stringify(modelReasoning)} while reasoning is ${JSON.stringify(selection.reasoning)}.`,
        );
      }
      try {
        const resolved = await resolveRuntimeModelSelection({
          durability: "durable",
          modelMetadata,
          selection: selection.model,
        });
        return {
          model: resolved.reference,
          ...(selection.reasoning !== undefined && { reasoning: selection.reasoning }),
        };
      } catch (error) {
        if (error instanceof InvalidRuntimeModelSelectionError) {
          throw new NonRetryableError(
            `ctx.agent("${name}", { model }) could not resolve the model selection: ${toErrorMessage(error)}`,
          );
        }
        throw error;
      }
    },
    startTarget: (action, isRootSession) =>
      resolveAgentStartTarget({ action, bundle: target, dynamicSelections, isRootSession }),
  };
}

export function compiledAgentRoster(
  bundle: CompiledBundle,
  dynamicSelections: DynamicSubagentSelections,
): AgentRoster {
  return agentConfigRoster(
    {
      graph: bundle.graph,
      modelMetadata: bundle.modelMetadata,
      nodeId: bundle.nodeId,
      resolveChildRuntime: (target, overrides) => {
        if (bundle.compiledArtifactsSource.kind !== "memory") {
          return {
            agentSessionRuntimeOverrides: overrides,
            compiledArtifactsSource: bundle.compiledArtifactsSource,
            dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
            nodeId: target.action.nodeId,
          };
        }
        if (bundle.agentGraph !== undefined) {
          return {
            agent: fromAgentGraph(bundle.agentGraph, { nodeId: target.action.nodeId }),
            agentSessionRuntimeOverrides: overrides,
            dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
          };
        }
        return {
          agentSessionRuntimeOverrides: overrides,
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
          nodeId: target.action.nodeId,
        };
      },
      subagentRegistry: bundle.subagentRegistry,
      tools: bundle.resolvedAgent?.tools,
    },
    dynamicSelections,
  );
}

interface AgentModelsTool {
  readonly definition: CompiledBundle["resolvedAgent"]["tools"][number];
  readonly models: AgentToolModelsConfig;
}

function loadAgentModelsToolFromList(
  tools: readonly CompiledBundle["resolvedAgent"]["tools"][number][] | undefined,
  toolName: string | undefined,
): AgentModelsTool | undefined {
  const definition =
    toolName === undefined ? undefined : tools?.find((candidate) => candidate.name === toolName);
  if (definition?.behavior?.handling?.kind !== "workflow-tool") return undefined;
  const models = definition.agentToolModels;
  return models === undefined ? undefined : { definition, models };
}

async function resolveAgentToolOverrides(
  modelMetadata: CompiledBundle["modelMetadata"],
  { definition, models }: AgentModelsTool,
  model: AgentSessionModelSelection,
  reasoning: AgentReasoningDefinition | undefined,
): Promise<AgentSessionRuntimeOverrides> {
  if (models.kind === "static") {
    const option = typeof model === "string" ? models.options.get(model) : undefined;
    if (option === undefined) {
      throw new NonRetryableError(
        `The "${definition.name}" tool has no model ${JSON.stringify(model)}. Use one of its agent({ models }) keys, or omit model to use the current model.`,
      );
    }
    let reference: RuntimeModelReference;
    try {
      ({ reference } = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: option.selection,
      }));
    } catch (error) {
      if (error instanceof InvalidRuntimeModelSelectionError) {
        throw new NonRetryableError(
          `The "${definition.name}" tool could not resolve its model "${option.key}": ${toErrorMessage(error)}`,
        );
      }
      throw error;
    }
    return {
      model:
        typeof selectionModel(option.selection) === "string"
          ? reference
          : {
              ...reference,
              source: toolModuleSource(definition),
              sourceModelOption: option.key,
            },
      ...(reasoning !== undefined && { reasoning }),
    };
  }

  if (typeof model !== "string") {
    throw new NonRetryableError(
      `The "${definition.name}" tool expects model to be an AI Gateway model ID or model name string.`,
    );
  }
  const resolved = await resolveOpenAgentModel({
    model,
    modelMetadata,
    reasoning,
    toolName: definition.name,
  });
  return {
    model:
      models.kind === "resolver"
        ? { ...resolved, source: toolModuleSource(definition), sourceModelResolver: true }
        : resolved,
  };
}

export function createDirectChildRuntime(
  resolveAgent: (
    nodeId: string,
    dynamicConfig?: DynamicSubagentAgentConfig,
  ) => SessionAgent | undefined,
): AgentConfigRosterSource["resolveChildRuntime"] {
  return (target, overrides) => {
    const child = resolveAgent(target.action.nodeId, target.dynamicSubagentAgentConfig);
    if (child === undefined) {
      throw new NonRetryableError(
        `Subagent "${target.action.name}" (${target.action.nodeId}) is not registered.`,
      );
    }
    return {
      agent: child,
      agentSessionRuntimeOverrides: overrides,
      dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
    };
  };
}

function toolModuleSource(
  definition: CompiledBundle["resolvedAgent"]["tools"][number],
): NonNullable<RuntimeModelReference["source"]> {
  return {
    exportName: definition.exportName,
    logicalPath: definition.logicalPath,
    sourceId: definition.sourceId,
    sourceKind: "module",
  };
}
