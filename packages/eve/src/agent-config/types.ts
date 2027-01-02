import type { Approval } from "#approval/definition.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import type { CompiledChannel } from "#channel/compiled-channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { RouteHandler, WebSocketRouteHandler } from "#channel/routes.js";
import type { HeadersValue } from "#client/types.js";
import type {
  SandboxEnvironment,
  SandboxEnvironmentIdentity,
  SandboxSelector,
} from "#context/sandbox-environment.js";
import type { DynamicSubagentResult } from "#definitions/authoring/agent.js";
import type {
  Channel,
  ChannelDefinition,
  ChannelRouteMethod,
  RouteContext,
} from "#definitions/authoring/channel.js";
import type { DynamicConnectionResult } from "#definitions/authoring/connections/dynamic.js";
import type { McpClientConnectionDefinition } from "#definitions/authoring/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#definitions/authoring/connections/openapi.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type { HookDefinition, StreamEventHook } from "#definitions/authoring/hook.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import type { ScheduleDefinition, ScheduleRunHandler } from "#definitions/authoring/schedule.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import type { DynamicSentinel } from "#dynamic/definition.js";
import type { MemoryDefinition } from "#memory/index.js";
import type { DefinedModel } from "#models/definition.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import type {
  AgentLimitsDefinition,
  AgentModelOptionsDefinition,
  AgentReasoningDefinition,
  AgentToolExposure,
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
  AgentWorkflowWorldDefinition,
  PublicAgentCompactionDefinition,
  PublicAgentDynamicModelDefinition,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { AgentSourceOwner } from "#shared/agent-source.js";
import type { HarnessMount } from "#shared/harness-definition.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Node } from "#shared/node.js";
import type { Optional } from "#shared/optional.js";
import type { OutboundAuthFn } from "#shared/outbound-auth.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { MarkdownSourceRef, ModuleSourceRef, SourceRef } from "#shared/source-ref.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import type { CompiledToolBehavior } from "#tools/behavior.js";
import type {
  InternalToolDefinitionWithExecuteFn,
  ToolDefinition,
  ToolModelOutput,
  ToolModelOutputContext,
} from "#tools/definition.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";
import type { WebSearchToolDefinition } from "#tools/provided/web-search.js";
import type { ToolSchema } from "#tools/schema.js";
import type { WorkflowExecuteToolDefinition } from "#tools/workflow-definition.js";
import type { WorkflowProgramOptions } from "#tools/workflow-program-input.js";
import type { LOADED_AGENT } from "./loaded-agent.js";
import type { WorkspaceRuntimeSpec } from "./workspace-spec.js";

export type { MemoryDefinition };
export type {
  CoreConnectionDescriptor,
  ResolvedConnectionDefinition,
  ResolvedConnectionEvents,
} from "#shared/resolved-connection.js";

export interface WorkspaceResourceRoot {
  readonly contentHash?: string;
  readonly logicalPath: string;
  readonly rootEntries: readonly string[];
}

export type ResolvedModuleSourceRef = Readonly<ModuleSourceRef>;

export type ResolvedScheduleDefinition = Readonly<
  SourceRef & {
    readonly cron: string;
    readonly timezone?: string;
    readonly name: string;
    readonly markdown?: string;
    readonly hasRun: boolean;
    readonly owner?: AgentSourceOwner;
    readonly run?: ScheduleRunHandler;
    readonly sourceKind: "markdown" | "module";
  } & (Omit<MarkdownSourceRef<undefined>, "definition"> | ModuleSourceRef)
>;

type ResolvedSandboxDefinitionBase = ResolvedModuleSourceRef & {
  readonly environmentExportName?: string;
  readonly providerName?: string;
  readonly revisionHash: string;
  readonly selector: SandboxSelector;
};

export type ResolvedSandboxDefinition = ResolvedSandboxDefinitionBase &
  (
    | { readonly environment: SandboxEnvironmentIdentity; readonly kind: "independent" }
    | { readonly kind: "parent" }
  );

export type ResolvedToolDefinition = Readonly<
  Omit<
    Optional<InternalToolDefinitionWithExecuteFn<unknown, unknown>, "execute">,
    "inputSchema" | "outputSchema"
  >
