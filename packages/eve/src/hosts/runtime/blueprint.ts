import type { LanguageModel } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { assembleAgentPlanLayers, type AgentPlan } from "#compiler/stack/agent-plan.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type { DynamicSubagentResult } from "#definitions/authoring/agent.js";
import type { DynamicConnectionResult } from "#definitions/authoring/connections/dynamic.js";
import type { McpClientConnectionDefinition } from "#definitions/authoring/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#definitions/authoring/connections/openapi.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type { HookDefinition } from "#definitions/authoring/hook.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import type { ScheduleDefinition } from "#definitions/authoring/schedule.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import type { SearchableSource } from "#execution/catalog/directory-harness.js";
import type { StaticInstructionEntry } from "#execution/instructions/layer.js";
import type { StaticSkillEntry } from "#execution/skills/layer.js";
import type { MemoryDefinition } from "#compiler/types.js";
import { isDefinedModel, type DefinedModel } from "#models/definition.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import {
  isDynamicModelDefinition,
  type AgentLimitsDefinition,
  type AgentModelOptionsDefinition,
  type AgentReasoningDefinition,
  type AgentWorkflowRetentionDefinition,
  type PublicAgentCompactionDefinition,
  type PublicAgentDynamicModelDefinition,
  type PublicAgentStaticModelDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { Harness, HarnessMount } from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";
import type { WorkflowExecuteToolDefinition } from "#tools/workflow-definition.js";
import {
  isWebSearchToolDefinition,
  type WebSearchToolDefinition,
} from "#tools/provided/web-search.js";
import { unwrapAgent } from "./internal.js";
import type { RuntimeAgentInput, RuntimeChannelInput } from "./types.js";

/** Inline sandbox configuration accepted by `createAgent()`. */
export type InlineSandboxDefinition =
  | SandboxEnvironment<any, any>
  | {
      readonly environment: SandboxEnvironment<any, any>;
      /** Optional explicit revision key for deterministic template caching when the environment uses `prepare`. */
      readonly revision?: string;
      readonly select?: SandboxSelector;
    }
  | SandboxSelector;

/** Inline memory configuration accepted by `createAgent()`. */
export type InlineMemoryDefinition =
  | MemoryDefinition
  | readonly MemoryDefinition[]
  | Readonly<Record<string, MemoryDefinition>>;

/** Single inline skill entry accepted by `createAgent()`. */
export type InlineSkillEntry =
  | NamedSkillDefinition
  | SkillDefinition
  | DynamicSentinel<DynamicSkillResult>;

/** Inline skills configuration accepted by `createAgent()`. */
export type InlineSkillsDefinition =
  | readonly InlineSkillEntry[]
  | Readonly<Record<string, SkillDefinition | DynamicSentinel<DynamicSkillResult>>>;

/** Single inline instructions entry accepted by `createAgent()`. */
export type InlineInstructionsEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult | string | null>;

/** Inline instructions configuration accepted by `createAgent()`. */
export type InlineInstructionsDefinition =
  | InlineInstructionsEntry
  | readonly InlineInstructionsEntry[]
  | Readonly<Record<string, InlineInstructionsEntry>>;

/** Single inline connection entry accepted by `createAgent()`. */
export type InlineConnectionEntry =
  | McpClientConnectionDefinition
  | OpenAPIConnectionDefinition
  | DynamicSentinel<DynamicConnectionResult>;

/** Inline connections map accepted by `createAgent()`. */
export type InlineConnectionsDefinition = Readonly<Record<string, InlineConnectionEntry>>;

/** Single inline tool entry accepted by `createAgent()`. */
export type InlineToolEntry =
  | ToolDefinition<any, any>
  | WebSearchToolDefinition
  | WorkflowExecuteToolDefinition<any, any>
  | DynamicSentinel<DynamicToolEntry | Readonly<Record<string, DynamicToolEntry>> | null | unknown>;

/** Inline hooks configuration accepted by `createAgent()`. */
export type InlineHooksDefinition =
  | readonly HookDefinition<any>[]
  | Readonly<Record<string, HookDefinition<any>>>;

/** Single inline schedule entry accepted by `createAgent()`. */
export type InlineScheduleEntry = ScheduleDefinition | DynamicSchedulesDefinition<any, any, any>;

