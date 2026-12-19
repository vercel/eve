import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { dynamicEvaluate, type DynamicModelContext } from "#dynamic/definition.js";
import { pendingApprovalsNote } from "#harness/hitl/approval-prompt.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  loadDynamicRuntimeModelDefinition,
  resolveRuntimeModelSelection,
  shouldMockAuthoredRuntimeModels,
  type RuntimeModelSelectionDefaults,
} from "#runtime/agent/resolve-model.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  PublicAgentDynamicModelResult,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { parseJsonValue } from "#shared/json.js";
import type {
  AgentToolModelResolver,
  AgentToolResolvedModelSelection,
} from "#tools/agent-models.js";
import { builtinsLayer } from "./builtins.js";
import { authoredEvaluate, cachedSlot, dynamicSlotLayer } from "#definitions/cached-slot.js";
import { catalogLayerFor, standaloneCatalogLayer } from "./catalog.js";
import { connectionsLayer } from "./connections.js";
import {
  DynamicModelSelectionError,
  EMPTY_STACK,
  givenModel,
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
  type ModelChoice,
} from "#definitions/harness/stack.js";
import { instructionsLayer, workspaceLayer } from "./instructions.js";
import { skillsLayer } from "./skills.js";
import { staticToolsLayer } from "./tools.js";

export async function resolveEveDynamicModel(
  result: PublicAgentDynamicModelResult,
  bundle: CompiledBundle,
  defaults?: RuntimeModelSelectionDefaults,
): Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }> {
  const selection = await resolveRuntimeModelSelection({
    defaults,
    durability: "live",
    modelMetadata: bundle.modelMetadata,
    selection: result,
  });
  const choice: ModelChoice =
    selection.model === undefined
      ? { reference: selection.reference }
      : { model: selection.model as ModelChoice["model"], reference: selection.reference };
  const live =
    choice.model === undefined || (!isMockModel(choice.model) && shouldMockAuthoredRuntimeModels())
      ? undefined
      : choice;
  return { choice: live ?? { reference: selection.reference }, live };
}

export const approvalsLayer: HarnessLayer = {
  id: "eve.approvals",
  label: "pending approval notes",
  resolveSystem: async (run, below) => {
    const existing = await below();
    const view = run.where.call === undefined ? undefined : run.where.step?.view?.();
    const note = view === undefined ? undefined : pendingApprovalsNote(view);
    return note === undefined
      ? existing
      : [
          ...existing,
          section("eve.approvals", note, { order: SECTION_ORDER.approvals, part: "own" }),
        ];
  },
};

const PARENT_MODEL_SLOT = {
  id: "eve.model.parent",
  label: "the model the session was given",
} as const;

export const parentModelLayer: HarnessLayer = {
  ...PARENT_MODEL_SLOT,
  resolveModel: async (run, below) => {
    if (run.where.model?.purpose === "compaction") {
      const reference = run.container.get(DynamicSubagentAgentConfigKey)?.compaction?.model;
      return reference !== undefined ? { reference } : await below();
    }
    const reference = givenModel(run.container);
    if (reference === undefined) return await below();
    if (reference.sourceModelResolver !== true) return { reference };
    return (await resolveParentModelResolver(run, reference)) ?? { reference };
  },
};

