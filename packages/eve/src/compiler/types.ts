import type { Approval } from "#approval/definition.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import type { CompiledChannel } from "#channel/compiled-channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { RouteHandler, WebSocketRouteHandler } from "#channel/routes.js";
import type { HeadersValue } from "#client/types.js";
import type { SandboxEnvironmentIdentity, SandboxSelector } from "#context/sandbox-environment.js";
import type { ChannelRouteMethod, RouteContext } from "#definitions/authoring/channel.js";
import type { StreamEventHook } from "#definitions/authoring/hook.js";
import type { ScheduleRunHandler } from "#definitions/authoring/schedule.js";
import type { MemoryDefinition } from "#memory/index.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import type { AgentSourceOwner } from "#shared/agent-source.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Node } from "#shared/node.js";
import type { Optional } from "#shared/optional.js";
import type { OutboundAuthFn } from "#shared/outbound-auth.js";
import type { MarkdownSourceRef, ModuleSourceRef, SourceRef } from "#shared/source-ref.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import type { CompiledToolBehavior } from "#tools/behavior.js";
import type {
  InternalToolDefinitionWithExecuteFn,
  ToolModelOutput,
  ToolModelOutputContext,
} from "#tools/definition.js";
import type { ToolSchema } from "#tools/schema.js";
import type { WorkflowProgramOptions } from "#tools/workflow-program-input.js";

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
