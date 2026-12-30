import type { LanguageModel } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { assembleAgentPlanLayers, type AgentPlan } from "#compiler/stack/agent-plan.js";
import type { MemoryDefinition } from "#compiler/types.js";
import { ContextContainer } from "#context/container.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import { createLogger } from "#context/logging.js";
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
import { sessionFrameOf } from "#definitions/frame.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  type HarnessLayer,
  type HydrateModelReference,
} from "#definitions/harness/stack.js";
import {
  digestOf,
  MEMOS_CAP,
  memoBytes,
  overrideDeclarationVersion,
} from "#definitions/memo-version.js";
import { openMemos } from "#definitions/memos.js";
import { namedEntries } from "#definitions/named.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import type { SearchableSource } from "#execution/catalog/directory-harness.js";
import type { StaticInstructionEntry } from "#execution/instructions/layer.js";
import type { StaticSkillEntry } from "#execution/skills/layer.js";
import { isDefinedModel, type DefinedModel } from "#models/definition.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import {
  isDynamicModelDefinition,
  type AgentLimitsDefinition,
  type AgentModelOptionsDefinition,
  type AgentReasoningDefinition,
  type AgentWorkflowRetentionDefinition,
  type AgentWorkflowVmDefinition,
  type AgentWorkflowWorldDefinition,
  type PublicAgentCompactionDefinition,
  type PublicAgentDynamicModelDefinition,
  type PublicAgentStaticModelDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { DYNAMIC_SENTINEL, isBrandedToolEntry } from "#shared/dynamic-sentinel.js";
import { toErrorMessage } from "#shared/errors.js";
import { TOOL_SLUG_PATTERN, TOOL_SLUG_RULE } from "#shared/grammar.js";
import type { Harness, HarnessMount } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import { registerStaticToolSource, type ToolDefinition } from "#tools/definition.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import {
  isWebSearchToolDefinition,
  type WebSearchToolDefinition,
} from "#tools/provided/web-search.js";
import type { WorkflowExecuteToolDefinition } from "#tools/workflow-definition.js";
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

export type InlineToolEntry =
  | ToolDefinition<any, any>
  | WebSearchToolDefinition
  | WorkflowExecuteToolDefinition<any, any>
  | DynamicSentinel<DynamicToolEntry | Readonly<Record<string, DynamicToolEntry>> | null | unknown>;

export type InlineHooksDefinition =
  | readonly HookDefinition<any>[]
  | Readonly<Record<string, HookDefinition<any>>>;

export type InlineScheduleEntry = ScheduleDefinition | DynamicSchedulesDefinition<any, any, any>;

export type InlineSubagentEntry =
  | RuntimeAgentDefinition
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface InlineExtensionSpec {
  readonly instructions?: InlineInstructionsDefinition;
  readonly tools?: Readonly<Record<string, InlineToolEntry>>;
  readonly skills?: InlineSkillsDefinition;
  readonly hooks?: InlineHooksDefinition;
  readonly connections?: InlineConnectionsDefinition;
  readonly channels?: Readonly<Record<string, RuntimeChannelInput>>;
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  readonly subagents?: Readonly<Record<string, InlineSubagentEntry>>;
}

export type InlineExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | InlineExtensionSpec;