async function resolveParentModelResolver(
  run: InternalLayerRun,
  reference: RuntimeModelReference,
): Promise<ModelChoice | undefined> {
  const kept = await cachedSlot(
    run,
    PARENT_MODEL_SLOT,
    async (evaluation) => {
      const bundle = compiledBundleOf(run.container);
      if (bundle === undefined) {
        throw new DynamicModelSelectionError(
          new Error(
            `Cannot resolve agent({ models }) resolver for "${reference.id}" without a compiled agent bundle.`,
          ),
        );
      }
      const resolve = loadAgentToolModelResolver(bundle, reference);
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
        const { choice, live } = await resolveEveDynamicModel(
          result as PublicAgentDynamicModelResult,
          bundle,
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

function loadAgentToolModelResolver(
  bundle: CompiledBundle,
  reference: RuntimeModelReference,
): AgentToolModelResolver {
  const source = reference.source;
  const targetNodeId = reference.sourceNodeId ?? bundle.nodeId ?? ROOT_COMPILED_AGENT_NODE_ID;
  const matchTool = (tool: CompiledBundle["resolvedAgent"]["tools"][number]) =>
    source !== undefined &&
    tool.sourceId === source.sourceId &&
    tool.exportName === source.exportName &&
    tool.logicalPath === source.logicalPath;
  const models =
    (reference.sourceNodeId === undefined || reference.sourceNodeId === bundle.nodeId
      ? bundle.resolvedAgent.tools.find(matchTool)?.agentToolModels
      : undefined) ??
    bundle.graph?.nodesByNodeId.get(targetNodeId)?.agent.tools.find(matchTool)?.agentToolModels;
  if (models?.kind !== "resolver") {
    throw new Error(
      `The agent({ models }) resolver this session chose for "${reference.id}" is no longer a resolver function in "${source?.logicalPath ?? "the agent tool"}".`,
    );
  }
  return models.resolve;
}

export const staticModelLayer = (bundle: CompiledBundle): HarnessLayer | undefined =>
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

export async function loadDynamicModelLayer(
  bundle: CompiledBundle,
): Promise<HarnessLayer | undefined> {
  const dynamicModel = bundle.turnAgent.dynamicModel;
  if (dynamicModel === undefined) return undefined;
  const definition = await loadDynamicRuntimeModelDefinition({
    dynamicModel,
    scope: { graph: bundle.graph, nodeId: bundle.nodeId },
  });
  const choose = authoredEvaluate(dynamicEvaluate(definition));
  return dynamicSlotLayer(
    { id: "model:agent", label: `${dynamicModel.logicalPath}#model` },
    async (evaluation) => {
      const result = await choose(evaluation);
      try {
        const { choice, live } = await resolveEveDynamicModel(
          result as PublicAgentDynamicModelResult,
          bundle,
        );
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

export function dynamicCompactionModelLayer(bundle: CompiledBundle): HarnessLayer | undefined {
  const config = bundle.resolvedAgent.config;
  const definition = config?.compaction?.dynamicModel;
  if (definition === undefined) return undefined;
  const defaults = config?.compaction?.dynamicModelProviderOptions;
  const choose = authoredEvaluate(dynamicEvaluate(definition));
  const spec = {
    id: "compaction:model",
    label: `${config?.source?.logicalPath ?? "agent.ts"}#compaction.model`,
  };
  return {
    ...spec,
    async resolveModel(run, below) {
      if (run.where.model?.purpose !== "compaction" || run.mode === "read") return await below();
      const turn = run.where.model.turnModel;
      const turnLiveModel = run.where.model.turnLiveModel;
      const kept = await cachedSlot(run, spec, async (evaluation) => {
        let choice: ModelChoice;
        try {
          const result = await choose(evaluation);
          if (result == null) {
            if (turn === undefined) return { value: null };
            const gateway = defaults?.gateway;
            const turnGateway = turn.providerOptions?.gateway;
            const keepZdr =
              gateway?.zeroDataRetention === true && turnGateway?.zeroDataRetention !== true;
            const reference: RuntimeModelReference = {
              ...turn,
              ...(keepZdr && {
                providerOptions: {
                  ...turn.providerOptions,
                  gateway: { ...turnGateway, zeroDataRetention: true },
                },
              }),
              sourceField: "compaction.model",
            };
            return {
              value: null,
              live: {
                ...(turnLiveModel !== undefined && { model: turnLiveModel }),
                reference,
              },
            };
          }
          ({ choice } = await resolveEveDynamicModel(
            result as PublicAgentDynamicModelResult,
            bundle,
          ));
        } catch {
          throw new Error(
            'Could not select a compaction model. Check the authored "compaction.model" function.',
          );
        }
        if (choice.reference.credentialed === true) {
          throw new Error(
            'A dynamic "compaction.model" cannot return a defineModel value; a separate summary model cannot open a sign-in.',
          );
        }
        const selected = choice.reference.providerOptions;
        const gatewayDefaults = turn?.providerOptions?.gateway;
        const gateway = defaults?.gateway;
        const providerOptions = {
          ...defaults,
          ...selected,
          ...((gatewayDefaults !== undefined || gateway !== undefined) && {
            gateway: {
              ...gatewayDefaults,
              ...gateway,
              ...selected?.gateway,
              ...((gatewayDefaults?.zeroDataRetention === true ||
                gateway?.zeroDataRetention === true) && { zeroDataRetention: true }),
            },
          }),
        };
        const reference: RuntimeModelReference = {
          ...choice.reference,
          ...(Object.keys(providerOptions).length > 0 && { providerOptions }),
          sourceField: "compaction.model",
        };
        return {
          value: null,
          live: { ...choice, reference },
        };
      });
      return (kept?.live as ModelChoice | undefined) ?? (await below());
    },
  };
}

export interface AgentLayers {
  readonly model: readonly HarnessLayer[];
  readonly instructions: readonly HarnessLayer[];
  readonly connections: readonly HarnessLayer[];
  readonly tools: readonly HarnessLayer[];
  readonly skills: readonly HarnessLayer[];
  readonly harness?: HarnessStack;
  readonly files: {
    readonly hooks: readonly HarnessLayer[];
    readonly dynamicSubagents: readonly HarnessLayer[];
    readonly memory: readonly HarnessLayer[];
    readonly scheduleTools: readonly HarnessLayer[];
  };
}

export function buildAgentStack(contents: AgentLayers): HarnessStack {
  const { files } = contents;
  const harness = contents.harness ?? EMPTY_STACK;
  const trackDynamicTools =
    contents.tools.length > 0 ||
    files.dynamicSubagents.length > 0 ||
    files.scheduleTools.length > 0;
  return {
    activeStages: harness.activeStages,
    layers: [
      parentModelLayer,
      harness.naked ? standaloneCatalogLayer : catalogLayerFor({ trackDynamicTools }),
      ...harness.layers,
      ...(!harness.naked ? [builtinsLayer] : []),
      approvalsLayer,
      ...(!harness.naked ? [workspaceLayer] : []),
      skillsLayer,
      ...[...contents.skills].reverse(),
      connectionsLayer,
      ...[...files.scheduleTools].reverse(),
      ...[...contents.tools].reverse(),
      ...[...files.memory].reverse(),
      ...[...files.dynamicSubagents].reverse(),
      staticToolsLayer,
      ...[...contents.connections].reverse(),
      ...[...contents.instructions].reverse(),
      instructionsLayer,
      ...[...contents.model].reverse(),
      ...[...files.hooks].reverse(),
    ],
    naked: harness.naked,
  };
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
  };
}
