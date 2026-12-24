import type {
  ResolvedChannelDefinition,
  ResolvedDynamicDefinition,
  ResolvedToolDefinition,
} from "#compiler/types.js";
import { restoreDynamicSlot } from "#definitions/restore-dynamic.js";
import {
  extractAgentToolModelsFromDynamicResult,
  type AgentToolModelResolver,
  type AgentToolResolvedModelSelection,
} from "#tools/agent-models.js";
import { activeAlsContext } from "#context/container.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { authoredEvaluate, dynamicLayer, evaluateDynamic } from "#definitions/cached-slot.js";
import {
  DynamicModelSelectionError,
  givenModel,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
  type ModelChoice,
} from "#definitions/harness/stack.js";
import type { DynamicModelContext } from "#dynamic/definition.js";
import { approvalsLayer } from "#embed/core-agent.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgentSettings } from "#execution/session/session-agent.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  readSubscriptionAccessFromContext,
} from "#execution/subscriptions/harness.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { RuntimeModelReference } from "#models/bootstrap.js";
import {
  resolveRuntimeModelSelection,
  shouldMockAuthoredRuntimeModels,
  type RuntimeModelSelectionDefaults,
} from "#models/resolve-model.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
  PublicAgentDynamicModelResult,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { parseJsonValue } from "#shared/json.js";
import {
  assembleAgentPlanLayers as assembleBaseAgentPlanLayers,
  buildAgentStack as buildBaseAgentStack,
  type AgentPlan,
  type AssembledAgentPlan,
  type ResolveHarnessModel,
} from "./agent-plan.js";
import { connectionsLayer } from "./connections.js";

export { memoryLayer, memoryToolsLayer } from "#memory/definition.js";
export type { AgentPlan, AssembledAgentPlan, ResolveHarnessModel };
export type { DefaultRuntimeHarnessOptions } from "./default-runtime-harness.js";

export function withServerPlanDefaults(plan: AgentPlan): AgentPlan {
  const subscriptionConfig = {
    ...(plan.agentApproval !== undefined && { agentApproval: plan.agentApproval }),
    ...(plan.channels !== undefined && {
      channels: plan.channels as readonly ResolvedChannelDefinition[],
    }),
  };
  const readSubscriptions = (overrides?: Parameters<typeof readSubscriptionAccessFromContext>[2]) =>
    readSubscriptionAccessFromContext(subscriptionConfig, activeAlsContext(), overrides);
  return {
    ...plan,
    capabilityHarnesses: [
      createSubscriptionsHarness({ access: readSubscriptions }),
      ...(plan.capabilityHarnesses ?? []),
    ],
    connections:
      plan.connections.hasAny && plan.connections.layer === undefined
        ? { ...plan.connections, layer: connectionsLayer }
        : plan.connections,
    searchSources: [
      createSubscriptionsSearchSource({ access: readSubscriptions }),
      ...(plan.searchSources ?? []),
    ],
  };
}

export function assembleAgentPlanLayers(
  plan: AgentPlan,
  options?: { readonly skipTaskTools?: boolean },
): AssembledAgentPlan {
  return assembleBaseAgentPlanLayers(withServerPlanDefaults(plan), options);
}

export function buildAgentStack(plan: AgentPlan): HarnessStack {
  return buildBaseAgentStack(withServerPlanDefaults(plan));
}

export interface ModelResolverContext {
  readonly dynamicTools?: readonly ResolvedDynamicDefinition<"tool">[];
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly tools?: readonly ResolvedToolDefinition[];
}

export async function resolveEveDynamicModel(
  result: PublicAgentDynamicModelResult,
  source: Pick<ModelResolverContext, "modelMetadata">,
  defaults?: RuntimeModelSelectionDefaults,
): Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }> {
  const selection = await resolveRuntimeModelSelection({
    defaults,
    durability: "live",
    modelMetadata: source.modelMetadata,
    selection: result,
  });
  const choice: ModelChoice =
    selection.model === undefined
      ? { reference: selection.reference }
      : { model: selection.model as ModelChoice["model"], reference: selection.reference };
  const liveModel = choice.model;
  return {
    choice,
    ...(liveModel !== undefined &&
      (!shouldMockAuthoredRuntimeModels() || isMockModel(liveModel)) && { live: choice }),
  };
}

const PARENT_MODEL_SLOT = {
  id: "eve.model.parent",
  label: "the model the session was given",
} as const;

export function parentModelLayerFor(source?: ModelResolverContext): HarnessLayer {
  return {
    ...PARENT_MODEL_SLOT,
    resolveModel: async (run, below) => {
      if (run.where.model?.purpose === "compaction") {
        const dynamicCompaction = run.container.get(DynamicSubagentAgentConfigKey)?.compaction
          ?.model;
        return dynamicCompaction !== undefined ? { reference: dynamicCompaction } : await below();
      }
      const reference = givenModel(run.container);
      if (reference === undefined) return await below();
      if (reference.sourceModelResolver !== true) return { reference };
      return (await resolveParentModelResolver(run, reference, source)) ?? { reference };
    },
  };
}

