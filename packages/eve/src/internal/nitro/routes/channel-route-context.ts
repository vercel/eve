import type { JsonValue } from "#shared/json.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SkillFileSource } from "#channel/skill-files.js";
import type { RunHandle, RunInput } from "#channel/types.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";

export interface RouteWebhookContext {
  readonly compiledArtifactsSource: () => RuntimeCompiledArtifactsSource;
  readonly inProcessBundle?: () => CompiledBundle | undefined;
}

type AgentInfoRouteResponse = () => Promise<Response>;
interface HomeRouteMetadata {
  readonly agentName: string;
}
export type RouteSessionCreator = (
  input: Omit<RunInput, "adapter" | "channelName" | "requestId"> & {
    readonly deliveryId?: string;
  },
) => Promise<RunHandle & { readonly deliveryId?: string }>;

export type RemoteAgentStreamHeadersResolver = (input: {
  readonly name: string;
  readonly resolverId?: string;
  readonly dynamicBinding?: JsonValue;
  readonly url: string;
}) => Promise<Record<string, string>>;

const agentInfoRouteResponseKey = "__eveAgentInfoRouteResponse";
const homeRouteMetadataKey = "__eveHomeRouteMetadata";
const routeChannelNameKey = "__eveRouteChannelName";
const remoteAgentStreamHeadersResolverKey = "__eveRemoteAgentStreamHeadersResolver";
const routeSessionCreatorKey = "__eveRouteSessionCreator";
const routeWebhookContextKey = "__eveRouteWebhookContext";
const skillFileSourceKey = "__eveSkillFileSource";

type InternalRouteArgs = RouteHandlerArgs & {
  [agentInfoRouteResponseKey]?: AgentInfoRouteResponse;
  [homeRouteMetadataKey]?: HomeRouteMetadata;
  [routeChannelNameKey]?: string;
  [remoteAgentStreamHeadersResolverKey]?: RemoteAgentStreamHeadersResolver;
  [routeSessionCreatorKey]?: RouteSessionCreator;
  [routeWebhookContextKey]?: RouteWebhookContext;
  [skillFileSourceKey]?: SkillFileSource;
};

export function attachRouteChannelName<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  channelName: string,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[routeChannelNameKey] = channelName;
  return args;
}

export function readRouteChannelName(args: RouteHandlerArgs): string | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[routeChannelNameKey];
}

export function attachAgentInfoRouteResponse<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  respond: AgentInfoRouteResponse,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[agentInfoRouteResponseKey] = respond;
  return args;
}

export function readAgentInfoRouteResponse(
  args: RouteHandlerArgs,
): AgentInfoRouteResponse | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[agentInfoRouteResponseKey];
}

export function attachHomeRouteMetadata<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  metadata: HomeRouteMetadata,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[homeRouteMetadataKey] = metadata;
  return args;
}

export function readHomeRouteMetadata(args: RouteHandlerArgs): HomeRouteMetadata | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[homeRouteMetadataKey];
}

export function attachRouteSessionCreator<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  createSession: RouteSessionCreator,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[routeSessionCreatorKey] = createSession;
  return args;
}

export function readRouteSessionCreator(args: RouteHandlerArgs): RouteSessionCreator | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[routeSessionCreatorKey];
}

export function attachRemoteAgentStreamHeadersResolver<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  resolve: RemoteAgentStreamHeadersResolver,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[remoteAgentStreamHeadersResolverKey] = resolve;
  return args;
}

export function readRemoteAgentStreamHeadersResolver(
  args: RouteHandlerArgs,
): RemoteAgentStreamHeadersResolver | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[remoteAgentStreamHeadersResolverKey];
}

export function attachSkillFileSource<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  files: SkillFileSource,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[skillFileSourceKey] = files;
  return args;
}

export function readSkillFileSource(args: RouteHandlerArgs): SkillFileSource | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[skillFileSourceKey];
}

export function attachRouteWebhookContext<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  context: RouteWebhookContext,
): TArgs {
  const routeArgs: InternalRouteArgs = args;
  routeArgs[routeWebhookContextKey] = context;
  return args;
}

export function readRouteWebhookContext(args: RouteHandlerArgs): RouteWebhookContext | undefined {
  const routeArgs: InternalRouteArgs = args;
  return routeArgs[routeWebhookContextKey];
}