/** Inline programmatic fields accepted on an inline agent configuration. */
export type InlineAgentFields = {
  readonly id?: string;
  readonly name?: string;
  /** Optional short description of the agent. */
  readonly description?: string;
  readonly disabledTools?: readonly string[];
  /** Optional experimental agent options (such as `harness`). */
  readonly experimental?: {
    readonly eagerToolExecution?: boolean;
    /** Optional harness mounted on this agent. */
    readonly harness?: HarnessMount;
    readonly workflow?: {
      readonly modelCallsPerStep?: number;
      readonly retention?: AgentWorkflowRetentionDefinition;
      readonly vm?: AgentWorkflowVmDefinition;
      readonly world?: AgentWorkflowWorldDefinition;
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
  /** Inline schedule definitions keyed by schedule slug. */
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  /** Inline or mounted extensions keyed by namespace. */
  readonly extensions?: Readonly<Record<string, InlineExtensionEntry>>;
  /** Inline subagent definitions keyed by subagent name. */
  readonly subagents?: Readonly<Record<string, InlineSubagentEntry>>;
  readonly workspaceSpec?: AgentPlan["workspaceSpec"] & {
    readonly sourcePaths?: readonly string[];
  };
};

/** Compaction settings supported by inline agents in `createAgent()`. */
export type RuntimeAgentCompactionDefinition = Pick<
  PublicAgentCompactionDefinition,
  "modelContextWindowTokens" | "threshold"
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
  readonly hydrateModelReference?: HydrateModelReference;
  readonly memory: readonly HarnessLayer[];
  readonly modelLayers: readonly HarnessLayer[];
  readonly parentModelLayer?: HarnessLayer;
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
  readonly staticToolsLayer?: HarnessLayer;
  readonly stepLifecycle?: StepLifecyclePort;
  readonly subagents?: Readonly<Record<string, RuntimeAgentDefinition>>;
  readonly syncStaticSkillsToSandbox?: (access: SandboxAccess) => ReadonlySet<string>;
  readonly workspaceSpec?: AgentPlan["workspaceSpec"];
}

export interface LowerAgentNodeHooks {
  readonly prepareNode: (input: {
    readonly def: RuntimeAgentDefinition;
    readonly effectiveApproval?: Approval;
    readonly effectiveSessionUsage?: InheritedSessionUsage;
    readonly hasStableIdentity: boolean;
    readonly name: string;
    readonly nodeId: string;
    readonly runtimeInstanceId: string;
  }) => PreparedAgentNode;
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

type ToolMemos = Readonly<Record<string, JsonValue>>;
const PortableToolMemosKey = new ContextKey<Readonly<Record<string, ToolMemos>>>(
  "eve.portable-tool-memos",
);
const log = createLogger("runtime.portable-tools");
const neverAborted = new AbortController().signal;

const portableToolKind = {
  is: (entry: unknown) => isBrandedToolEntry(entry) || isWebSearchToolDefinition(entry),
  made: "defineTool()",
  noun: "tool",
  pattern: TOOL_SLUG_PATTERN,
  qualifiedPattern: TOOL_SLUG_PATTERN,
  rule: TOOL_SLUG_RULE,
};

function portableNamedTools(slug: string, label: string, value: unknown) {
  if (typeof value === "object" && value !== null && !portableToolKind.is(value)) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(
        `The defineDynamic() in "${label}" must return defineTool(), a map of defineTool() values, or null.`,
      );
    }
  }
  return namedEntries({ logicalPath: label, slug }, value, portableToolKind);
}

function portableWebSearchError(agent: string, tool: string): Error {
  return new Error(
    `Agent "${agent}" uses webSearch() tool "${tool}", which requires the server runtime ("eve/experimental/agent").`,
  );
}

