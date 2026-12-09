import type { ConnectionEvents } from "#definitions/authoring/connections/events.js";
import type { ConnectionEventsBackend } from "#shared/connection-events.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import type { CompiledChannel } from "#channel/compiled-channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { HeadersValue } from "#client/types.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import type { ChannelRouteMethod, RouteContext } from "#definitions/authoring/channel.js";
import type { RouteHandler, WebSocketRouteHandler } from "#channel/routes.js";
import type { OutboundAuthFn } from "#shared/outbound-auth.js";
import type { StreamEventHook } from "#definitions/authoring/hook.js";
import type { ScheduleRunHandler } from "#definitions/authoring/schedule.js";
import type { ApprovalPolicy, Approval } from "#approval/definition.js";
import type { ToolModelOutput, ToolModelOutputContext } from "#tools/definition.js";
import type { WorkflowProgramOptions } from "#tools/workflow-program-input.js";
import type { ConnectionToolCallDefinition } from "#definitions/authoring/connections/tool-call.js";
import type {
  AuthorizationDefinition,
  ConnectionAuthResolver,
  ConnectionProtocol,
  HeadersDefinition,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import type { OpenAPISpecSource } from "#definitions/authoring/connections/openapi.js";
import type { WorkspaceRuntimeSpec } from "#runtime/workspace/types.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Optional } from "#shared/optional.js";
import type { Node } from "#shared/node.js";
import type {
  SourceRef,
  ModuleSourceRef,
  SkillPackageSourceRef,
  MarkdownSourceRef,
} from "#shared/source-ref.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type {
  AgentBuildDefinition,
  AgentExperimentalDefinition,
  AgentLimitsDefinition,
  InternalAgentDefinition,
  AgentToolExposure,
  ModelRouting,
} from "#shared/agent-definition.js";
import type {
  RuntimeDynamicModelReference,
  RuntimeModelReference,
} from "#runtime/agent/bootstrap.js";
import type { InternalToolDefinitionWithExecuteFn } from "#tools/definition.js";
import type { CompiledToolBehavior } from "#tools/behavior.js";
import type { SandboxEnvironmentIdentity, SandboxSelector } from "#context/sandbox-environment.js";
import type { ToolSchema } from "#tools/schema.js";
import type { AgentSourceOwner } from "#compiler/source-graph.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import type { MemoryDefinition } from "#memory/index.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";

export interface WorkspaceResourceRoot {
  readonly contentHash?: string;
  readonly logicalPath: string;
  readonly rootEntries: readonly string[];
}

export type ResolvedModuleSourceRef = Readonly<ModuleSourceRef>;

export type ResolvedInstructionsDefinition = Readonly<
  SourceRef & {
    content: string;
    name: string;
    owner: AgentSourceOwner;
    role: "system" | "user";
  } & (Omit<MarkdownSourceRef<undefined>, "definition"> | ModuleSourceRef)
>;

export type ResolvedSkillDefinition = Readonly<
  NamedSkillDefinition &
    (Omit<MarkdownSourceRef<undefined>, "definition"> | ModuleSourceRef | SkillPackageSourceRef) & {
      metadata?: Readonly<Record<string, string>>;
      owner?: AgentSourceOwner;
    }
>;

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

export interface ResolvedConnectionEvents {
  readonly callbacks: ConnectionEvents;
  readonly authorization: Readonly<AuthorizationDefinition>;
  readonly connector: string;
  readonly backend: ConnectionEventsBackend;
}