/** Single inline subagent entry accepted by `createAgent()`. */
export type InlineSubagentEntry =
  | RuntimeAgentDefinition
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

/** Inline extension specification accepted by `createAgent()`. */
export interface InlineExtensionSpec {
  /** Extension instructions appended to the mounting agent. */
  readonly instructions?: InlineInstructionsDefinition;
  /** Extension tools mounted under `<namespace>__<name>`. */
  readonly tools?: Readonly<Record<string, InlineToolEntry>>;
  /** Extension skills mounted on the agent. */
  readonly skills?: InlineSkillsDefinition;
  /** Extension lifecycle hooks mounted on the agent. */
  readonly hooks?: InlineHooksDefinition;
  /** Extension connections mounted under `<namespace>__<name>`. */
  readonly connections?: InlineConnectionsDefinition;
  /** Extension channels mounted on the agent. */
  readonly channels?: Readonly<Record<string, RuntimeChannelInput>>;
  /** Extension schedules mounted on the agent. */
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  /** Extension subagents mounted under `<namespace>__<name>`. */
  readonly subagents?: Readonly<Record<string, InlineSubagentEntry>>;
}

/** Single inline extension entry accepted by `createAgent()`. */
export type InlineExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | InlineExtensionSpec;

/** Inline programmatic fields accepted on an inline agent configuration. */
export type InlineAgentFields = {
  /** Optional stable identifier for the agent. */
  readonly id?: string;
  /** Optional agent name used for schedule queues, traces, and logs. */
  readonly name?: string;
  /** Optional description for the agent. */
  readonly description?: string;
  /** Optional list of default or authored tool names disabled on this agent. */
  readonly disabledTools?: readonly string[];
  /** Optional experimental agent options (such as `harness`, `eagerToolExecution`, and `workflow`). */
  readonly experimental?: {
    /** Execute non-approval tools eagerly while the model streams tool calls. */
    readonly eagerToolExecution?: boolean;
    /** Optional harness mounted on this agent. */
    readonly harness?: HarnessMount;
    /** Optional workflow runtime settings. */
    readonly workflow?: {
      readonly modelCallsPerStep?: number;
      readonly retention?: AgentWorkflowRetentionDefinition;
      readonly vm?: import("#shared/agent-definition.js").AgentWorkflowVmDefinition;
      readonly world?: import("#shared/agent-definition.js").AgentWorkflowWorldDefinition;
    };
  };
  /** Optional harness mounted on this agent. */
  readonly harness?: HarnessMount;
  /** Inline static or dynamic instructions for programmatic runtimes. */
  readonly instructions?: InlineInstructionsDefinition;
  /** Inline tool map keyed by tool name. */
  readonly tools?: Readonly<Record<string, InlineToolEntry>>;
  /** Inline sandbox environment or selector. */
  readonly sandbox?: InlineSandboxDefinition;
  /** Inline memory definition(s). */
  readonly memory?: InlineMemoryDefinition;
  /** Inline static or dynamic skills. */
  readonly skills?: InlineSkillsDefinition;
  /** Inline lifecycle hook definitions. */
  readonly hooks?: InlineHooksDefinition;
  /** Inline MCP or OpenAPI connection definitions keyed by connection name. */
  readonly connections?: InlineConnectionsDefinition;
  /** Inline channel definitions keyed by channel name. */
  readonly channels?: Readonly<Record<string, RuntimeChannelInput>>;
  /** Inline static schedule or dynamic schedule collection definitions keyed by schedule name. */
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  /** Inline or mounted extensions keyed by namespace. */
  readonly extensions?: Readonly<Record<string, InlineExtensionEntry>>;
  /** Inline static, remote, or dynamic subagent definitions keyed by subagent name. */
  readonly subagents?: Readonly<Record<string, InlineSubagentEntry>>;
  /** Optional workspace specification describing files seeded into the sandbox. */
  readonly workspaceSpec?: AgentPlan["workspaceSpec"];
};

/** Compaction settings supported by inline agents in `createAgent()`. */
export type RuntimeAgentCompactionDefinition = Pick<
  PublicAgentCompactionDefinition,
  "threshold"
> & {
  /** Optional dedicated compaction model override. */
  readonly model?: PublicAgentStaticModelDefinition | DefinedModel;
};

