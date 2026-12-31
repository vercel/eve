import type { LanguageModel } from "ai";

import type { Approval } from "#approval/definition.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import { DynamicSubagentAgentConfigKey, type AgentIdentity } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import {
  section,
  SECTION_ORDER,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
  type HydrateModelReference,
  type ToolEntry,
} from "#definitions/harness/stack.js";
import { HitlHandlersRequiredError } from "#execution/core/hitl-error.js";
import type { HitlExecutionHandlers } from "#execution/core/hitl-handlers.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import type { HarnessToolMap } from "#harness/types.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type {
  AgentModelOptionsDefinition,
  AgentReasoningDefinition,
  EveLanguageModel,
  RuntimeModelReference,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import {
  resolveHarnessMount,
  stagesOf,
  type Harness,
  type HarnessMount,
} from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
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
export const CORE_TASK_WAIT_TOOL_NAME = TASK_WAIT_TOOL_NAME;
export const CORE_TASK_CANCEL_TOOL_NAME = TASK_CANCEL_TOOL_NAME;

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
  readonly deferred?: boolean;
  readonly description: string;
}

export interface CoreAgentInput {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly nodeId?: string;
  readonly approval?: Approval;
  readonly model?: string | LanguageModel;
  readonly modelContextWindowTokens?: number;
  readonly modelOptions?: AgentModelOptionsDefinition;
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
  readonly harness?: HarnessMount;
  readonly preLayers?: readonly HarnessLayer[];
  readonly postLayers?: readonly HarnessLayer[];
  readonly hydrateModelReference?: HydrateModelReference;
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
  readonly approvalLayer?: (approval: Approval) => HarnessLayer;
  readonly extraBaseLayers?: readonly HarnessLayer[];
  readonly hitl?: HitlExecutionHandlers;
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
    hydrateModelReference,
    instructions,
    limits,
    model,
    modelContextWindowTokens,
    modelOptions,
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
  const modelReference: RuntimeModelReference = definedFields({
    ...modelOptions,
    contextWindowTokens: modelContextWindowTokens,
    id: modelId,
    reasoning,
  });

  const toolMap = new Map<string, HarnessToolDefinition>();
  for (const [name, def] of Object.entries(tools ?? {})) {
    toolMap.set(name, coreToolDefinition(name, def));
    if (Object.isExtensible(def) && !(DEFINITION_KEY in def)) {
      Object.defineProperty(def, DEFINITION_KEY, {
        configurable: true,
        value: `tool:${JSON.stringify([name, def.description])}`,
      });
    }
  }

  const { harness: mountedHarness, replaceDefaults } = resolveHarnessMount(inputHarness);
  const userHarness = stackOf(
    [
      ...(mountedHarness !== undefined ? [{ harness: mountedHarness, label: id }] : []),
      ...(defaults?.implicitHarness
        ? [{ harness: defaults.implicitHarness, implicit: true as const, label: "eve" }]
        : []),
    ],
    undefined,
    { replaceDefaults },
  );

  const instructionList =
    instructions === undefined
      ? []
      : typeof instructions === "string"
        ? [instructions]
        : [...instructions];

  const staticEntries = new Map<string, ToolEntry>(
    [...toolMap].map(([name, definition]) => [name, { definition, source: "eve.tools" }]),
  );

  const baseLayers: HarnessLayer[] = [
    {
      id: "eve.tools",
      label: "agent tools",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        for (const [name, entry] of staticEntries) entries.set(name, entry);
        return { ...lower, entries };
      },
      staticTools: staticEntries,
    },
    ...(defaults?.extraBaseLayers ?? []),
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
      resolveModel: async (run, below) => {
        if (run.where.model?.purpose === "compaction") {
          const dynamicCompaction = run.container.get(DynamicSubagentAgentConfigKey)?.compaction
            ?.model;
          if (dynamicCompaction !== undefined) return { reference: dynamicCompaction };
          return (
            (await below()) ??
            (compaction?.model !== undefined ? { reference: compaction.model } : undefined)
          );
        }
        const lower = await below();
        if (lower !== undefined) return lower;
        return model === undefined
          ? undefined
          : typeof model === "string"
            ? { reference: modelReference }
            : { model, reference: modelReference };
      },
    } satisfies HarnessLayer,
  ];

  let activeStages = userHarness.activeStages;
  for (const layer of [...preLayers, ...(defaults?.extraBaseLayers ?? []), ...postLayers]) {
    if (layer.definition) activeStages |= stagesOf(layer.definition);
  }
  const stack: HarnessStack = {
    activeStages,
    ...(defaults?.hitl !== undefined && { hitl: defaults.hitl }),
    ...(hydrateModelReference !== undefined && { hydrateModelReference }),
    layers: [
      ...preLayers,
      ...(approval && defaults?.approvalLayer ? [defaults.approvalLayer(approval)] : []),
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
      ? definedFields({
          compactionModel: compaction?.model,
          reasoning,
          thresholdPercent: compaction?.threshold,
        })
      : undefined;
  return definedFields<CoreAgent>({
    actorName,
    agentIdentity: definedFields({
      defaultModelId: model !== undefined ? modelId : undefined,
      id,
      name: actorName,
      nodeId,
    }),
    cacheScope: id,
    defaultSettings,
    eagerToolExecution: eagerToolExecution === true ? true : undefined,
    harness: stack,
    modelReference,
    resolveModel: resolveModel ?? (async (reference) => reference.id),
    sessionUsageLimit: limit === false ? () => false : limit,
    tools: toolMap,
  });
}

export function createBareCoreAgent(input: BareCoreAgentInput): CoreAgent {
  if ((input as { readonly approval?: unknown }).approval !== undefined) {
    throw new HitlHandlersRequiredError("agent approval policy");
  }
  for (const [name, def] of Object.entries(input.tools ?? {})) {
    if (def.approval !== undefined) {
      throw new HitlHandlersRequiredError(`approval on tool "${name}"`);
    }
  }
  return assembleCoreAgent(input);
}
