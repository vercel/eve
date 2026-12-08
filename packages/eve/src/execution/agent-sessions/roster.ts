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
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import { resolveOpenAgentModel } from "#runtime/agent/gateway-model-resolution.js";
import {
  InvalidRuntimeModelSelectionError,
  resolveRuntimeModelSelection,
} from "#runtime/agent/resolve-model.js";
import {
  type CompiledBundle,
  resolveSessionAgent,
} from "#runtime/sessions/runtime-context-keys.js";
import type { RuntimeAgentDispatchRequest } from "#shared/action-types.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { SubagentSandboxGraph } from "#subagents/tool.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
import { readAgentToolModels, type AgentToolModelsConfig } from "#tools/agent-models.js";
import { selectionModel } from "#models/options.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";

export type LocalStartTarget = Extract<SubagentStartTarget, { readonly kind: "local" }>;

export interface AgentSessionRuntimeSelection {
  readonly model?: AgentSessionModelSelection;
  readonly reasoning?: AgentReasoningDefinition;
}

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
    selection: AgentSessionRuntimeSelection,
    toolName?: string,
  ): Promise<AgentSessionRuntimeOverrides>;
  readonly graph?: SubagentSandboxGraph;
  readonly remote?: CompiledBundle["subagentRegistry"];
}

export async function loadAgentRoster(context: AgentSessionContext): Promise<AgentRoster> {
  return (await resolveSessionAgent(ownerReference(context))).roster(context.dynamicSelections);
}

export function compiledAgentRoster(
  bundle: CompiledBundle,
  dynamicSelections: DynamicSubagentSelections,
): AgentRoster {
  return {
    childRuntime: (target, overrides) => {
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
    graph: bundle.graph,
    remote: bundle.subagentRegistry,
    remoteAgentNames: () => remoteAgentNames(bundle, dynamicSelections),
    resolveAction: (callId, input) =>
      resolveAgentAction({ bundle, callId, dynamicSelections, input }),
    async runtimeOverrides(name, selection, toolName) {
      if (selection.reasoning !== undefined && !isAgentReasoningDefinition(selection.reasoning)) {
        throw new NonRetryableError(
          `Invalid reasoning effort ${JSON.stringify(selection.reasoning)}. Expected one of "provider-default", "none", "minimal", "low", "medium", "high", "xhigh".`,
        );
      }
      const tool = await loadAgentModelsTool(bundle, toolName);
      if (tool !== undefined) {
        return await resolveAgentToolOverrides(bundle, tool, selection);
      }
      if (selection.model === undefined) {
        return { reasoning: selection.reasoning };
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
          modelMetadata: bundle.modelMetadata,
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
      resolveAgentStartTarget({ action, bundle, dynamicSelections, isRootSession }),
  };
}

interface AgentModelsTool {
  readonly definition: CompiledBundle["resolvedAgent"]["tools"][number];
  readonly models: AgentToolModelsConfig;
}

async function loadAgentModelsTool(
  bundle: CompiledBundle,
  toolName: string | undefined,
): Promise<AgentModelsTool | undefined> {
  const definition =
    toolName === undefined
      ? undefined
      : bundle.resolvedAgent?.tools.find((candidate) => candidate.name === toolName);
  if (definition?.behavior?.handling?.kind !== "workflow-tool") return undefined;
  const models =
    definition.agentToolModels ??
    (bundle.moduleMap === undefined
      ? undefined
      : readAgentToolModels(
          await loadResolvedModuleExport({
            definition,
            kindLabel: "tool",
            moduleMap: bundle.moduleMap,
            nodeId: bundle.nodeId,
          }),
        ));
  return models === undefined ? undefined : { definition, models };
}

async function resolveAgentToolOverrides(
  bundle: CompiledBundle,
  { definition, models }: AgentModelsTool,
  selection: AgentSessionRuntimeSelection,
): Promise<AgentSessionRuntimeOverrides> {
  if (models.kind === "static") {
    if (selection.model === undefined) {
      return { reasoning: selection.reasoning };
    }
    const option =
      typeof selection.model === "string" ? models.options.get(selection.model) : undefined;
    if (option === undefined) {
      throw new NonRetryableError(
        `The "${definition.name}" tool has no model ${JSON.stringify(selection.model)}. Use one of its agent({ models }) keys, or omit model to use the current model.`,
      );
    }
    let reference: RuntimeModelReference;
    try {
      ({ reference } = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata: bundle.modelMetadata,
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
    const boundReference =
      typeof selectionModel(option.selection) === "string"
        ? reference
        : {
            ...reference,
            source: toolModuleSource(definition),
            sourceModelOption: option.key,
          };
    return {
      model: boundReference,
      ...(selection.reasoning !== undefined && { reasoning: selection.reasoning }),
    };
  }

  if (selection.model === undefined) {
    return { reasoning: selection.reasoning };
  }
  if (typeof selection.model !== "string") {
    throw new NonRetryableError(
      `The "${definition.name}" tool expects model to be an AI Gateway model ID or model name string.`,
    );
  }
  const resolved = await resolveOpenAgentModel({
    model: selection.model,
    modelMetadata: bundle.modelMetadata,
    reasoning: selection.reasoning,
    toolName: definition.name,
  });
  const reference: RuntimeModelReference = {
    ...(resolved.contextWindowTokens !== undefined && {
      contextWindowTokens: resolved.contextWindowTokens,
    }),
    id: resolved.id,
    reasoning: resolved.reasoning,
  };
  if (models.kind === "any") {
    return { model: reference };
  }
  return {
    model: {
      ...reference,
      source: toolModuleSource(definition),
      sourceModelResolver: true,
    },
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