type RuntimeAgentModelFields =
  | {
      /** Language model used for agent turns. */
      readonly model: PublicAgentStaticModelDefinition;
      /** Optional context-window override for the static model. */
      readonly modelContextWindowTokens?: number;
      /** Provider and prompt-cache options for the static model. */
      readonly modelOptions?: AgentModelOptionsDefinition;
    }
  | {
      /** A model with its own `auth`; see `defineModel` in `eve/models`. */
      readonly model: DefinedModel;
      /** Optional context-window override for a model `id` outside the AI Gateway catalog. */
      readonly modelContextWindowTokens?: number;
      /** Provider and prompt-cache options for the defined model. */
      readonly modelOptions?: AgentModelOptionsDefinition;
    }
  | {
      /**
       * The model chosen per session. `render` returns the model with its context window,
       * options, and reasoning, so those fields don't sit beside it.
       */
      readonly model: PublicAgentDynamicModelDefinition;
      readonly modelContextWindowTokens?: never;
      readonly modelOptions?: never;
    };

/**
 * Inline agent configuration accepted by `createAgent()`, combining supported agent settings
 * (`model`, `approval`, `compaction`, `defaultTools`, `limits`, `reasoning`, `tool`) with inline
 * programmatic fields (`instructions`, `tools`, `subagents`, `sandbox`, `memory`, `skills`,
 * `hooks`, `connections`, `channels`, `schedules`, and `extensions`).
 */
export type RuntimeAgentDefinition = {
  /** Agent-wide approval policy layered over tool and subagent approvals. */
  readonly approval?: Approval;
  /** Conversation compaction threshold and model overrides. */
  readonly compaction?: RuntimeAgentCompactionDefinition;
  /** Whether eve automatically adds its optional default tools. Defaults to `true`. */
  readonly defaultTools?: boolean;
  /** Framework-owned runtime limits for this agent's runs. */
  readonly limits?: AgentLimitsDefinition;
  /** Provider-agnostic reasoning effort for the agent's turn model calls. */
  readonly reasoning?: AgentReasoningDefinition;
  /** Whether to expose this agent (or its subagent tool) to the model. Defaults to `true`. */
  readonly tool?: boolean | "deferred";
} & InlineAgentFields &
  RuntimeAgentModelFields;

export type InheritedSessionUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

export interface PreparedAgentNode {
  readonly agentId: string;
  readonly capabilityHarnesses?: readonly Harness[];
  readonly channels?: readonly CatalogChannel[];
  readonly compactionModel?: RuntimeModelReference;
  readonly connectionsLayer?: HarnessLayer;
  readonly disabledTools?: readonly string[];
  readonly dynamicConnections: readonly HarnessLayer[];
  readonly dynamicInstructions: readonly HarnessLayer[];
  readonly dynamicSkills: readonly HarnessLayer[];
  readonly dynamicSubagents: readonly HarnessLayer[];
  readonly dynamicTools: readonly HarnessLayer[];
  readonly hasConnections: boolean;
  readonly hooks: readonly HarnessLayer[];
  readonly memory: readonly HarnessLayer[];
  readonly modelLayers: readonly HarnessLayer[];
  readonly postLayers?: readonly HarnessLayer[];
  readonly preLayers?: readonly HarnessLayer[];
  readonly resolveModel?: CoreAgentInput["resolveModel"];
  readonly sandboxProvider?: string;
  readonly schedules: readonly HarnessLayer[];
  readonly searchSources?: readonly SearchableSource[];
  readonly staticInstructionsSystem: readonly string[];
  readonly staticInstructionsUser: readonly StaticInstructionEntry[];
  readonly staticSkills: readonly StaticSkillEntry[];
  readonly staticTools: Readonly<Record<string, ToolDefinition<any, any>>>;
  readonly stepLifecycle?: StepLifecyclePort;
  readonly subagents?: Readonly<Record<string, RuntimeAgentDefinition>>;
  readonly syncStaticSkillsToSandbox?: (access: SandboxAccess) => ReadonlySet<string>;
  readonly workspaceSpec?: AgentPlan["workspaceSpec"];
}

