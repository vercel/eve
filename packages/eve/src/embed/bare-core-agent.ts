import type { LanguageModel } from "ai";

import { withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { HostPorts, StepLifecyclePort } from "#context/core-host.js";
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
import {
  withAttachedStackContinuations,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  runBareCoreStep,
  type CoreStepInput,
  type CoreStepResult,
} from "#execution/core/model-call-batching.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { pendingApprovalsNote } from "#harness/hitl/approval-prompt.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession, HarnessToolMap, KernelConfig } from "#harness/types.js";
import type {
  AgentReasoningDefinition,
  EveLanguageModel,
  RuntimeModelReference,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { Harness } from "#shared/harness-definition.js";
import type { SessionCapabilities } from "#shared/session-types.js";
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

function coreAgentApprovalLayer(approval: ApprovalPolicy): HarnessLayer {
  return {
    id: "eve.agent-approval",
    label: "agent approval",
    resolveTools: async (_run, below) => {
      const lower = await below();
      const raw = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [toolName, entry.definition] as const),
      );
      const wrapped = withAgentApprovalOnEntries(raw, approval);
      const entries = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [
          toolName,
          { ...entry, definition: wrapped.get(toolName) ?? entry.definition },
        ]),
      );
      return { ...lower, agentApproval: approval, entries };
    },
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
    readonly sessionUsage?: SessionUsageLimit | false;
  };
}

export type BareCoreAgentInput = Omit<CoreAgentInput, "defaultTools" | "subagents">;

export interface CoreAgent {
  readonly actorName?: string;
  readonly agentIdentity: AgentIdentity;
  readonly cacheScope: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly harness: HarnessStack;
  readonly modelReference: RuntimeModelReference;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimit;
  readonly tools: HarnessToolMap;
}

export interface CoreAgentAssemblyDefaults {
  readonly extraTools?: (context: {
    readonly harnessProvidedToolNames: ReadonlySet<string>;
    readonly id: string;
    readonly toolMap: ReadonlyMap<string, HarnessToolDefinition>;
  }) => readonly (readonly [
    string,
    Omit<ToolDefinition<any, any>, "execute"> & {
      readonly execute?: ToolDefinition<any, any>["execute"];
    },
  ])[];
  readonly implicitHarness?: Harness;
}

export function assembleCoreAgent(
  input: BareCoreAgentInput,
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

  if (defaults?.extraTools !== undefined) {
    const harnessProvidedToolNames = new Set<string>();
    for (const layer of [
      ...userHarness.layers,
      ...(input.preLayers ?? []),
      ...(input.postLayers ?? []),
    ]) {
      if (layer.staticTools === undefined) continue;
      for (const name of layer.staticTools.keys()) harnessProvidedToolNames.add(name);
    }
    for (const [name, def] of defaults.extraTools({ harnessProvidedToolNames, id, toolMap })) {
      toolMap.set(name, coreToolDefinition(name, def));
    }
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
    approvalsLayer,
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
      ...(input.approval === undefined ? [] : [coreAgentApprovalLayer(input.approval)]),
      ...(input.preLayers ?? []),
      ...userHarness.layers,
      ...baseLayers,
      ...(input.postLayers ?? []),
    ],
    naked: userHarness.naked,
  };

  const limit = input.limits?.sessionUsage;
  const compaction = input.compaction;
  const defaultSettings: KernelConfig["defaultSettings"] =
    input.reasoning !== undefined ||
    compaction?.threshold !== undefined ||
    compaction?.model !== undefined
      ? {
          compactionModel: compaction?.model,
          reasoning: input.reasoning,
          thresholdPercent: compaction?.threshold,
        }
      : undefined;
  return {
    actorName: input.name,
    agentIdentity: {
      defaultModelId: input.model === undefined ? undefined : modelId,
      id,
      name: input.name,
      nodeId: input.nodeId,
    },
    cacheScope: id,
    defaultSettings,
    eagerToolExecution: input.eagerToolExecution === true ? true : undefined,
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

export interface BareCoreSessionOptions {
  readonly agent: BareCoreAgentInput | CoreAgent;
  readonly sessionId?: string;
  readonly capabilities?: SessionCapabilities;
  readonly continuations?: readonly ContinuationDriver[];
  readonly hostPorts?: HostPorts;
  readonly maxSteps?: number;
  readonly now?: () => number;
  readonly onEvent?: CoreStepInput["onEvent"];
}

export interface BareCoreSessionHandle {
  readonly sessionId: string;
  send(message: string, options?: { readonly abortSignal?: AbortSignal }): Promise<CoreStepResult>;
  wake(options?: { readonly abortSignal?: AbortSignal }): Promise<CoreStepResult>;
  clear(): Promise<CoreStepResult>;
  end(reason?: string): Promise<CoreStepResult>;
  history(): readonly HarnessModelMessage[];
  session(): HarnessSession;
}

export function createBareCoreSession(options: BareCoreSessionOptions): BareCoreSessionHandle {
  const { agent, sessionId: explicitId, ...stepOptions } = options;
  const core = "modelReference" in agent ? agent : createBareCoreAgent(agent);
  const sessionId = explicitId ?? `session_${crypto.randomUUID()}`;
  const now = options.now ?? Date.now;
  const continuations = withAttachedStackContinuations(options.continuations, core.harness, now);
  let current: HarnessSession = {
    compaction: {},
    continuationToken: `bare:${sessionId}`,
    history: [],
    sessionId,
  };
  let serializedContext: Record<string, unknown> | undefined;
  const step = async (extra?: Pick<CoreStepInput, "abortSignal" | "control" | "input">) => {
    const result = await runBareCoreStep({
      ...stepOptions,
      ...core,
      ...extra,
      continuations,
      now,
      serializedContext,
      session: current,
    });
    current = result.session;
    serializedContext = result.serializedContext;
    return result;
  };
  return {
    clear: () => step({ control: "clear" }),
    end: (reason) => step({ control: { kind: "end", reason } }),
    history: () => [...current.history],
    send: (message, opts) => step({ abortSignal: opts?.abortSignal, input: { message } }),
    session: () => current,
    sessionId,
    wake: (opts) => step({ abortSignal: opts?.abortSignal }),
  };
}
