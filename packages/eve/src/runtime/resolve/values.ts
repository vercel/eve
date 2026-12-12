import {
  getChannelBuildMetadata,
  setChannelInstrumentationKind,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import {
  isHttpRouteDefinition,
  isWebSocketRouteDefinition,
  type RouteDefinition,
} from "#channel/routes.js";
import { type HeadersValue } from "#client/types.js";
import { type ChannelRouteDescriptor } from "#shared/host-metadata.js";
import { type AgentSourceOwner, type ProgrammaticModuleNamespace } from "#shared/agent-source.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import {
  type ConnectionSourceRef,
  type InstructionsSourceRef,
  type ScheduleSourceRef,
  type SkillSourceRef,
} from "#discover/manifest.js";
import {
  assertDynamicSentinelKeys,
  dynamicEvaluate,
  isDynamicSentinel,
} from "#dynamic/definition.js";
import { normalizeApproval } from "#internal/authored-definition/approval.js";
import { normalizeChannelDefinition } from "#internal/authored-definition/channel.js";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
} from "#internal/authored-definition/connection.js";
import {
  normalizeAgentDefinition,
  normalizeInstructionsDefinition,
  normalizeScheduleDefinition,
  normalizeSkillDefinition,
} from "#internal/authored-definition/core.js";
import { normalizeHookHandlers } from "#internal/authored-definition/hook.js";
import { memoryMismatch, normalizeMemoryDefinition } from "#internal/authored-definition/memory.js";
import { normalizeScheduleCollectionDefinition } from "#internal/authored-definition/schedule-collection.js";
import { normalizeToolDefinition } from "#internal/authored-definition/schema-backed.js";
import {
  connectionDefinitionKey,
  registerDefinitionSource,
} from "#internal/authored-definition/source-identity.js";
import {
  expectFunction,
  expectObjectRecord,
  getAuthoredModuleExport,
} from "#internal/authored-module.js";
import { isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import {
  type ChannelRouteMethod,
  isDisabledRouteSentinel,
} from "#definitions/authoring/channel.js";
import { readStampedConnectionProtocol } from "#definitions/authoring/connections/protocol.js";
import { type ConnectionToolCallDefinition } from "#definitions/authoring/connections/tool-call.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { type DynamicSchedulesDefinition } from "#schedules/subscription.js";
import { registerLiveRuntimeModel } from "#runtime/agent/resolve-model.js";
import { createConnectionInstanceId } from "#connections/runtime/instance-identity.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import { namedScopeCollectionName, namedScopeDefinition } from "#schedules/runtime/named-scope.js";
import {
  type DynamicDefinitionKind,
  type ResolvedAgentDefinition,
  type ResolvedChannelDefinition,
  type ResolvedConnectionDefinition,
  type ResolvedDynamicDefinition,
  type ResolvedDynamicSource,
  type ResolvedHookDefinition,
  type ResolvedInstructionsDefinition,
  type ResolvedMemoryDefinition,
  type ResolvedModuleSourceRef,
  type ResolvedRuntimeRemoteAgentNode,
  type ResolvedSandboxDefinition,
  type ResolvedScheduleCollection,
  type ResolvedScheduleDefinition,
  type ResolvedSkillDefinition,
  type ResolvedToolDefinition,
} from "#runtime/types.js";
import {
  isDynamicModelDefinition,
  type AgentToolExposure,
  type AgentWorkflowDefinition,
  type InternalAgentModelDefinition,
  type PublicAgentDynamicModelDefinition,
} from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import {
  type ConnectionAuthResolver,
  type HeadersDefinition,
  type ToolFilterDefinition,
} from "#shared/connection-types.js";
import { getBoundSandboxEnvironment, isSandboxEnvironment } from "#context/sandbox-environment.js";
import { stampScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import { type ModuleSourceRef } from "#shared/source-ref.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { type WebSearchSelection } from "#shared/web-search.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { type CompiledToolBehavior } from "#tools/behavior.js";
import {
  frameworkTool,
  isFrameworkTool,
  isInteractionOnly,
  isPromotesToTask,
  markInteractionOnly,
  markPromotesToTask,
} from "#tools/provided/framework-tool.js";
import { WEB_SEARCH_TOOL_DESCRIPTION } from "#tools/provided/web-search.js";
import { isToolSchema, toInputSchema, toOutputSchema } from "#tools/schema.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import { createWorkflowProgramExecuteInput } from "#tools/workflow-program-input.js";

const SANDBOX_PARENT = Symbol.for("eve.sandbox-parent-definition");
const SANDBOX_SELECTOR = Symbol.for("eve.sandbox-selector");

export class ResolveAgentError extends Error {
  readonly logicalPath?: string;
  readonly nodeId?: string;
  readonly sourceId?: string;

  constructor(
    message: string,
    input: {
      readonly logicalPath?: string;
      readonly nodeId?: string;
      readonly sourceId?: string;
    } = {},
  ) {
    super(message);
    this.name = "ResolveAgentError";
    if (input.logicalPath !== undefined) this.logicalPath = input.logicalPath;
    if (input.nodeId !== undefined) this.nodeId = input.nodeId;
    if (input.sourceId !== undefined) this.sourceId = input.sourceId;
  }
}

export type StaticAgentConfigFacts = Omit<
  ResolvedAgentDefinition,
  "approval" | "compaction" | "dynamicModel" | "experimental" | "limits" | "model" | "source"
> & {
  readonly compaction: {
    readonly dynamicModel?: true;
    readonly model?: InternalAgentModelDefinition;
    readonly thresholdPercent?: number;
  };
  readonly dynamicModel?: ModuleSourceRef;
  readonly experimental?: {
    readonly eagerToolExecution?: boolean;
    readonly workflow?: AgentWorkflowDefinition;
  };
  readonly limits?: { readonly sessionTimeoutMs?: number | false; readonly sessionUsage?: false };
  readonly model?: InternalAgentModelDefinition;
  readonly source: ModuleSourceRef;
};

type StaticOrModuleResource<K extends string, S, V> =
  | {
      readonly kind: K;
      readonly owner: AgentSourceOwner;
      readonly source: S;
      readonly staticValue?: undefined;
    }
  | {
      readonly kind: K;
      readonly owner: AgentSourceOwner;
      readonly source: { readonly logicalPath: string; readonly sourceId: string };
      readonly staticValue: V;
    };

export type StaticNodeResource =
  | {
      readonly kind: "channel" | "hook" | "memory";
      readonly owner: AgentSourceOwner;
      readonly source: ModuleSourceRef;
    }
  | {
      readonly kind: "connection";
      readonly owner: AgentSourceOwner;
      readonly source: ConnectionSourceRef;
    }
  | {
      readonly inheritsParent?: boolean;
      readonly kind: "sandbox";
      readonly owner: AgentSourceOwner;
      readonly revisionHash?: string;
      readonly source: ModuleSourceRef;
    }
  | {
      readonly kind: "tool";
      readonly owner: AgentSourceOwner;
      readonly source: ModuleSourceRef;
      readonly staticWebSearch?: WebSearchSelection;
    }
  | StaticOrModuleResource<"instructions", InstructionsSourceRef, ResolvedInstructionsDefinition>
  | StaticOrModuleResource<"schedule", ScheduleSourceRef, ResolvedScheduleDefinition>
  | StaticOrModuleResource<"skill", SkillSourceRef, ResolvedSkillDefinition>;

export const sourceRefOf = (ref: {
  readonly exportName?: string;
  readonly logicalPath: string;
  readonly sourceId: string;
}): ResolvedModuleSourceRef => ({
  ...(ref.exportName !== undefined && { exportName: ref.exportName }),
  logicalPath: ref.logicalPath,
  sourceId: ref.sourceId,
  sourceKind: "module",
});

export const toRuntimeNodeId = (id: string): string =>
  id === ROOT_COMPILED_AGENT_NODE_ID ? ROOT_RUNTIME_AGENT_NODE_ID : id;

const omitUndefined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

export const deriveMemorySlot = (logicalPath: string): string => {
  const base = stripLogicalPathExtension(logicalPath);
  return base === "memory" ? "memory" : base.slice("memory/".length);
};

export function resolveDynamicSourceFromValue(
  definition: ModuleSourceRef,
  value: unknown,
  kind: string,
): Pick<ResolvedDynamicSource, "evaluate"> {
  const subject = `the ${kind} export "${definition.exportName ?? "default"}" from "${definition.logicalPath}"`;
  if (!isDynamicSentinel(value))
    throw new Error(`Expected ${subject} to be created by defineDynamic().`);
  assertDynamicSentinelKeys(value, `The ${subject.slice("the ".length)}:`);
  return { evaluate: dynamicEvaluate(value) as ResolvedDynamicSource["evaluate"] };
}

function tryDynamic<K extends DynamicDefinitionKind>(
  kind: K,
  source: ModuleSourceRef,
  value: unknown,
  slug: string,
  owner: AgentSourceOwner,
): ResolvedDynamicDefinition<K> | undefined {
  if (!isDynamicSentinel(value)) return undefined;
  assertDynamicSentinelKeys(
    value,
    `Expected the ${kind} export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  return {
    ...sourceRefOf(source),
    evaluate: dynamicEvaluate(value) as ResolvedDynamicDefinition<K>["evaluate"],
    ...(owner.kind === "extension" && { extensionNamespace: owner.namespace }),
    kind,
    slug,
  };
}

type LabelCallbacks = Exclude<NonNullable<ResolvedToolDefinition["label"]>, false>;

export function extractToolOptionalHooks(record: Record<string, unknown>, label: string) {
  const optFn = <T>(v: unknown, msg: string) =>
    v === undefined ? undefined : (expectFunction(v, msg) as T);
  let labelValue: ResolvedToolDefinition["label"];
  if (record.label === false) {
    labelValue = false;
  } else if (record.label !== undefined) {
    const lr = expectObjectRecord(
      record.label,
      `Expected tool "${label}" to provide a valid label definition.`,
    );
    labelValue = {
      complete: optFn<LabelCallbacks["complete"]>(
        lr.complete,
        `Expected tool "${label}" to provide a valid label.complete function.`,
      ),
      delta: optFn<LabelCallbacks["delta"]>(
        lr.delta,
        `Expected tool "${label}" to provide a valid label.delta function.`,
      ),
      start: expectFunction(
        lr.start,
        `Expected tool "${label}" to provide a valid label.start callback function.`,
      ) as LabelCallbacks["start"],
    };
  }
  return {
    ...(labelValue !== undefined && { label: labelValue }),
    ...(record.approval !== undefined && {
      approval: normalizeApproval(
        record.approval,
        `Expected tool "${label}" to provide a valid approval definition.`,
      ),
    }),
    ...(record.endsTurn !== undefined && {
      endsTurn:
        typeof record.endsTurn === "boolean"
          ? record.endsTurn
          : (expectFunction(
              record.endsTurn,
              `Expected tool "${label}" to provide endsTurn as a boolean or a function.`,
            ) as ResolvedToolDefinition["endsTurn"]),
    }),
    ...(record.toModelOutput !== undefined && {
      toModelOutput: expectFunction(
        record.toModelOutput,
        `Expected tool "${label}" to provide a toModelOutput function.`,
      ) as ResolvedToolDefinition["toModelOutput"],
    }),
  };
}

export type ResolvedToolEntry =
  | { readonly kind: "disabled"; readonly name: string }
  | { readonly definition: ResolvedDynamicDefinition<"tool">; readonly kind: "dynamic" }
  | {
      readonly definition: ResolvedToolDefinition;
      readonly hasExecute: boolean;
      readonly kind: "tool" | "web-search-tool";
    };

export function createWebSearchToolDefinition(
  source: ModuleSourceRef,
  selection: WebSearchSelection,
  owner: AgentSourceOwner,
): ResolvedToolDefinition {
  return frameworkTool({
    behavior: { availability: [], handling: { kind: "provider-tool", ...selection } },
    description: WEB_SEARCH_TOOL_DESCRIPTION,
    hasModelOutputProjection: false,
    inputSchema: null,
    name: "web_search",
    owner,
    ...sourceRefOf(source),
  });
}

export function resolveToolValue(
  source: ModuleSourceRef,
  value: unknown,
  owner: AgentSourceOwner,
): ResolvedToolEntry {
  const entry = normalizeToolDefinition(
    value,
    `Expected the tool export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  const toolName = stripLogicalPathExtension(source.logicalPath)
    .replace(/^tools\//, "")
    .replaceAll("/", "-");
  const reservation = eveNamespaceReservation(toolName);
  if (reservation !== undefined) {
    throw new Error(
      `Tool "${source.logicalPath}" uses the reserved name "${toolName}". Rename its path; ${reservation}.`,
    );
  }
  if (entry.kind === "disabled") return { kind: "disabled", name: toolName };
  if (entry.kind === "web-search-tool") {
    if (toolName !== "web_search") {
      throw new Error(
        `The webSearch() definition must be exported from "tools/web_search.ts", not "${source.logicalPath}".`,
      );
    }
    return {
      definition: createWebSearchToolDefinition(source, entry.selection, owner),
      hasExecute: false,
      kind: "web-search-tool",
    };
  }
  if (entry.kind === "dynamic-tool") {
    return { definition: tryDynamic("tool", source, value, toolName, owner)!, kind: "dynamic" };
  }
  const def = entry.definition;
  const shape = { suspend: def.workflow === undefined ? ("none" as const) : ("workflow" as const) };
  const behavior: CompiledToolBehavior =
    def.workflow === undefined
      ? def.behavior === undefined
        ? { availability: [], shape }
        : { ...def.behavior, shape }
      : { availability: [], handling: { kind: "workflow-tool", ...def.workflow }, shape };
  const base = {
    availableInSubagents: def.availableInSubagents,
    behavior,
    deferred: def.deferred,
    description: def.description,
    hasModelOutputProjection: def.hasModelOutputProjection,
    ...(def.modelInputSchema !== undefined && { modelInputSchema: def.modelInputSchema }),
    name: toolName,
    owner,
    ...sourceRefOf(source),
  };
  if (!def.hasExecute) {
    return {
      definition: {
        ...base,
        inputSchema: toInputSchema(def.inputSchema ?? null),
        outputSchema: toOutputSchema(def.outputSchema),
      },
      hasExecute: false,
      kind: "tool",
    };
  }
  const record = expectObjectRecord(
    value,
    `Expected the tool export "${source.exportName ?? "default"}" from "${source.logicalPath}" to return an object.`,
  );
  registerDefinitionSource(
    record,
    { kind: "tool", logicalPath: source.logicalPath, name: toolName },
    `tool:${record.description}`,
  );
  const handling = behavior.handling;
  const execute =
    handling?.kind === "workflow-tool" || handling?.kind === "dispatch"
      ? undefined
      : (expectFunction(
          record.execute,
          `Expected the tool export "${source.exportName ?? "default"}" from "${source.logicalPath}" to provide an execute function.`,
        ) as NonNullable<ResolvedToolDefinition["execute"]>);
  const agentToolModels = readAgentToolModels(record);
  const wp = def.workflowProgram;
  const isWorkflowLike =
    handling?.kind === "workflow-tool" ||
    (handling?.kind === "dispatch" && isWorkflowToolDefinition(record));
  const resolved: ResolvedToolDefinition = {
    ...base,
    ...(agentToolModels !== undefined && { agentToolModels }),
    execute,
    executeInput:
      wp === undefined
        ? undefined
        : (input: unknown) => createWorkflowProgramExecuteInput(wp, input),
    inputSchema: isToolSchema(record.inputSchema)
      ? record.inputSchema
      : toInputSchema(def.inputSchema ?? null),
    outputSchema: isToolSchema(record.outputSchema)
      ? record.outputSchema
      : toOutputSchema(def.outputSchema),
    ...(isWorkflowLike && { workflowDefinition: record }),
    ...(wp !== undefined && { workflowProgram: wp }),
    ...extractToolOptionalHooks(record, source.logicalPath),
  };
  const marked = isFrameworkTool(record) ? frameworkTool(resolved) : resolved;
  const withInteraction = isInteractionOnly(record.execute) ? markInteractionOnly(marked) : marked;
  return {
    definition: isPromotesToTask(record.execute)
      ? markPromotesToTask(withInteraction)
      : withInteraction,
    hasExecute: true,
    kind: "tool",
  };
}

function buildConnectionFromProtocol(
  protocol: "mcp" | "openapi",
  value: unknown,
  source: Pick<ConnectionSourceRef, "connectionName" | "exportName" | "logicalPath" | "sourceId">,
  options: { readonly dynamic: boolean; readonly message: string },
): ResolvedConnectionDefinition {
  const { dynamic, message } = options;
  const record = dynamic ? undefined : expectObjectRecord(value, message);
  const rawAuth = record?.auth;
  const staticAuthorization: ResolvedConnectionDefinition["authorization"] =
    rawAuth === undefined
      ? undefined
      : typeof rawAuth === "function"
        ? (rawAuth as ConnectionAuthResolver)
        : normalizeAuthorizationSpec(
            rawAuth,
            `Connection "${source.connectionName}" at "${source.logicalPath}":`,
          );
  const vercelConnect = dynamic
    ? undefined
    : extractVercelConnectMetadata(
        rawAuth !== null && typeof rawAuth === "object"
          ? (rawAuth as { readonly vercelConnect?: unknown }).vercelConnect
          : undefined,
      );
  const isOpenApi = protocol === "openapi";
  const openApi = isOpenApi ? normalizeOpenApiConnectionDefinition(value, message) : undefined;
  const mcp = isOpenApi ? undefined : normalizeMcpClientConnectionDefinition(value, message);
  const n = openApi ?? mcp!;
  const url = openApi ? (openApi.baseUrl ?? "") : mcp!.url;

  registerDefinitionSource(
    value as object,
    { kind: "connection", logicalPath: source.logicalPath, name: source.connectionName },
    dynamic ? undefined : connectionDefinitionKey(url, n.description),
  );
  if (dynamic && n.auth !== undefined && n.instanceKey === undefined) {
    throw new Error(
      `${message} Authenticated dynamic connections must set "instanceKey" so eve can isolate their cached schemas and auth state across principals.`,
    );
  }
  if (dynamic && mcp?.experimental?.events !== undefined) {
    throw new Error(
      `${message} experimental_events requires a statically authored connection so eve can mount its receiver at build time.`,
    );
  }
  const authorization = dynamic
    ? (n.auth as ResolvedConnectionDefinition["authorization"])
    : staticAuthorization;
  let experimentalEvents: ResolvedConnectionDefinition["experimental_events"];
  if (!dynamic && mcp?.experimental?.events !== undefined) {
    const staticAuth = typeof authorization === "object" ? authorization : undefined;
    if (staticAuth?.vercelConnect?.experimental_events === undefined) {
      throw new ResolveAgentError(
        `Connection "${source.connectionName}": experimental.events requires a static Connect auth provider with the events bridge.`,
        { logicalPath: source.logicalPath, sourceId: source.sourceId },
      );
    }
    experimentalEvents = {
      authorization: staticAuth,
      backend: staticAuth.vercelConnect.experimental_events,
      callbacks: mcp.experimental.events,
      connector: staticAuth.vercelConnect.connector,
    };
  }
  return omitUndefined({
    approval: n.approval,
    authorization,
    connectionName: source.connectionName,
    description: n.description,
    experimental_events: experimentalEvents,
    exportName: source.exportName,
    forwardPrincipal: mcp?.forwardPrincipal,
    headers: (dynamic ? n.headers : record!.headers) as Readonly<HeadersDefinition> | undefined,
    instanceId: createConnectionInstanceId({
      connectionName: source.connectionName,
      instanceKey: n.instanceKey,
      protocol,
      sourceId: source.sourceId,
      url,
    }),
    listingTimeoutMs: mcp?.listingTimeoutMs,
    logicalPath: source.logicalPath,
    protocol,
    protocolVersionDiscovery: mcp?.protocolVersionDiscovery,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
    spec: isOpenApi
      ? ((dynamic ? openApi!.spec : record!.spec) as ResolvedConnectionDefinition["spec"])
      : undefined,
    toolCall: (dynamic ? n.toolCall : record!.toolCall) as
      | Readonly<ConnectionToolCallDefinition>
      | undefined,
    tools: (dynamic
      ? isOpenApi
        ? openApi!.operations
        : mcp!.tools
      : isOpenApi
        ? record!.operations
        : record!.tools) as Readonly<ToolFilterDefinition> | undefined,
    url,
    vercelConnect,
  });
}

export function resolveConnectionValue(
  source: Pick<
    ConnectionSourceRef,
    "connectionName" | "exportName" | "logicalPath" | "sourceId" | "sourceKind"
  >,
  loaded: unknown,
  owner: AgentSourceOwner,
):
  | { readonly definition: ResolvedConnectionDefinition; readonly kind: "connection" }
  | { readonly definition: ResolvedDynamicDefinition<"connection">; readonly kind: "dynamic" } {
  const message = `Expected the connection export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`;
  const dynamic = tryDynamic("connection", source, loaded, source.connectionName, owner);
  if (dynamic !== undefined) return { definition: dynamic, kind: "dynamic" };
  const reservation = eveNamespaceReservation(source.connectionName);
  if (reservation !== undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" uses the reserved name "${source.connectionName}". Rename its path; ${reservation}.`,
    );
  }
  const protocol = readStampedConnectionProtocol(loaded);
  if (protocol === undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" exports a plain object. Wrap it in defineMcpClientConnection({...}) or defineOpenAPIConnection({...}) from "eve/connections"; plain objects no longer default to MCP.`,
    );
  }
  return {
    definition: buildConnectionFromProtocol(protocol, loaded, source, { dynamic: false, message }),
    kind: "connection",
  };
}

export function resolveDynamicConnectionValue(
  value: unknown,
  source: Readonly<ModuleSourceRef & { readonly connectionName: string }>,
): ResolvedConnectionDefinition {
  const protocol = readStampedConnectionProtocol(value);
  const message =
    `Dynamic connection "${source.connectionName}" from "${source.logicalPath}" must be created by ` +
    "defineMcpClientConnection() or defineOpenAPIConnection().";
  if (protocol === undefined) throw new Error(message);
  return buildConnectionFromProtocol(protocol, value, source, { dynamic: true, message });
}

function cloneChannelAdapterWithKind<
  T extends NonNullable<ReturnType<typeof normalizeChannelDefinition>["adapter"]>,
>(adapter: T, kind: string): T {
  return Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, { kind }) as T;
}

function channelRouteFromNormalized(
  descriptor: ChannelRouteDescriptor,
  channelDef: ReturnType<typeof normalizeChannelDefinition>,
): ResolvedChannelDefinition {
  const matched = channelDef.routes.find(
    (r: RouteDefinition) =>
      r.method.toUpperCase() === descriptor.method.toUpperCase() && r.path === descriptor.urlPath,
  );
  const channelKind = `channel:${descriptor.name}`;
  setChannelInstrumentationKind(channelDef, channelKind);
  const adapter =
    channelDef.adapter && channelDef.adapter.kind !== HTTP_ADAPTER_KIND
      ? cloneChannelAdapterWithKind(channelDef.adapter, channelKind)
      : channelDef.adapter;
  const httpRoute =
    matched !== undefined && descriptor.method !== "WEBSOCKET" && isHttpRouteDefinition(matched)
      ? matched
      : undefined;
  const wsRoute =
    matched !== undefined &&
    descriptor.method === "WEBSOCKET" &&
    isWebSocketRouteDefinition(matched)
      ? matched
      : undefined;
  return {
    adapter,
    ...(descriptor.adapterKind !== undefined && { adapterKind: descriptor.adapterKind }),
    cors: descriptor.cors,
    definition: channelDef,
    fetch: async (req: Request, ctx: any) =>
      httpRoute
        ? httpRoute.handler(req, ctx)
        : Response.json({ error: "No matching route handler.", ok: false }, { status: 404 }),
    handler: httpRoute?.handler,
    ...(descriptor.manifest !== undefined && { manifest: descriptor.manifest }),
    method: descriptor.method,
    name: descriptor.name,
    receive: channelDef.receive,
    turnPolicy: channelDef.turnPolicy,
    urlPath: descriptor.urlPath,
    ...(descriptor.vercelConnect !== undefined && { vercelConnect: descriptor.vercelConnect }),
    websocket: wsRoute?.handler,
    ...sourceRefOf(descriptor),
  };
}

export function resolveChannelValue(source: ModuleSourceRef, rawValue: unknown) {
  const channelName = stripLogicalPathExtension(source.logicalPath).replace(/^channels\//, "");
  if (isDisabledRouteSentinel(rawValue)) return { kind: "disabled" as const, name: channelName };
  const definition = normalizeChannelDefinition(
    rawValue,
    `Expected the channel export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  const buildMetadata = getChannelBuildMetadata(definition, channelName);
  for (const route of definition.routes) {
    if (readWorkflowFunctionId(route.handler) !== undefined) {
      throw new Error(
        `${source.logicalPath} (${route.method} ${route.path}): ${workflowCallbackErrorMessage("channel")}`,
      );
    }
  }
  const rawKind = (definition.adapter as { kind?: unknown } | undefined)?.kind;
  const adapterKind = typeof rawKind === "string" && rawKind.length > 0 ? rawKind : undefined;
  const vercelConnect = extractVercelConnectMetadata(buildMetadata?.externalCredentials);
  const descriptors: ChannelRouteDescriptor[] = definition.routes.map((route) => ({
    ...(adapterKind !== undefined && { adapterKind }),
    ...(definition.cors !== undefined && { cors: definition.cors }),
    ...sourceRefOf(source),
    kind: "channel" as const,
    ...(buildMetadata?.manifest !== undefined && { manifest: buildMetadata.manifest }),
    method: route.method.toUpperCase() as ChannelRouteMethod,
    name: channelName,
    urlPath: route.path,
    ...(vercelConnect !== undefined && { vercelConnect }),
  }));
  const resolved = new Map<string, ResolvedChannelDefinition>(
    descriptors.map((d) => [
      `${d.sourceId}\0${d.method}\0${d.urlPath}`,
      channelRouteFromNormalized(d, definition),
    ]),
  );
  return {
    descriptors,
    kind: "channel" as const,
    name: channelName,
    offersSubscriptions: definition.onEvent !== undefined,
    resolved,
  };
}

export function resolveSandboxNamespace(
  source: ModuleSourceRef,
  namespace: ProgrammaticModuleNamespace | undefined,
  revisionHash: string,
  inheritsParentOverride?: boolean,
): ResolvedSandboxDefinition {
  if (inheritsParentOverride === true) {
    return {
      ...sourceRefOf(source),
      kind: "parent",
      revisionHash,
      selector: defineParentSandbox(),
    };
  }
  const record = expectObjectRecord(namespace, `Missing sandbox module "${source.logicalPath}".`);
  const selector = getAuthoredModuleExport(record, source);
  if (typeof selector !== "function" || Reflect.get(selector, SANDBOX_SELECTOR) !== true) {
    throw new Error(`Expected sandbox "${source.logicalPath}" to default-export defineSandbox().`);
  }
  if (Reflect.get(selector, SANDBOX_PARENT) === true) {
    return {
      ...sourceRefOf(source),
      kind: "parent",
      revisionHash,
      selector: defineParentSandbox(),
    };
  }
  const hasNamedEnv = isSandboxEnvironment(record.environment);
  const environment = hasNamedEnv ? record.environment : getBoundSandboxEnvironment(selector);
  if (!isSandboxEnvironment(environment)) {
    throw new Error(
      `Sandbox "${source.logicalPath}" must export an environment. ` +
        "Add `export const environment = DefaultSandbox.environment();` (or another provider's environment) and open it in the selector.",
    );
  }
  return {
    ...sourceRefOf(source),
    environment,
    ...(hasNamedEnv && { environmentExportName: "environment" }),
    kind: "independent",
    providerName: environment.provider,
    revisionHash,
    selector: selector as ResolvedSandboxDefinition["selector"],
  };
}

export function resolveInstructionsValue(
  source: InstructionsSourceRef,
  value: unknown,
  owner: AgentSourceOwner,
):
  | { readonly definition: ResolvedInstructionsDefinition; readonly kind: "instructions" }
  | { readonly definition: ResolvedDynamicDefinition<"instructions">; readonly kind: "dynamic" } {
  if (source.sourceKind === "module") {
    const slug = stripLogicalPathExtension(source.logicalPath).replace(/^instructions\//, "");
    const dyn = tryDynamic("instructions", source, value, slug, owner);
    if (dyn !== undefined) return { definition: dyn, kind: "dynamic" };
  }
  const def = normalizeInstructionsDefinition(
    value,
    source.sourceKind === "markdown"
      ? `Expected the compiled instructions definition at "${source.logicalPath}" to match the public eve shape.`
      : `Expected the instructions export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  return {
    definition: {
      content: def.content,
      logicalPath: source.logicalPath,
      name: stripLogicalPathExtension(source.logicalPath),
      owner,
      role: def.role,
      sourceId: source.sourceId,
      sourceKind: source.sourceKind,
      ...(source.sourceKind === "module" &&
        source.exportName !== undefined && { exportName: source.exportName }),
    },
    kind: "instructions",
  };
}

export function resolveSkillValue(
  source: SkillSourceRef,
  value: unknown,
  owner: AgentSourceOwner,
):
  | { readonly definition: ResolvedSkillDefinition; readonly kind: "skill" }
  | { readonly definition: ResolvedDynamicDefinition<"skill">; readonly kind: "dynamic" } {
  if (source.sourceKind === "skill-package") {
    assertSkillName(source);
    return {
      definition: {
        ...source,
        metadata: source.metadata === undefined ? undefined : { ...source.metadata },
        owner,
      },
      kind: "skill",
    };
  }
  const name = stripLogicalPathExtension(source.logicalPath).replace(/^skills\//, "");
  if (source.sourceKind === "module") {
    const dyn = tryDynamic("skill", source, value, name, owner);
    if (dyn !== undefined) return { definition: dyn, kind: "dynamic" };
  }
  const def = normalizeSkillDefinition(
    value,
    source.sourceKind === "markdown"
      ? `Expected the compiled skill definition at "${source.logicalPath}" to match the public eve shape.`
      : `Expected the skill export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  const resolved: ResolvedSkillDefinition = {
    content: def.content,
    deferred: def.deferred,
    description: def.description,
    files: def.files,
    license: def.license,
    logicalPath: source.logicalPath,
    metadata: def.metadata === undefined ? undefined : { ...def.metadata },
    name,
    owner,
    sourceId: source.sourceId,
    sourceKind: source.sourceKind,
    ...(source.sourceKind === "module" &&
      source.exportName !== undefined && { exportName: source.exportName }),
  };
  assertSkillName(resolved);
  return { definition: resolved, kind: "skill" };
}

function assertSkillName(skill: { readonly logicalPath: string; readonly name: string }): void {
  const reservation = eveNamespaceReservation(skill.name);
  if (reservation !== undefined) {
    throw new Error(
      `Skill "${skill.logicalPath}" uses the reserved name "${skill.name}". Rename its path; ${reservation}.`,
    );
  }
}

export function resolveScheduleValue(
  source: ScheduleSourceRef,
  value: unknown,
  owner: AgentSourceOwner,
): ResolvedScheduleDefinition {
  const def = normalizeScheduleDefinition(
    value,
    source.sourceKind === "markdown"
      ? `Expected the compiled schedule definition at "${source.logicalPath}" to match the public eve shape.`
      : `Expected the schedule export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  if (readWorkflowFunctionId(def.run) !== undefined) {
    throw new Error(`${source.logicalPath}: ${workflowCallbackErrorMessage("schedule")}`);
  }
  return {
    cron: def.cron,
    ...(def.timezone !== undefined && { timezone: def.timezone }),
    hasRun: def.run !== undefined,
    logicalPath: source.logicalPath,
    ...(def.content !== undefined && { markdown: def.content.trim() }),
    name: stripLogicalPathExtension(source.logicalPath).replace(/^schedules\//, ""),
    owner,
    ...(def.run !== undefined && { run: def.run }),
    sourceId: source.sourceId,
    sourceKind: source.sourceKind,
    ...(source.sourceKind === "module" &&
      source.exportName !== undefined && { exportName: source.exportName }),
  };
}

export function resolveScheduleCollectionValues(
  source: ModuleSourceRef,
  value: unknown,
  application: string,
  toolFiles: ReadonlySet<string>,
): (ResolvedScheduleCollection & { readonly kind: "schedules" })[] {
  const authored = normalizeScheduleCollectionDefinition(
    value,
    `Expected the schedule collection export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  ) as DynamicSchedulesDefinition<unknown>;
  const baseName =
    authored.id ?? stripLogicalPathExtension(source.logicalPath).replace(/^schedules\//u, "");
  const make = (
    name: string,
    definition: DynamicSchedulesDefinition<unknown>,
    namedScope?: {
      readonly definition: string;
      readonly description?: string;
      readonly name: string;
    },
  ): ResolvedScheduleCollection & { readonly kind: "schedules" } => {
    stampScheduleCollectionSource(definition, {
      application,
      collection: name,
      logicalPath: source.logicalPath,
      sourceId: source.sourceId,
    });
    const offersTools =
      definition.tool !== false && !toolFiles.has(scheduleCollectionToolSlot({ name, namedScope }));
    return {
      ...sourceRefOf(source),
      definition,
      kind: "schedules",
      name,
      ...(namedScope !== undefined && { namedScope }),
      ...(offersTools && { offersTools: true as const }),
    };
  };
  if (authored.scopes === undefined) return [make(baseName, authored)];
  return Object.entries(authored.scopes).map(([scopeName, scope]) => {
    const scopeDescription = typeof scope === "object" ? scope.description : undefined;
    return make(
      namedScopeCollectionName(baseName, scopeName, scope),
      namedScopeDefinition(authored, scopeName),
      {
        definition: baseName,
        name: scopeName,
        ...(scopeDescription !== undefined && { description: scopeDescription }),
      },
    );
  });
}

export function resolveHookValue(
  source: ModuleSourceRef,
  value: unknown,
): ResolvedHookDefinition & { readonly kind: "hook" } {
  return {
    ...sourceRefOf(source),
    events: normalizeHookHandlers(value, source),
    kind: "hook",
    slug: stripLogicalPathExtension(source.logicalPath).replace(/^hooks\//, ""),
  };
}

export function resolveMemoryValue(
  source: ModuleSourceRef,
  value: unknown,
  toolFiles: ReadonlySet<string>,
): ResolvedMemoryDefinition & { readonly kind: "memory" } {
  const slot = deriveMemorySlot(source.logicalPath);
  return {
    ...normalizeMemoryDefinition(value, memoryMismatch(source)),
    ...sourceRefOf(source),
    kind: "memory",
    ...(!toolFiles.has(slot) && { offersTools: true as const }),
    slot,
  };
}

export async function resolveRemoteAgentValue(
  sourceRef: ModuleSourceRef & {
    readonly description: string;
    readonly name: string;
    readonly nodeId: string;
    readonly path: string;
    readonly tool?: AgentToolExposure;
    readonly url?: string;
  },
  value: unknown,
  options: { readonly deferUrl?: boolean } = {},
): Promise<ResolvedRuntimeRemoteAgentNode> {
  const record = expectObjectRecord(
    value,
    `Expected remote agent source "${sourceRef.logicalPath}" to export an object.`,
  );
  let url: string;
  if (typeof record.url === "function") {
    if (options.deferUrl) {
      url = "";
    } else {
      const computed = await (record.url as () => string | Promise<string>)();
      if (typeof computed !== "string" || computed.trim().length === 0) {
        throw new ResolveAgentError(
          `Remote agent "${sourceRef.logicalPath}" url() must return a non-empty string.`,
          { logicalPath: sourceRef.logicalPath },
        );
      }
      url = computed.trim();
    }
  } else if (typeof sourceRef.url === "string" && sourceRef.url.length > 0) {
    url = sourceRef.url;
  } else {
    throw new ResolveAgentError(`Remote agent "${sourceRef.logicalPath}" has no url.`, {
      logicalPath: sourceRef.logicalPath,
    });
  }
  const headers: HeadersValue | undefined =
    typeof record.headers === "function"
      ? (record.headers as HeadersValue)
      : typeof record.headers === "object" &&
          record.headers !== null &&
          !Array.isArray(record.headers)
        ? Object.fromEntries(
            Object.entries(record.headers).filter(
              (e): e is [string, string] => typeof e[1] === "string",
            ),
          )
        : undefined;
  return {
    ...(typeof record.auth === "function" && {
      auth: record.auth as ResolvedRuntimeRemoteAgentNode["auth"],
    }),
    description: sourceRef.description,
    ...(record.forwardPrincipal === true && { forwardPrincipal: true }),
    ...(headers !== undefined && { headers }),
    kind: "remote",
    ...sourceRefOf(sourceRef),
    name: sourceRef.name,
    nodeId: toRuntimeNodeId(sourceRef.nodeId),
    path: sourceRef.path,
    tool: sourceRef.tool,
    url,
  };
}

export function resolveAgentConfig(
  facts: StaticAgentConfigFacts,
  authoredValue?: unknown,
): ResolvedAgentDefinition {
  let approval: ResolvedAgentDefinition["approval"];
  let compactionStrategy: NonNullable<ResolvedAgentDefinition["experimental"]>["compaction"];
  let liveModelId: string | undefined;
  let compactionLiveModelId: string | undefined;
  let dynamicCompaction:
    | Pick<
        NonNullable<ResolvedAgentDefinition["compaction"]>,
        "dynamicModel" | "dynamicModelProviderOptions"
      >
    | undefined;
  let dynamicModelDef: PublicAgentDynamicModelDefinition | undefined;
  let limits: ResolvedAgentDefinition["limits"] =
    facts.limits === undefined ? undefined : { ...facts.limits };

  if (authoredValue !== undefined) {
    const path = facts.source.logicalPath;
    const authored = normalizeAgentDefinition(
      authoredValue,
      `Expected the authored agent config export "${facts.source.exportName ?? "default"}" from "${path}" to match the public eve shape.`,
    );
    approval = authored.approval;
    compactionStrategy = authored.experimental?.compaction;
    const toLive = (v: unknown) =>
      isDefinedModel(v) || isRuntimeLanguageModel(v) ? registerLiveRuntimeModel(v) : undefined;
    if (facts.model?.source !== undefined) liveModelId = toLive(authored.model);
    if (facts.compaction.model?.source !== undefined)
      compactionLiveModelId = toLive(authored.compaction?.model);
    if (facts.compaction.dynamicModel === true && isDynamicSentinel(authored.compaction?.model)) {
      dynamicCompaction = {
        dynamicModel: authored.compaction.model,
        dynamicModelProviderOptions: authored.modelOptions?.providerOptions,
      };
    }
    if (facts.dynamicModel !== undefined && isDynamicModelDefinition(authored.model))
      dynamicModelDef = authored.model;
    if (authored.limits !== undefined) limits = { ...authored.limits };
  }

  if (facts.compaction.dynamicModel === true && dynamicCompaction === undefined) {
    throw new ResolveAgentError(
      `Expected agent config "${facts.source.logicalPath}" to export a dynamic "compaction.model". Rebuild the agent.`,
      { logicalPath: facts.source.logicalPath },
    );
  }

  const withLive = (m: InternalAgentModelDefinition, liveId?: string) => ({
    ...m,
    ...(liveId !== undefined && { liveModelId: liveId }),
    ...(m.source !== undefined && { source: sourceRefOf(m.source) }),
  });
  const experimental =
    facts.experimental !== undefined || compactionStrategy !== undefined
      ? {
          ...(compactionStrategy !== undefined && { compaction: compactionStrategy }),
          ...(facts.experimental?.eagerToolExecution !== undefined && {
            eagerToolExecution: facts.experimental.eagerToolExecution,
          }),
          ...(facts.experimental?.workflow !== undefined && {
            workflow: { ...facts.experimental.workflow },
          }),
        }
      : undefined;
  const base = {
    ...(approval !== undefined && { approval }),
    ...(facts.build !== undefined && { build: facts.build }),
    compaction: {
      ...dynamicCompaction,
      ...(facts.compaction.model !== undefined && {
        model: withLive(facts.compaction.model, compactionLiveModelId),
      }),
      ...(facts.compaction.thresholdPercent !== undefined && {
        thresholdPercent: facts.compaction.thresholdPercent,
      }),
    },
    ...(facts.defaultTools !== undefined && { defaultTools: facts.defaultTools }),
    ...(facts.description !== undefined && { description: facts.description }),
    ...(experimental !== undefined && { experimental }),
    ...(limits !== undefined && { limits }),
    ...(facts.modelRouting !== undefined && { modelRouting: facts.modelRouting }),
    name: facts.name,
    ...(facts.reasoning !== undefined && { reasoning: facts.reasoning }),
    source: sourceRefOf(facts.source),
    ...(facts.tool !== undefined && { tool: facts.tool }),
  };
  return facts.dynamicModel !== undefined
    ? {
        ...base,
        dynamicModel: {
          ...sourceRefOf(facts.dynamicModel),
          ...(dynamicModelDef !== undefined && { definition: dynamicModelDef }),
        },
      }
    : { ...base, model: withLive(facts.model!, liveModelId) };
}

export function assertScheduleCollectionNameAvailable(
  compiled: readonly ResolvedScheduleCollection[],
  collection: ResolvedScheduleCollection,
): void {
  for (const existing of compiled) {
    if (existing.name === collection.name) {
      throw new Error(
        `Schedule collections "${existing.logicalPath}" and "${collection.logicalPath}" both resolve to the name "${collection.name}". Set a different "id" on one of them, or rename its file.`,
      );
    }
    const toolSlot = scheduleCollectionToolSlot(collection);
    if (
      scheduleCollectionToolSlot(existing) === toolSlot &&
      (collection.namedScope === undefined ||
        existing.namedScope?.definition !== collection.namedScope.definition ||
        existing.sourceId !== collection.sourceId)
    ) {
      throw new Error(
        `Schedule collections "${existing.logicalPath}" ("${existing.name}") and "${collection.logicalPath}" ("${collection.name}") both name their tools "${toolSlot}". Set a different "id" on one of them, or rename its file.`,
      );
    }
  }
}