export interface LowerAgentNodeHooks {
  readonly onLowered?: (input: CoreAgentInput) => void;
  readonly prepareNode: (input: {
    readonly def: RuntimeAgentDefinition;
    readonly effectiveApproval?: Approval;
    readonly effectiveSessionUsage?: InheritedSessionUsage;
    readonly hasStableIdentity: boolean;
    readonly name: string;
    readonly nodeId: string;
    readonly runtimeInstanceId: string;
  }) => PreparedAgentNode;
  readonly wrapSubagents?: (
    subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  ) => readonly HarnessLayer[];
}

function toStaticModel(
  model: RuntimeAgentDefinition["model"],
  label: string,
): string | LanguageModel {
  if (isDynamicModelDefinition(model)) {
    throw new Error(
      `Agent "${label}" uses a dynamic model (defineDynamic/auto), which requires loadAgent() or a static model string / EveLanguageModel in createAgent().`,
    );
  }
  if (isDefinedModel(model)) {
    throw new Error(
      `Agent "${label}" uses defineModel() with connection auth, which requires a static model string or EveLanguageModel in createAgent().`,
    );
  }
  return model as string | LanguageModel;
}

function toBrowserStaticInstructions(
  instructions: RuntimeAgentDefinition["instructions"],
  label: string,
): {
  readonly staticSystem: readonly string[];
  readonly staticUser: readonly StaticInstructionEntry[];
} {
  if (instructions === undefined) return { staticSystem: [], staticUser: [] };
  const entries = Array.isArray(instructions)
    ? instructions
    : typeof instructions === "object" &&
        instructions !== null &&
        !("content" in instructions) &&
        !isDynamicSentinel(instructions)
      ? Object.values(instructions)
      : [instructions];
  const staticSystem: string[] = [];
  const staticUser: StaticInstructionEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (typeof entry === "string") {
      staticSystem.push(entry);
      continue;
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly content?: unknown }).content === "string"
    ) {
      const def = entry as { readonly content: string; readonly role?: string };
      if (def.role === "user")
        staticUser.push({ content: def.content, name: `inline_${i}`, role: "user" });
      else staticSystem.push(def.content);
      continue;
    }
    throw new Error(
      `Agent "${label}" uses dynamic instructions, which require the server runtime ("eve/experimental/agent").`,
    );
  }
  return { staticSystem, staticUser };
}

function prepareBrowserNode(input: {
  readonly def: RuntimeAgentDefinition;
  readonly name: string;
}): PreparedAgentNode {
  const { def, name } = input;
  const serverOnly = (
    [
      "sandbox",
      "memory",
      "skills",
      "hooks",
      "connections",
      "channels",
      "schedules",
      "extensions",
    ] as const
  ).filter((field) => def[field] !== undefined);
  if (serverOnly.length > 0) {
    throw new Error(
      `Agent "${name}" uses inline ${serverOnly.join(", ")}, which require the server runtime ("eve/experimental/agent").`,
    );
  }
  const { staticSystem, staticUser } = toBrowserStaticInstructions(def.instructions, name);
  const staticTools: Record<string, ToolDefinition<any, any>> = {};
  for (const [toolName, entry] of Object.entries(def.tools ?? {})) {
    if (isDynamicSentinel(entry)) {
      throw new Error(
        `Agent "${name}" uses dynamic tool "${toolName}", which requires the server runtime ("eve/experimental/agent").`,
      );
    }
    if (isWebSearchToolDefinition(entry)) {
      throw new Error(
        `Agent "${name}" uses webSearch() tool "${toolName}", which requires the server runtime ("eve/experimental/agent").`,
      );
    }
    staticTools[toolName] =
      lowerPortableTool(toolName, entry) ?? (entry as ToolDefinition<any, any>);
  }
  const localSubagents: Record<string, RuntimeAgentDefinition> = {};
  for (const [subName, subEntry] of Object.entries(def.subagents ?? {})) {
    if (isRemoteAgentDefinition(subEntry) || isDynamicSentinel(subEntry)) {
      throw new Error(
        `Agent "${name}" uses remote or dynamic subagent "${subName}", which requires the server runtime ("eve/experimental/agent").`,
      );
    }
    localSubagents[subName] = subEntry;
  }
  toStaticModel(def.model, name);
  return {
    agentId: name,
    ...(def.disabledTools !== undefined && { disabledTools: def.disabledTools }),
    dynamicConnections: [],
    dynamicInstructions: [],
    dynamicSkills: [],
    dynamicSubagents: [],
    dynamicTools: [],
    hasConnections: false,
    hooks: [],
    memory: [],
    modelLayers: [],
    schedules: [],
    staticInstructionsSystem: staticSystem,
    staticInstructionsUser: staticUser,
    staticSkills: [],
    staticTools,
    ...(Object.keys(localSubagents).length > 0 && { subagents: localSubagents }),
  };
}

