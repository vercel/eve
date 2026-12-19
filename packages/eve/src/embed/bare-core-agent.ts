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
import { stagesOf, type Harness } from "#shared/harness-definition.js";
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
  readonly tools?: Readonly<
    Record<
      string,
      Omit<ToolDefinition<any, any>, "execute"> & {
        readonly execute?: (...args: any[]) => unknown;
      }
    >
  >;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly harness?: Harness;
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
  const {
    approval,
    compaction,
    eagerToolExecution,
    harness: inputHarness,
    instructions,
    limits,
    model,
    modelContextWindowTokens,
    name: actorName,
    nodeId,
    postLayers = [],
    preLayers = [],
    reasoning,
    resolveModel,
    tools,
  } = input;
  const id = input.id ?? actorName ?? "agent";
  const modelId =
    typeof model === "string"
      ? model
      : typeof model === "object" && model !== null && "modelId" in model
        ? String(model.modelId)
        : "custom-model";
  const modelReference: RuntimeModelReference = {
    id: modelId,
    ...(modelContextWindowTokens !== undefined && {
      contextWindowTokens: modelContextWindowTokens,
    }),
    ...(reasoning !== undefined && { reasoning }),
  };

  const toolMap = new Map<string, HarnessToolDefinition>();
  for (const [name, def] of Object.entries(tools ?? {})) {
    toolMap.set(name, coreToolDefinition(name, def));
    if (Object.isExtensible(def)) {
      Object.defineProperty(def, DEFINITION_KEY, {
        configurable: true,
        value: `tool:${JSON.stringify([name, def.description])}`,
      });
    }
  }

  const userHarness = stackOf([
    ...(inputHarness === undefined ? [] : [{ harness: inputHarness, label: id }]),
    ...(defaults?.implicitHarness === undefined
      ? []
      : [{ harness: defaults.implicitHarness, implicit: true as const, label: "eve" }]),
  ]);

  if (defaults?.applyDefaults !== undefined) {
    const harnessProvidedToolNames = new Set<string>();
    for (const layer of [...userHarness.layers, ...preLayers, ...postLayers]) {
      if (layer.staticTools === undefined) continue;
      for (const name of layer.staticTools.keys()) harnessProvidedToolNames.add(name);
    }
    defaults.applyDefaults({ harnessProvidedToolNames, id, toolMap });
  }

  const instructionList =
    instructions === undefined
      ? []
      : typeof instructions === "string"
        ? [instructions]
        : [...instructions];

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
        if (model === undefined) return below();
        return typeof model === "string"
          ? { reference: modelReference }
          : { model, reference: modelReference };
      },
    } satisfies HarnessLayer,
  ];

  let activeStages = userHarness.activeStages;
  for (const layer of [...preLayers, ...postLayers]) {
    if (layer.definition !== undefined) activeStages |= stagesOf(layer.definition);
  }
  const stack: HarnessStack = {
    activeStages,
    layers: [
      ...preLayers,
      ...(approval !== undefined && defaults?.approvalLayer !== undefined
        ? [defaults.approvalLayer(approval)]
        : []),
      ...userHarness.layers,
      ...baseLayers,
      ...postLayers,
    ],
    naked: userHarness.naked,
  };

  const limit = limits?.sessionUsage;
  const defaultSettings: KernelConfig["defaultSettings"] =
    reasoning !== undefined ||
    compaction?.threshold !== undefined ||
    compaction?.model !== undefined
      ? {
          ...(compaction?.model !== undefined && { compactionModel: compaction.model }),
          ...(reasoning !== undefined && { reasoning }),
          ...(compaction?.threshold !== undefined && {
            thresholdPercent: compaction.threshold,
          }),
        }
      : undefined;
  return {
    ...(actorName !== undefined && { actorName }),
    agentIdentity: {
      ...(model !== undefined && { defaultModelId: modelId }),
      id,
      ...(actorName !== undefined && { name: actorName }),
      ...(nodeId !== undefined && { nodeId }),
    },
    cacheScope: id,
    ...(defaultSettings !== undefined && { defaultSettings }),
    ...(eagerToolExecution === true && { eagerToolExecution: true }),
    harness: stack,
    modelReference,
    resolveModel: resolveModel ?? (async (reference) => reference.id),
    sessionUsageLimit: limit === false ? () => false : limit,
    tools: toolMap,
  };
}

export function createBareCoreAgent(input: BareCoreAgentInput): CoreAgent {
  return assembleCoreAgent(input);
}
