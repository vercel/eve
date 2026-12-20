import type { LanguageModel } from "ai";

import type { ApprovalPolicy } from "#approval/definition.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import { DynamicSubagentAgentConfigKey, type AgentIdentity } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import {
  section,
  SECTION_ORDER,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
  type ToolEntry,
} from "#definitions/harness/stack.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolMap, KernelConfig } from "#harness/types.js";
import type {
  AgentReasoningDefinition,
  EveLanguageModel,
  RuntimeModelReference,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { Harness } from "#shared/harness-definition.js";
import type { defineTool as DefineToolFn, ToolDefinition } from "#tools/definition.js";

const DEFINITION_KEY = Symbol.for("eve.definition-source-key");
const stepLifecycles = new WeakMap<CoreAgentInput, StepLifecyclePort>();

export function bindCoreAgentStepLifecycle<T extends CoreAgentInput>(
  agent: T,
  stepLifecycle: StepLifecyclePort | undefined,
): T {
  if (stepLifecycle !== undefined) stepLifecycles.set(agent, stepLifecycle);
  return agent;
}

export function coreAgentStepLifecycleOf(agent: CoreAgentInput): StepLifecyclePort | undefined {
  return stepLifecycles.get(agent);
}

export const CORE_SUBAGENT_TOOL_NAME = "agent";
export const CORE_TASK_WAIT_TOOL_NAME = "task_wait";
export const CORE_TASK_CANCEL_TOOL_NAME = "task_cancel";

export const defineTool = ((definition: ToolDefinition<unknown, unknown>) => {
  Object.assign(definition, { [TOOL_BRAND]: true });
  return definition;
}) as typeof DefineToolFn;

export type CoreModelResolver = (
  modelId: string,
) => EveLanguageModel | string | Promise<EveLanguageModel | string>;

export function composeModelResolver(
  base: KernelConfig["resolveModel"],
  resolver: CoreModelResolver | undefined,
): KernelConfig["resolveModel"] {
  if (resolver === undefined) return base;
  return async (reference) => {
    if (reference.liveModelId !== undefined || reference.credentialed === true) {
      return await base(reference);
    }
    const resolved = await resolver(reference.id);
    if (typeof resolved === "string") {
      return await base({ ...reference, id: resolved });
    }
    return resolved as Awaited<ReturnType<KernelConfig["resolveModel"]>>;
  };
}

export interface CoreSubagentDefinition extends CoreAgentInput {
  readonly description: string;
}

export interface CoreAgentInput {
  readonly id?: string;
  readonly name?: string;
  readonly nodeId?: string;
  readonly approval?: ApprovalPolicy;
  readonly model?: string | LanguageModel;
  readonly modelContextWindowTokens?: number;
  readonly defaultTools?: boolean;
  readonly instructions?: string | readonly string[];
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly harness?: Harness;
  readonly catalogLayer?: HarnessLayer;
  readonly preLayers?: readonly HarnessLayer[];
  readonly postLayers?: readonly HarnessLayer[];
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly eagerToolExecution?: boolean;
  readonly reasoning?: AgentReasoningDefinition;
  readonly compaction?: {
    readonly model?: RuntimeModelReference;
    readonly threshold?: number;
  };
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimitSetting | false;
  };
}

export type BareCoreAgentInput = Omit<CoreAgentInput, "approval" | "defaultTools" | "subagents">;

export interface CoreAgent {
  readonly actorName?: string;
  readonly agentIdentity: AgentIdentity;
  readonly cacheScope: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly harness: HarnessStack;
  readonly modelReference: RuntimeModelReference;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimitSetting;
  readonly tools: HarnessToolMap;
}

export interface CoreAgentAssemblyDefaults {
  readonly approvalLayer?: (approval: ApprovalPolicy) => HarnessLayer;
  readonly extraBaseLayers?: readonly HarnessLayer[];
  readonly applyDefaults?: (context: {
    readonly harnessProvidedToolNames: ReadonlySet<string>;
    readonly id: string;
    readonly toolMap: Map<string, HarnessToolDefinition>;
  }) => void;
  readonly implicitHarness?: Harness;
}

