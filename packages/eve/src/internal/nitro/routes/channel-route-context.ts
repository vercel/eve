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

interface RouteMetadata {
  agentInfo?: AgentInfoRouteResponse;
  channelName?: string;
  home?: HomeRouteMetadata;
  remoteAgentStreamHeaders?: RemoteAgentStreamHeadersResolver;
  sessionCreator?: RouteSessionCreator;
  skillFiles?: SkillFileSource;
}

const routeMetadataKey = "__eveRouteMetadata";

type RouteArgsWithMetadata = RouteHandlerArgs & { [routeMetadataKey]?: RouteMetadata };

function routeMetadata(args: RouteHandlerArgs): RouteMetadata {
  const routeArgs: RouteArgsWithMetadata = args;
  return (routeArgs[routeMetadataKey] ??= {});
}

function routeMetadataValue<TKey extends keyof RouteMetadata>(key: TKey) {
  return {
    attach: <TArgs extends RouteHandlerArgs>(
      args: TArgs,
      value: NonNullable<RouteMetadata[TKey]>,
    ): TArgs => {
      Object.assign(routeMetadata(args), { [key]: value });
      return args;
    },
    read: (args: RouteHandlerArgs): RouteMetadata[TKey] | undefined =>
      (args as RouteArgsWithMetadata)[routeMetadataKey]?.[key],
  };
}

const agentInfo = routeMetadataValue("agentInfo");
export const attachAgentInfoRouteResponse = agentInfo.attach;
export const readAgentInfoRouteResponse = agentInfo.read;

const channelName = routeMetadataValue("channelName");
export const attachRouteChannelName = channelName.attach;
export const readRouteChannelName = channelName.read;

const home = routeMetadataValue("home");
export const attachHomeRouteMetadata = home.attach;
export const readHomeRouteMetadata = home.read;

const remoteAgentStreamHeaders = routeMetadataValue("remoteAgentStreamHeaders");
export const attachRemoteAgentStreamHeadersResolver = remoteAgentStreamHeaders.attach;
export const readRemoteAgentStreamHeadersResolver = remoteAgentStreamHeaders.read;

const sessionCreator = routeMetadataValue("sessionCreator");
export const attachRouteSessionCreator = sessionCreator.attach;
export const readRouteSessionCreator = sessionCreator.read;

const skillFiles = routeMetadataValue("skillFiles");
export const attachSkillFileSource = skillFiles.attach;
export const readSkillFileSource = skillFiles.read;