export interface ResolvedConnectionDefinition extends ResolvedModuleSourceRef {
  readonly experimental_events?: ResolvedConnectionEvents;
  readonly protocolVersionDiscovery?: boolean;
  readonly forwardPrincipal?: boolean;
  readonly listingTimeoutMs?: number;
  readonly approval?: Approval;
  readonly authorization?: Readonly<AuthorizationDefinition> | ConnectionAuthResolver;
  readonly connectionName: string;
  readonly description: string;
  readonly headers?: Readonly<HeadersDefinition>;
  readonly instanceId?: string;
  readonly toolCall?: Readonly<ConnectionToolCallDefinition>;
  readonly protocol: ConnectionProtocol;
  readonly spec?: OpenAPISpecSource;
  readonly tools?: Readonly<ToolFilterDefinition>;
  readonly url: string;
  readonly vercelConnect?: VercelConnectMetadata;
}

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
      | {
          description: string;
          dynamic?: never;
        }
      | {
          description?: never;
          dynamic: ResolvedDynamicSubagentDefinition;
        }
    )
>;

export type ResolvedRuntimeRemoteAgentNode = Readonly<
  ModuleSourceRef &
    Node & {
      auth?: OutboundAuthFn;
      description: string;
      forwardPrincipal?: boolean;
      headers?: HeadersValue;
      kind: "remote";
      name: string;
      path: string;
      tool?: AgentToolExposure;
      url: string;
    }
>;

export type ResolvedRuntimeDelegationNode =
  | ResolvedRuntimeRemoteAgentNode
  | ResolvedRuntimeSubagentNode;

export type ResolvedDynamicSubagentDefinition = ResolvedDynamicSource;

type ResolvedAgentDefinitionBase = Omit<
  InternalAgentDefinition,
  "approval" | "build" | "experimental" | "limits" | "model" | "source"
> & {
  approval?: ApprovalPolicy;
  build?: AgentBuildDefinition;
  experimental?: AgentExperimentalDefinition;
  limits?: AgentLimitsDefinition;
  modelRouting?: ModelRouting;
  source?: Readonly<NonNullable<InternalAgentDefinition["source"]>>;
};

export type ResolvedAgentDefinition = Readonly<
  ResolvedAgentDefinitionBase &
    (
      | {
          dynamicModel?: never;
          model: RuntimeModelReference;
        }
      | {
          dynamicModel: RuntimeDynamicModelReference;
          model?: never;
        }
    )
>;

interface ResolvedAgentMetadata {
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly diagnosticsSummary: DiscoverDiagnosticsSummary;
}

export type ResolvedMemoryDefinition = Readonly<
  MemoryDefinition &
    ModuleSourceRef & {
      readonly slot: string;
      readonly offersTools?: true;
    }
>;

export interface ResolvedScheduleCollection extends Readonly<ModuleSourceRef> {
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

export type ResolvedDefinition =
  | { [K in DynamicDefinitionKind]: ResolvedDynamicDefinition<K> }[DynamicDefinitionKind]
  | (ResolvedHookDefinition & { readonly kind: "hook" })
  | (ResolvedMemoryDefinition & { readonly kind: "memory" })
  | (ResolvedScheduleCollection & { readonly kind: "schedules" });

export function declared<K extends ResolvedDefinition["kind"]>(
  agent: Pick<ResolvedAgent, "definitions">,
  kind: K,
): readonly Extract<ResolvedDefinition, { readonly kind: K }>[] {
  return agent.definitions.filter(
    (definition): definition is Extract<ResolvedDefinition, { readonly kind: K }> =>
      definition.kind === kind,
  );
}

export interface ResolvedAgent {
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly config?: ResolvedAgentDefinition;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly definitions: readonly ResolvedDefinition[];
  readonly metadata: ResolvedAgentMetadata;
  readonly instructions: readonly ResolvedInstructionsDefinition[];
  readonly sandbox: ResolvedSandboxDefinition;
  readonly schedules?: readonly ResolvedScheduleDefinition[];
  readonly workspaceResourceRoot: WorkspaceResourceRoot;
  readonly skills: readonly ResolvedSkillDefinition[];
  readonly tools: readonly ResolvedToolDefinition[];
  readonly workspaceSpec: WorkspaceRuntimeSpec;
}