export function assembleCoreAgent(
  input: CoreAgentInput,
  defaults?: CoreAgentAssemblyDefaults,
): CoreAgent {
  const id = input.id ?? input.name ?? "agent";
  const modelId =
    typeof input.model === "string"
      ? input.model
      : typeof input.model === "object" && input.model !== null && "modelId" in input.model
        ? String(input.model.modelId)
        : "custom-model";
  const modelReference: RuntimeModelReference = {
    id: modelId,
    ...(input.modelContextWindowTokens !== undefined && {
      contextWindowTokens: input.modelContextWindowTokens,
    }),
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
  };

  const toolMap = new Map<string, HarnessToolDefinition>();
  for (const [name, def] of Object.entries(input.tools ?? {})) {
    toolMap.set(name, coreToolDefinition(name, def));
    if (Object.isExtensible(def)) {
      Object.defineProperty(def, DEFINITION_KEY, {
        configurable: true,
        value: `tool:${JSON.stringify([name, def.description])}`,
      });
    }
  }

  const userHarness = stackOf([
    ...(input.harness === undefined ? [] : [{ harness: input.harness, label: id }]),
    ...(defaults?.implicitHarness === undefined
      ? []
      : [{ harness: defaults.implicitHarness, implicit: true as const, label: "eve" }]),
  ]);

  if (defaults?.applyDefaults !== undefined) {
    const harnessProvidedToolNames = new Set<string>();
    for (const layer of [
      ...userHarness.layers,
      ...(input.preLayers ?? []),
      ...(input.postLayers ?? []),
    ]) {
      if (layer.staticTools === undefined) continue;
      for (const name of layer.staticTools.keys()) harnessProvidedToolNames.add(name);
    }
    defaults.applyDefaults({ harnessProvidedToolNames, id, toolMap });
  }

  const instructionList =
    input.instructions === undefined
      ? []
      : typeof input.instructions === "string"
        ? [input.instructions]
        : [...input.instructions];

  const staticEntries = new Map<string, ToolEntry>(
    [...toolMap.entries()].map(([name, definition]) => [name, { definition, source: "eve.tools" }]),
  );

  const baseLayers: HarnessLayer[] = [
    ...(defaults?.extraBaseLayers ?? []),
    {
      id: "eve.tools",
      label: "agent tools",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        for (const [name, entry] of staticEntries.entries()) {
          if (!entries.has(name)) entries.set(name, entry);
        }
        return { ...lower, entries };
      },
      staticTools: staticEntries,
    },
    ...(instructionList.length > 0
      ? [
          {
            id: "core.instructions",
            label: "core#instructions",
            resolveSystem: async (_run, below) => [
              ...(await below()),
              ...instructionList.map((text, index) =>
                section(`core.instructions.${index}`, text, {
                  order: SECTION_ORDER.instructions + index,
                }),
              ),
            ],
          } satisfies HarnessLayer,
        ]
      : []),
    {
      id: "core.model",
      label: "core#model",
      resolveModel: (run, below) => {
        if (run.where.model?.purpose === "compaction") {
          const reference = run.container.get(DynamicSubagentAgentConfigKey)?.compaction?.model;
          return reference !== undefined ? { reference } : below();
        }
        if (input.model === undefined) return below();
        return typeof input.model === "string"
          ? { reference: modelReference }
          : { model: input.model, reference: modelReference };
      },
    } satisfies HarnessLayer,
  ];

  const stack: HarnessStack = {
    activeStages: userHarness.activeStages,
    layers: [
      ...(!userHarness.naked && input.catalogLayer !== undefined ? [input.catalogLayer] : []),
      ...(input.approval !== undefined && defaults?.approvalLayer !== undefined
        ? [defaults.approvalLayer(input.approval)]
        : []),
      ...(input.preLayers ?? []),
      ...userHarness.layers,
      ...baseLayers,
      ...(input.postLayers ?? []),
    ],
    naked: userHarness.naked,
  };

  const limit = input.limits?.sessionUsage;
  const defaultSettings: KernelConfig["defaultSettings"] =
    input.reasoning !== undefined ||
    input.compaction?.threshold !== undefined ||
    input.compaction?.model !== undefined
      ? {
          ...(input.compaction?.model !== undefined && { compactionModel: input.compaction.model }),
          ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
          ...(input.compaction?.threshold !== undefined && {
            thresholdPercent: input.compaction.threshold,
          }),
        }
      : undefined;
  return {
    ...(input.name !== undefined && { actorName: input.name }),
    agentIdentity: {
      ...(input.model !== undefined && { defaultModelId: modelId }),
      id,
      ...(input.name !== undefined && { name: input.name }),
      ...(input.nodeId !== undefined && { nodeId: input.nodeId }),
    },
    cacheScope: id,
    ...(defaultSettings !== undefined && { defaultSettings }),
    ...(input.eagerToolExecution === true && { eagerToolExecution: true }),
    harness: stack,
    modelReference,
    resolveModel: input.resolveModel ?? (async (reference) => reference.id),
    sessionUsageLimit: limit === false ? () => false : limit,
    tools: toolMap,
  };
}

export function createBareCoreAgent(input: BareCoreAgentInput): CoreAgent {
  return assembleCoreAgent(input);
}