function portableDynamicToolLayer(input: {
  readonly name: string;
  readonly nodeId: string;
  readonly modelId: string;
  readonly reserved: ReadonlySet<string>;
  readonly toolName: string;
  readonly entry: DynamicSentinel;
}): HarnessLayer {
  const { name, nodeId, modelId, reserved, toolName, entry } = input;
  const resolve = entry[DYNAMIC_SENTINEL];
  const label = `${name}#dynamic-tool:${toolName}`;
  const scope = `tool:portable:${digestOf([nodeId, toolName])}`;
  return {
    id: scope,
    label,
    resolveTools: async (run, below) => {
      const lower = await below();
      const ctx = run.container;
      if (!(ctx instanceof ContextContainer)) return lower;
      const kept = ctx.get(PortableToolMemosKey)?.[scope];
      if (run.mode === "read" && kept === undefined) return lower;
      const frame = sessionFrameOf(ctx);
      const memos = openMemos({
        abortSignal: run.where.signal ?? neverAborted,
        kept,
        label,
        scope,
        sessionId: frame.session.id,
        ...(run.mode === "read" && {
          restoring: "cannot run a new ctx.memo while rebuilding tools outside a model step",
        }),
      });
      try {
        const value = await resolve({
          ...frame,
          getSandbox: () => {
            throw new Error(
              `Agent "${name}" called ctx.getSandbox() inside dynamic tool "${toolName}", which requires the server runtime ("eve/experimental/agent").`,
            );
          },
          memo: memos.memo,
          messages: async () => run.where.history ?? [],
          model: { id: run.model?.id ?? modelId },
        });
        memos.close();
        const snapshot = { ...memos.used() };
        const memoVersion = digestOf(snapshot);
        const entries = new Map(lower.entries);
        for (const { entry: authored, name: slug } of portableNamedTools(toolName, label, value)) {
          if (isWebSearchToolDefinition(authored)) throw portableWebSearchError(name, slug);
          if (reserved.has(slug)) {
            throw new Error(
              `Dynamic tool "${slug}" from "${label}" collides with the subagent tool "${slug}". Rename the map key.`,
            );
          }
          const tool = lowerPortableTool(slug, authored) ?? (authored as ToolDefinition<any, any>);
          const definition = coreToolDefinition(slug, tool);
          if (!entries.has(slug)) {
            entries.set(slug, {
              definition: {
                ...definition,
                version: overrideDeclarationVersion(definition.version, { memoVersion, scope }),
              },
              source: scope,
            });
          }
        }
        if (run.mode === "evaluate") {
          ctx.set(PortableToolMemosKey, (scopes) => ({ ...scopes, [scope]: snapshot }));
        }
        return entries.size === lower.entries.size
          ? lower
          : { ...lower, catalog: undefined, entries };
      } catch (error) {
        const used = memos.used();
        if (Object.keys(used).length > 0) {
          const scopes = ctx.get(PortableToolMemosKey);
          const merged = { ...scopes?.[scope], ...used };
          if (memoBytes(merged) <= MEMOS_CAP)
            ctx.set(PortableToolMemosKey, { ...scopes, [scope]: merged });
        }
        if (run.mode === "evaluate") throw new DefinitionFailedError(label, error);
        log.warn(`Dynamic tool "${label}" could not be rebuilt.`, { error: toErrorMessage(error) });
        return lower;
      } finally {
        memos.close();
      }
    },
  };
}

