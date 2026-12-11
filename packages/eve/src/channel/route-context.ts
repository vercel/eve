import type { JsonValue } from "#shared/json.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SkillFileSource } from "#channel/skill-files.js";
import type { RunHandle, RunInput } from "#channel/types.js";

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

const agentInfoRouteResponseKey = Symbol("eve.route.agentInfoRouteResponse");
const homeRouteMetadataKey = Symbol("eve.route.homeRouteMetadata");
const routeChannelNameKey = Symbol("eve.route.channelName");
const remoteAgentStreamHeadersResolverKey = Symbol("eve.route.remoteAgentStreamHeadersResolver");
const routeSessionCreatorKey = Symbol("eve.route.sessionCreator");
const skillFileSourceKey = Symbol("eve.route.skillFileSource");

type InternalRouteArgs = RouteHandlerArgs & {
  [agentInfoRouteResponseKey]?: AgentInfoRouteResponse;
  [homeRouteMetadataKey]?: HomeRouteMetadata;
  [routeChannelNameKey]?: string;
  [remoteAgentStreamHeadersResolverKey]?: RemoteAgentStreamHeadersResolver;
  [routeSessionCreatorKey]?: RouteSessionCreator;
  [skillFileSourceKey]?: SkillFileSource;
};

function defineRouteContext<TArgs extends RouteHandlerArgs, K extends keyof InternalRouteArgs>(
  args: TArgs,
  key: K,
  value: InternalRouteArgs[K],
): TArgs {
  Object.defineProperty(args, key, {
    configurable: true,
    enumerable: false,
    value,
    writable: true,
  });
  return args;
}

export function attachRouteChannelName<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  channelName: string,
): TArgs {
  return defineRouteContext(args, routeChannelNameKey, channelName);
}

export function readRouteChannelName(args: RouteHandlerArgs): string | undefined {
  return (args as InternalRouteArgs)[routeChannelNameKey];
}

export function attachAgentInfoRouteResponse<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  respond: AgentInfoRouteResponse,
): TArgs {
  return defineRouteContext(args, agentInfoRouteResponseKey, respond);
}

export function readAgentInfoRouteResponse(
  args: RouteHandlerArgs,
): AgentInfoRouteResponse | undefined {
  return (args as InternalRouteArgs)[agentInfoRouteResponseKey];
}

export function attachHomeRouteMetadata<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  metadata: HomeRouteMetadata,
): TArgs {
  return defineRouteContext(args, homeRouteMetadataKey, metadata);
}

export function readHomeRouteMetadata(args: RouteHandlerArgs): HomeRouteMetadata | undefined {
  return (args as InternalRouteArgs)[homeRouteMetadataKey];
}

export function attachRouteSessionCreator<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  createSession: RouteSessionCreator,
): TArgs {
  return defineRouteContext(args, routeSessionCreatorKey, createSession);
}

export function readRouteSessionCreator(args: RouteHandlerArgs): RouteSessionCreator | undefined {
  return (args as InternalRouteArgs)[routeSessionCreatorKey];
}

export function attachRemoteAgentStreamHeadersResolver<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  resolve: RemoteAgentStreamHeadersResolver,
): TArgs {
  return defineRouteContext(args, remoteAgentStreamHeadersResolverKey, resolve);
}

export function readRemoteAgentStreamHeadersResolver(
  args: RouteHandlerArgs,
): RemoteAgentStreamHeadersResolver | undefined {
  return (args as InternalRouteArgs)[remoteAgentStreamHeadersResolverKey];
}

export function attachSkillFileSource<TArgs extends RouteHandlerArgs>(
  args: TArgs,
  files: SkillFileSource,
): TArgs {
  return defineRouteContext(args, skillFileSourceKey, files);
}

export function readSkillFileSource(args: RouteHandlerArgs): SkillFileSource | undefined {
  return (args as InternalRouteArgs)[skillFileSourceKey];
}
