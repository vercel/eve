import type { ContextReader } from "#context/key.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import { pendingApprovalsNote } from "#harness/hitl/approval-prompt.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  loadDynamicRuntimeModelDefinition,
  resolveRuntimeModelSelection,
  shouldMockAuthoredRuntimeModels,
} from "#runtime/agent/resolve-model.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  PublicAgentDynamicModelResult,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { parseJsonValue } from "#shared/json.js";
import { builtinsLayer } from "./builtins.js";
import { authoredEvaluate, dynamicSlotLayer } from "./cached-slot.js";
import { catalogLayerFor } from "./catalog.js";
import { connectionsLayer } from "./connections.js";
import {
  DynamicModelSelectionError,
  EMPTY_STACK,
  givenModel,
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type HarnessStack,
  type ModelChoice,
} from "./harness/stack.js";
import { instructionsLayer, workspaceLayer } from "./instructions.js";
import { skillsLayer } from "./skills.js";
import { authoredStaticToolsLayer, staticToolsLayer } from "./tools.js";

const EMPTY_METADATA = async (): Promise<ModelMetadata> => ({
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
});

export async function resolveEveDynamicModel(
  result: unknown,
  container: ContextReader,
): Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }> {
  const selection = await resolveRuntimeModelSelection({
    durability: "live",
    modelMetadata: compiledBundleOf(container)?.modelMetadata ?? EMPTY_METADATA,
    selection: result as PublicAgentDynamicModelResult,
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

export const parentModelLayer: HarnessLayer = {
  id: "eve.model.parent",
  label: "the model the session was given",
  resolveModel: (run, below) => {
    const reference = givenModel(run.container);
    return reference === undefined ? below() : { reference };
  },
};

export const staticModelLayer = (bundle: CompiledBundle): HarnessLayer | undefined =>
  bundle.turnAgent.model === undefined
    ? undefined
    : {
        id: "eve.model",
        label: "agent.ts#model",
        resolveModel: () => ({ reference: bundle.turnAgent.model! }),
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
        const { choice, live } = await resolveEveDynamicModel(result, evaluation.ctx);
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
    layers: [
      parentModelLayer,
      catalogLayerFor({ trackDynamicTools }),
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
      harness.naked ? authoredStaticToolsLayer : staticToolsLayer,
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
  readonly sessionTimeoutMs?: number | false;
  readonly sessionUsage?: () => SessionUsageLimit | false | undefined;
  readonly modelCallsPerStep?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export function settingsOf(fields: AgentSettingsFields): SessionAgentSettings {
  let sessionUsage: { readonly limit: SessionUsageLimit | undefined } | undefined;
  return {
    compaction: {
      model: fields.compactionModel,
      thresholdPercent: fields.compactionThresholdPercent,
    },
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