function prepareBrowserNode(input: {
  readonly def: RuntimeAgentDefinition;
  readonly name: string;
  readonly nodeId: string;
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
  const localSubagents: Record<string, RuntimeAgentDefinition> = {};
  const reserved = new Set<string>();
  for (const [subName, subEntry] of Object.entries(def.subagents ?? {})) {
    if (isRemoteAgentDefinition(subEntry) || isDynamicSentinel(subEntry)) {
      throw new Error(
        `Agent "${name}" uses remote or dynamic subagent "${subName}", which requires the server runtime ("eve/experimental/agent").`,
      );
    }
    localSubagents[subName] = subEntry;
    if (def.tool !== false && subEntry.tool !== false) reserved.add(subName);
  }
  if (reserved.size > 0) reserved.add(AGENT_TOOL_NAME);
  const model = toStaticModel(def.model, name);
  const modelId = typeof model === "string" ? model : model.modelId;
  const staticTools: Record<string, ToolDefinition<any, any>> = {};
  const dynamicTools: HarnessLayer[] = [];
  for (const [toolName, entry] of Object.entries(def.tools ?? {})) {
    if (isDynamicSentinel(entry)) {
      dynamicTools.push(
        portableDynamicToolLayer({
          name,
          nodeId: input.nodeId,
          modelId,
          reserved,
          toolName,
          entry,
        }),
      );
      continue;
    }
    if (isWebSearchToolDefinition(entry)) throw portableWebSearchError(name, toolName);
    const resolvedTool = lowerPortableTool(toolName, entry) ?? (entry as ToolDefinition<any, any>);
    registerStaticToolSource(toolName, entry);
    staticTools[toolName] = resolvedTool;
  }
  return {
    agentId: name,
    ...(def.disabledTools !== undefined && { disabledTools: def.disabledTools }),
    dynamicConnections: [],
    dynamicInstructions: [],
    dynamicSkills: [],
    dynamicSubagents: [],
    dynamicTools,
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
      : prepareBrowserNode({ def, name, nodeId: resolvedNodeId });

  const localSubagents = prepared.subagents ?? {};
  const willMountCoreSubagentsHarness =
    def.tool !== false && Object.values(localSubagents).some((subDef) => subDef.tool !== false);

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
      model: {
        layers: prepared.modelLayers,
        ...(prepared.parentModelLayer !== undefined && { parent: prepared.parentModelLayer }),
      },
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
      tools: {
        dynamic: prepared.dynamicTools,
        ...(prepared.staticToolsLayer !== undefined && { staticLayer: prepared.staticToolsLayer }),
      },
      workspaceSpec: prepared.workspaceSpec,
    }),
    willMountCoreSubagentsHarness ? { skipTaskTools: true } : undefined,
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
  const allPreLayers = [
    ...(prepared.preLayers ?? []),
    ...preLayers,
    ...(disabledToolsLayer !== undefined ? [disabledToolsLayer] : []),
  ];
  const allPostLayers = [...(prepared.postLayers ?? []), ...postLayers];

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
    description: inherited?.description ?? def.description,
    eagerToolExecution: def.experimental?.eagerToolExecution === true ? true : undefined,
    harness,
    hydrateModelReference: prepared.hydrateModelReference,
    id: prepared.agentId,
    instructions: prepared.staticInstructionsSystem.length
      ? prepared.staticInstructionsSystem
      : undefined,
    limits: Object.keys(limits).length > 0 ? limits : undefined,
    model:
      typeof def.model === "string" ||
      (def.model !== undefined &&
        !isDefinedModel(def.model) &&
        !isDynamicModelDefinition(def.model))
        ? (def.model as string | LanguageModel)
        : undefined,
    modelContextWindowTokens: def.modelContextWindowTokens,
    modelOptions: def.modelOptions,
    name: def.name ?? name,
    nodeId: resolvedNodeId,
    postLayers: allPostLayers.length > 0 ? allPostLayers : undefined,
    preLayers: allPreLayers.length > 0 ? allPreLayers : undefined,
    reasoning: def.reasoning,
    resolveModel: prepared.resolveModel,
    subagents: subagentEntries.length > 0 ? Object.fromEntries(subagentEntries) : undefined,
    tools:
      prepared.staticToolsLayer === undefined && Object.keys(prepared.staticTools).length > 0
        ? prepared.staticTools
        : undefined,
  });

  const result =
    inherited?.description === undefined
      ? coreInput
      : ({ ...coreInput, description: inherited.description } as CoreSubagentDefinition);
  return prepared.stepLifecycle !== undefined
    ? bindCoreAgentStepLifecycle(result, prepared.stepLifecycle)
    : result;
}

export function instructionEntriesOf(
  instructions: InlineInstructionsDefinition | undefined,
): readonly (readonly [string | undefined, InlineInstructionsEntry])[] {
  if (instructions === undefined) return [];
  if (Array.isArray(instructions)) return instructions.map((entry) => [undefined, entry] as const);
  if (
    typeof instructions === "object" &&
    instructions !== null &&
    !("content" in instructions) &&
    !isDynamicSentinel(instructions)
  ) {
    return Object.entries(instructions);
  }
  return [[undefined, instructions as InlineInstructionsEntry]];
}

export function hookListOf(
  hooks: InlineHooksDefinition | undefined,
): readonly (readonly [string, HookDefinition<any>])[] {
  if (hooks === undefined) return [];
  if (Array.isArray(hooks)) return hooks.map((hook, i) => [`hook-${i}`, hook] as const);
  return Object.entries(hooks);
}