async function resolveParentModelResolver(
  run: InternalLayerRun,
  reference: RuntimeModelReference,
  closedSource?: ModelResolverContext,
): Promise<ModelChoice | undefined> {
  const kept = await evaluateDynamic(
    run,
    PARENT_MODEL_SLOT,
    async (evaluation) => {
      const agent = run.container.get(SessionAgentKey);
      const modelMetadata = closedSource?.modelMetadata ?? agent?.modelMetadata;
      if (modelMetadata === undefined) {
        throw new DynamicModelSelectionError(
          new Error(
            `Cannot resolve agent({ models }) resolver for "${reference.id}" without model metadata.`,
          ),
        );
      }
      const fallbackTools = (
        agent as { readonly tools?: readonly ResolvedToolDefinition[] } | undefined
      )?.tools;
      const resolve = await loadAgentToolModelResolver(
        closedSource?.tools ?? fallbackTools ?? [],
        closedSource?.dynamicTools ?? [],
        reference,
      );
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
      if (result === null || result === undefined) {
        return { value: null };
      }
      try {
        const { choice, live } = await resolveEveDynamicModel(
          result as PublicAgentDynamicModelResult,
          { modelMetadata },
          {
            contextWindowTokens: reference.contextWindowTokens,
            id: reference.id,
            reasoning: reference.reasoning,
          },
        );
        return {
          ...(live !== undefined && { live }),
          value: parseJsonValue({ reference: choice.reference }),
        };
      } catch (error) {
        throw new DynamicModelSelectionError(error);
      }
    },
    { choosesModel: true },
  );
  const value = kept?.value as { readonly reference: ModelChoice["reference"] } | null | undefined;
  if (value == null) return undefined;
  return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
}

async function loadAgentToolModelResolver(
  tools: readonly ResolvedToolDefinition[],
  dynamicTools: readonly ResolvedDynamicDefinition<"tool">[],
  reference: RuntimeModelReference,
): Promise<AgentToolModelResolver> {
  const source = reference.source;
  let models = tools.find(
    (tool) =>
      source !== undefined &&
      tool.sourceId === source.sourceId &&
      tool.exportName === source.exportName &&
      tool.logicalPath === source.logicalPath,
  )?.agentToolModels;
  if (
    models === undefined &&
    reference.dynamicBinding !== undefined &&
    reference.dynamicSlotScope !== undefined &&
    source !== undefined
  ) {
    const resolver = dynamicTools.find(
      (candidate) =>
        candidate.sourceId === source.sourceId || candidate.logicalPath === source.logicalPath,
    );
    if (resolver !== undefined) {
      const restored = await restoreDynamicSlot({
        binding: reference.dynamicBinding,
        evaluate: (ctx) => (resolver.evaluate as (c: unknown) => unknown)(ctx),
        label: resolver.logicalPath,
        purpose: "an agent({ models }) resolver",
        restoring:
          "an agent({ models }) resolver is built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
        scope: reference.dynamicSlotScope,
      });
      models = extractAgentToolModelsFromDynamicResult(restored, reference.dynamicToolName);
    }
  }
  if (models?.kind !== "resolver") {
    throw new Error(
      `The agent({ models }) resolver this session chose for "${reference.id}" is no longer a resolver function in "${source?.logicalPath ?? "the agent tool"}".`,
    );
  }
  return models.resolve;
}

export const staticModelLayer = (bundle: {
  readonly turnAgent: { readonly model?: RuntimeModelReference };
}): HarnessLayer | undefined =>
  bundle.turnAgent.model === undefined
    ? undefined
    : {
        id: "eve.model",
        label: "agent.ts#model",
        resolveModel: (run, below) =>
          run.where.model?.purpose === "compaction"
            ? below()
            : { reference: bundle.turnAgent.model! },
      };

export const compactionModelLayer = (
  reference: RuntimeModelReference | undefined,
): HarnessLayer | undefined =>
  reference === undefined
    ? undefined
    : {
        id: "eve.model.compaction",
        label: "agent.ts#compaction.model",
        resolveModel: (run, below) =>
          run.where.model?.purpose === "compaction" ? { reference } : below(),
      };

export function dynamicModelSlotLayer(
  slot: { readonly id: string; readonly label: string },
  choose: (ctx: Parameters<Parameters<typeof dynamicLayer>[1]>[0]) => Promise<unknown> | unknown,
  resolve: (
    result: PublicAgentDynamicModelResult,
  ) => Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }>,
): HarnessLayer {
  return dynamicLayer(
    slot,
    async (evaluation) => {
      const result = await choose(evaluation);
      try {
        const { choice, live } = await resolve(result as PublicAgentDynamicModelResult);
        return {
          ...(live !== undefined && { live }),
          value: parseJsonValue({ reference: choice.reference }),
        };
      } catch (error) {
        throw new DynamicModelSelectionError(error);
      }
    },
    {
      choosesModel: true,
      model: async (below, kept) => {
        const value = kept?.value as
          | { readonly reference: ModelChoice["reference"] }
          | null
          | undefined;
        if (value == null) return await below();
        return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
      },
    },
  );
}

export interface AgentSettingsFields {
  readonly compactionModel?: RuntimeModelReference;
  readonly compactionThresholdPercent?: number;
  readonly eagerToolExecution?: boolean;
  readonly sessionTimeoutMs?: number | false;
  readonly sessionUsage?: () => SessionUsageLimitSetting | false | undefined;
  readonly modelCallsPerStep?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly workflowVm?: AgentWorkflowVmDefinition;
}

export function settingsOf(fields: AgentSettingsFields): SessionAgentSettings {
  let sessionUsage: { readonly limit: SessionUsageLimitSetting | undefined } | undefined;
  return {
    compaction: {
      model: fields.compactionModel,
      thresholdPercent: fields.compactionThresholdPercent,
    },
    eagerToolExecution: fields.eagerToolExecution,
    limits: {
      sessionTimeoutMs: fields.sessionTimeoutMs,
      get sessionUsage() {
        if (sessionUsage === undefined) {
          const limit = fields.sessionUsage?.();
          sessionUsage = { limit: limit === false ? () => false : limit };
        }
        return sessionUsage.limit;
      },
    },
    modelCallsPerStep: fields.modelCallsPerStep,
    reasoning: fields.reasoning,
    retention: fields.retention,
    workflowVm: fields.workflowVm,
  };
}

export { approvalsLayer };