> &
  ResolvedModuleSourceRef & {
    readonly agentToolModels?: import("#tools/agent-models.js").AgentToolModelsConfig;
    readonly behavior?: CompiledToolBehavior;
    readonly hasModelOutputProjection?: boolean;
    readonly owner: AgentSourceOwner;
    readonly inputSchema: ToolSchema | null;
    readonly modelInputSchema?: JsonObject;
    readonly executeInput?: (input: unknown) => JsonValue;
    readonly label?: import("#tools/definition.js").InternalToolLabelDefinition | false;
    readonly outputSchema?: ToolSchema;
    readonly approval?: Approval;
    readonly toModelOutput?: (
      output: unknown,
      ctx: ToolModelOutputContext,
    ) => ToolModelOutput | Promise<ToolModelOutput>;
    readonly workflowDefinition?: object;
    readonly workflowProgram?: WorkflowProgramOptions;
  };

export interface ResolvedHookDefinition extends ResolvedModuleSourceRef {
  readonly slug: string;
  readonly events: Readonly<Record<string, StreamEventHook<SessionEvent>>>;
}

export type DynamicEvaluateFn = (ctx: never) => unknown;

export interface ResolvedDynamicSource extends Readonly<ModuleSourceRef> {
  readonly evaluate: DynamicEvaluateFn;
}

export interface ResolvedChannelDefinition extends ResolvedModuleSourceRef {
  readonly adapterKind?: string;
  readonly name: string;
  readonly method: ChannelRouteMethod;
  readonly adapter?: ChannelAdapter;
  readonly turnPolicy?: CompiledChannel["turnPolicy"];
  readonly cors?: NormalizedChannelCorsOptions;
  readonly manifest?: JsonObject;
  readonly urlPath: string;
  readonly fetch: (req: Request, ctx: RouteContext) => Promise<Response>;
  readonly receive?: CompiledChannel["receive"];
  readonly definition?: CompiledChannel;
  readonly handler?: RouteHandler;
  readonly vercelConnect?: VercelConnectMetadata;
  readonly websocket?: WebSocketRouteHandler;
}

export type ResolvedRuntimeSubagentNode = Readonly<
  ModuleSourceRef &
    Node & {
      kind: "subagent";
      name: string;
      tool?: AgentToolExposure;
    } & (
      | { description: string; dynamic?: never }
      | { description?: never; dynamic: ResolvedDynamicSubagentDefinition }
    )
>;

export type ResolvedRuntimeRemoteAgentNode = Readonly<
  ModuleSourceRef &
    Node & {
      auth?: OutboundAuthFn;
      authored?: true;
      description: string;
      forwardPrincipal?: boolean;
      headers?: HeadersValue;
      kind: "remote";
      name: string;
      path: string;
      resolveUrl?: () => string | Promise<string>;
      tool?: AgentToolExposure;
      url: string;
    }
>;

export type ResolvedRuntimeDelegationNode =
  | ResolvedRuntimeRemoteAgentNode
  | ResolvedRuntimeSubagentNode;

export type ResolvedDynamicSubagentDefinition = ResolvedDynamicSource;

export type ResolvedMemoryDefinition = Readonly<
  MemoryDefinition &
    ModuleSourceRef & {
      readonly slot: string;
      readonly offersTools?: true;
    }
>;

export interface ResolvedScheduleCollection extends Readonly<ModuleSourceRef> {
  readonly application: string;
  readonly name: string;
  readonly definition: DynamicSchedulesDefinition<unknown>;
  readonly namedScope?: {
    readonly definition: string;
    readonly name: string;
    readonly description?: string;
  };
  readonly offersTools?: true;
}

export type DynamicDefinitionKind = "connection" | "instructions" | "skill" | "tool";

export interface ResolvedDynamicDefinition<
  K extends DynamicDefinitionKind = DynamicDefinitionKind,
> extends ResolvedDynamicSource {
  readonly kind: K;
  readonly slug: string;
  readonly extensionNamespace?: string;
}

export type RuntimeChannelInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

/** Opaque handle returned by `loadAgent()` for passing a filesystem agent into `createAgent()`. */
export interface LoadedAgent {
  readonly [LOADED_AGENT]: true;
  /** Stable identifier derived from the loaded agent directory. */
  readonly id: string;
}

/** An inline agent configuration or a filesystem agent loaded with `loadAgent()`. */
export type RuntimeAgentInput = RuntimeAgentDefinition | LoadedAgent;

/** Resolves a configuration or loaded agent by root session ID. Workers may cache the result or resolve it again after a restart. */
export type AgentResolver = (sessionId: string) => RuntimeAgentInput | Promise<RuntimeAgentInput>;

export interface StaticAgentEntry {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly agentName: string;
  readonly hostMetadata: HostBuildMetadata;
}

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
  readonly workspaceSpec?: WorkspaceRuntimeSpec & {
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