export function lowerAgentConfigNode(
  def: RuntimeAgentDefinition,
  name: string,
  hooks?: LowerAgentNodeHooks,
  inherited?: {
    readonly approval?: Approval;
    readonly description?: string;
    readonly hasStableIdentity: boolean;
    readonly nodeId: string;
    readonly runtimeInstanceId: string;
    readonly sessionUsage?: InheritedSessionUsage;
  },
): CoreAgentInput | CoreSubagentDefinition {
  if (def.harness !== undefined && def.experimental?.harness !== undefined) {
    throw new Error(
      `Agent "${name}" cannot set both "harness" and "experimental.harness". Pass only one.`,
    );
  }
  const effectiveApproval = combineApproval(inherited?.approval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inherited?.sessionUsage;
  const resolvedNodeId = inherited?.nodeId ?? `inline:${name}`;
  const runtimeInstanceId = inherited?.runtimeInstanceId ?? crypto.randomUUID();
  const hasStableIdentity =
    inherited?.hasStableIdentity ?? (def.name !== undefined || name !== "agent");
  const prepared =
    hooks !== undefined
      ? hooks.prepareNode({
          def,
          effectiveApproval,
          effectiveSessionUsage,
          hasStableIdentity,
          name,
          nodeId: resolvedNodeId,
          runtimeInstanceId,
        })
      : prepareBrowserNode({ def, name });

  const localSubagents = prepared.subagents ?? {};
  const hasLocalSubagents =
    def.tool !== false && Object.values(localSubagents).some((subDef) => subDef.tool !== false);
  const hasAnySubagents = hasLocalSubagents || prepared.dynamicSubagents.length > 0;

  const { harness, postLayers, preLayers } = assembleAgentPlanLayers(
    definedFields<AgentPlan>({
      agentApproval: effectiveApproval,
      capabilityHarnesses: prepared.capabilityHarnesses,
      channels: prepared.channels,
      connections: definedFields({
        dynamic: prepared.dynamicConnections,
        hasAny: prepared.hasConnections,
        layer: prepared.connectionsLayer,
      }),
      harness: def.harness ?? def.experimental?.harness,
      hooks: prepared.hooks,
      id: name,
      instructions: definedFields({
        dynamic: prepared.dynamicInstructions,
        static: prepared.staticInstructionsUser.length
          ? prepared.staticInstructionsUser
          : undefined,
      }),
      memory: prepared.memory,
      model: { layers: prepared.modelLayers },
      nodeId: resolvedNodeId,
      sandboxProvider: prepared.sandboxProvider,
      schedules: prepared.schedules,
      searchSources: prepared.searchSources,
      skills: prepared.staticSkills.length
        ? definedFields({
            dynamic: prepared.dynamicSkills,
            static: prepared.staticSkills,
            syncStaticToSandbox: prepared.syncStaticSkillsToSandbox,
          })
        : { dynamic: prepared.dynamicSkills },
      subagents: prepared.dynamicSubagents,
      tools: { dynamic: prepared.dynamicTools },
      workspaceSpec: prepared.workspaceSpec,
    }),
    hasAnySubagents ? { skipTaskTools: true } : undefined,
  );

  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  if (def.tool !== false) {
    for (const [subName, subDef] of Object.entries(localSubagents)) {
      if (subDef.tool === false) continue;
      const deferred = (subDef as { readonly tool?: unknown }).tool === "deferred";
      const loweredSubagent = lowerAgentConfigNode(subDef, subName, hooks, {
        approval: effectiveApproval,
        description: subDef.description ?? `Subagent ${subName}.`,
        hasStableIdentity,
        nodeId: `${resolvedNodeId}/subagent:${subName}`,
        runtimeInstanceId,
        sessionUsage: effectiveSessionUsage,
      }) as CoreSubagentDefinition;
      subagentEntries.push([
        subName,
        deferred ? Object.assign(loweredSubagent, { deferred: true as const }) : loweredSubagent,
      ]);
    }
  }

  const disabledSet =
    prepared.disabledTools !== undefined && prepared.disabledTools.length > 0
      ? new Set(prepared.disabledTools)
      : undefined;
  const disabledToolsLayer: HarnessLayer | undefined =
    disabledSet === undefined
      ? undefined
      : {
          id: "eve.compiled-disabled-tools",
          label: "compiled-disabled-tools",
          resolveTools: async (_run, below) => {
            const lower = await below();
            const entries = new Map(
              [...lower.entries].filter(([toolName]) => !disabledSet.has(toolName)),
            );
            return entries.size === lower.entries.size
              ? lower
              : { ...lower, catalog: undefined, entries };
          },
        };
  const wrappedSubagentLayers: readonly HarnessLayer[] =
    hooks?.wrapSubagents !== undefined && subagentEntries.length > 0
      ? hooks.wrapSubagents(Object.fromEntries(subagentEntries))
      : [];
  const allPreLayers = [
    ...(prepared.preLayers ?? []),
    ...preLayers,
    ...(disabledToolsLayer !== undefined ? [disabledToolsLayer] : []),
  ];
  const allPostLayers = [...wrappedSubagentLayers, ...(prepared.postLayers ?? []), ...postLayers];

  const limits = definedFields({
    sessionTimeoutMs: def.limits?.sessionTimeoutMs,
    sessionUsage: effectiveSessionUsage,
  });
  const compaction = definedFields({
    model: prepared.compactionModel,
    threshold: def.compaction?.threshold,
  });

  const coreInput = definedFields<CoreAgentInput>({
    approval: effectiveApproval,
    compaction: Object.keys(compaction).length > 0 ? compaction : undefined,
    defaultTools: def.defaultTools,
    eagerToolExecution: def.experimental?.eagerToolExecution === true ? true : undefined,
    harness,
    id: prepared.agentId,
    instructions: prepared.staticInstructionsSystem.length
      ? prepared.staticInstructionsSystem
      : undefined,
    limits: Object.keys(limits).length > 0 ? limits : undefined,
    model: prepared.modelLayers.length ? undefined : (def.model as string | LanguageModel),
    modelContextWindowTokens: def.modelContextWindowTokens,
    modelOptions: def.modelOptions,
    name: def.name ?? name,
    nodeId: resolvedNodeId,
    postLayers: allPostLayers.length > 0 ? allPostLayers : undefined,
    preLayers: allPreLayers.length > 0 ? allPreLayers : undefined,
    reasoning: def.reasoning,
    resolveModel: prepared.resolveModel,
    subagents:
      wrappedSubagentLayers.length === 0 && subagentEntries.length > 0
        ? Object.fromEntries(subagentEntries)
        : undefined,
    tools: Object.keys(prepared.staticTools).length > 0 ? prepared.staticTools : undefined,
  });

  const result =
    inherited?.description === undefined
      ? coreInput
      : ({ ...coreInput, description: inherited.description } as CoreSubagentDefinition);
  const bound =
    prepared.stepLifecycle !== undefined
      ? bindCoreAgentStepLifecycle(result, prepared.stepLifecycle)
      : result;
  hooks?.onLowered?.(bound);
  return bound;
}

export function toCoreAgentInput(
  agent: RuntimeAgentInput,
  name = "agent",
  inheritedApproval?: Approval,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreAgentInput {
  const resolved = unwrapAgent(agent);
  if (!("model" in resolved)) {
    throw new Error(
      `Loaded agent "${resolved.id}" requires the server runtime ("eve/experimental/agent").`,
    );
  }
  return lowerAgentConfigNode(
    resolved,
    resolved.name ?? name,
    undefined,
    inheritedApproval !== undefined || inheritedSessionUsage !== undefined
      ? {
          approval: inheritedApproval,
          hasStableIdentity: resolved.name !== undefined || name !== "agent",
          nodeId: `inline:${resolved.name ?? name}`,
          runtimeInstanceId: crypto.randomUUID(),
          sessionUsage: inheritedSessionUsage,
        }
      : undefined,
  );
}