export function skillEntriesOf(
  skills: InlineSkillsDefinition | undefined,
  prefix = "",
): readonly (readonly [string, unknown])[] {
  if (skills === undefined) return [];
  const raw: readonly (readonly [string, unknown])[] = Array.isArray(skills)
    ? skills.map((entry, i) => {
        if (isDynamicSentinel(entry)) return [`skill_${i}`, entry] as const;
        const n = (entry as NamedSkillDefinition).name;
        return [typeof n === "string" && n.length > 0 ? n : `skill-${i + 1}`, entry] as const;
      })
    : Object.entries(skills);
  return prefix === "" ? raw : raw.map(([name, entry]) => [`${prefix}${name}`, entry] as const);
}

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

function isInlineExtensionSpec(entry: InlineExtensionEntry): entry is InlineExtensionSpec {
  return (
    typeof entry === "object" &&
    entry !== null &&
    Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
    !("schema" in entry && "config" in entry)
  );
}

export function flattenAgentConfigExtensions(def: RuntimeAgentDefinition): RuntimeAgentDefinition {
  if (def.extensions === undefined || Object.keys(def.extensions).length === 0) return def;
  const { extensions, ...rest } = def;
  const instructions: Record<string, InlineInstructionsEntry> = {};
  const baseInstructions = instructionEntriesOf(def.instructions);
  baseInstructions.forEach(([slot, entry], i) => {
    instructions[slot ?? (baseInstructions.length === 1 ? "instructions" : `instructions_${i}`)] =
      entry;
  });
  const tools: Record<string, NonNullable<RuntimeAgentDefinition["tools"]>[string]> = {
    ...def.tools,
  };
  const skills: Record<string, unknown> = Object.fromEntries(skillEntriesOf(def.skills));
  const hooks: Record<string, HookDefinition<any>> = Object.fromEntries(hookListOf(def.hooks));
  const connections: Record<string, NonNullable<RuntimeAgentDefinition["connections"]>[string]> = {
    ...def.connections,
  };
  const channels: Record<string, RuntimeChannelInput> = { ...def.channels };
  const schedules: Record<string, NonNullable<RuntimeAgentDefinition["schedules"]>[string]> = {
    ...def.schedules,
  };
  const subagents: Record<string, InlineSubagentEntry> = { ...def.subagents };

  for (const [namespace, entry] of Object.entries(extensions)) {
    if (!isInlineExtensionSpec(entry)) continue;
    const prefix = `${namespace}__`;
    const extInstrs = instructionEntriesOf(entry.instructions);
    extInstrs.forEach(([slot, val], i) => {
      const k = `${prefix}${slot ?? (extInstrs.length === 1 ? "instructions" : `instructions_${i}`)}`;
      if (!(k in instructions)) instructions[k] = val;
    });
    const addPrefixed = <T>(target: Record<string, T>, src?: Readonly<Record<string, T>>) => {
      for (const [k, v] of Object.entries(src ?? {})) {
        const nk = `${prefix}${k}`;
        if (!(nk in target)) target[nk] = v;
      }
    };
    addPrefixed(tools, entry.tools);
    for (const [k, v] of skillEntriesOf(entry.skills, prefix)) {
      if (!(k in skills)) skills[k] = v;
    }
    for (const [k, v] of hookListOf(entry.hooks)) {
      const nk = `${prefix}${k}`;
      if (!(nk in hooks)) hooks[nk] = v;
    }
    addPrefixed(connections, entry.connections);
    addPrefixed(channels, entry.channels);
    addPrefixed(schedules, entry.schedules);
    addPrefixed(subagents, entry.subagents);
  }

  return {
    ...rest,
    ...(Object.keys(channels).length > 0 && { channels }),
    ...(Object.keys(connections).length > 0 && { connections }),
    ...(Object.keys(hooks).length > 0 && { hooks }),
    ...(Object.keys(instructions).length > 0 && { instructions }),
    ...(Object.keys(schedules).length > 0 && { schedules }),
    ...(Object.keys(skills).length > 0 && { skills: skills as InlineSkillsDefinition }),
    ...(Object.keys(subagents).length > 0 && { subagents }),
    ...(Object.keys(tools).length > 0 && { tools }),
  };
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
