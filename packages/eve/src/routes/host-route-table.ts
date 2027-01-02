import { resolveConnectionValue } from "#agent-config/connections.js";
import type { ChannelRouteMethod } from "#definitions/authoring/channel.js";
import { isBuiltInHealthHandler } from "#eve-channel/support.js";
import { connectionEventRoute } from "#execution/subscriptions/path.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  flattenAgentConfigExtensions,
  resolveChannelsFromConfig,
} from "#hosts/runtime/lower-agent-config.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#hosts/workflow/flow-route.js";
import { deriveEveWorkflowQueuePrefix } from "#hosts/workflow/queue.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import type { PrivateVercelFunctionKind } from "#routes/private-function-guard.js";
import { createVercelScheduleName } from "#routes/vercel-schedule-name.js";
import {
  EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
  hasVercelScheduleCollections,
} from "#schedules/internal/consumer-route.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import type { ChannelRoutePlan } from "#shared/host-metadata.js";
import { EVE_WORLD_QUEUE_ROUTE_PATH, type EveHostMode } from "#shared/host-mode.js";
import { WORKFLOW_BACKLOG_PATH, WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

export type HostRouteVercelFunction = PrivateVercelFunctionKind;

export type HostRouteAuthPolicy =
  | "channel-auth"
  | "verified-webhook"
  | "private-vercel-function"
  | "local-dev-only"
  | "public-discovery"
  | "internal-cluster";

export type HostRouteMode = "development" | "production";

export type HostRoute =
  | {
      readonly kind: "channel";
      readonly method: ChannelRouteMethod;
      readonly path: string;
      readonly builtInHealth?: boolean;
      readonly channelName?: string;
    }
  | {
      readonly kind: "channel-preflight";
      readonly method: "OPTIONS";
      readonly path: string;
    }
  | {
      readonly kind: "connection-event";
      readonly method: "POST";
      readonly path: string;
      readonly connectionName: string;
    }
  | {
      readonly kind: "development-schedule";
      readonly method: "POST";
      readonly path: string;
    }
  | {
      readonly kind: "development-session";
      readonly method: "POST";
      readonly path: string;
    }
  | {
      readonly kind: "schedule-consumer";
      readonly method: "POST";
      readonly path: string;
      readonly privateVercelFunction: "schedule-queue";
      readonly vercelFunction: "schedule-queue";
    }
  | {
      readonly kind: "workflow-backlog";
      readonly method: "GET";
      readonly path: string;
    }
  | {
      readonly kind: "workflow";
      readonly method: "ALL";
      readonly path: string;
      readonly directQueuePrefix?: string;
      readonly privateVercelFunction?: "workflow-queue";
      readonly vercelFunction: "workflow-queue";
    }
  | {
      readonly kind: "world-queue";
      readonly method: "POST";
      readonly path: string;
      readonly privateVercelFunction?: "world-queue";
      readonly vercelFunction: "world-queue";
    };

export type ChannelHostRoute = Extract<HostRoute, { readonly kind: "channel" }>;
export type ChannelPreflightHostRoute = Extract<HostRoute, { readonly kind: "channel-preflight" }>;
export type ConnectionEventHostRoute = Extract<HostRoute, { readonly kind: "connection-event" }>;
export type ScheduleConsumerHostRoute = Extract<HostRoute, { readonly kind: "schedule-consumer" }>;
export type WorkflowBacklogHostRoute = Extract<HostRoute, { readonly kind: "workflow-backlog" }>;
export type WorkflowHostRoute = Extract<HostRoute, { readonly kind: "workflow" }>;
export type WorldQueueHostRoute = Extract<HostRoute, { readonly kind: "world-queue" }>;

export type DevelopmentOnlyHostRoute = Extract<
  HostRoute,
  { readonly kind: "development-schedule" | "development-session" }
>;

export type ProductionHostRoute = Exclude<HostRoute, DevelopmentOnlyHostRoute>;

export type DevelopmentHostRoute = HostRoute;

export const HOST_ROUTE_AUTH_CLASSIFICATION = {
  channel: "channel-auth",
  "channel-preflight": "public-discovery",
  "connection-event": "verified-webhook",
  "development-schedule": "local-dev-only",
  "development-session": "local-dev-only",
  "schedule-consumer": "private-vercel-function",
  "workflow-backlog": "internal-cluster",
  workflow: "private-vercel-function",
  "world-queue": "private-vercel-function",
} as const satisfies Record<HostRoute["kind"], HostRouteAuthPolicy>;

export interface HostScheduleTask extends ScheduleRegistration {
  readonly nitroTaskName: string;
}

export interface HostRouteTable<M extends HostRouteMode = HostRouteMode> {
  readonly routes: readonly (M extends "production" ? ProductionHostRoute : DevelopmentHostRoute)[];
  readonly scheduleTasks: readonly HostScheduleTask[];
}

interface HostRouteTableInputBase {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly channelRoutes: ChannelRoutePlan;
  readonly host?: EveHostMode;
  readonly scheduleRegistrations: readonly ScheduleRegistration[];
  readonly vercel: boolean;
  readonly vercelService?: boolean;
}

export type HostRouteTableInput<M extends HostRouteMode = HostRouteMode> =
  HostRouteTableInputBase & { readonly mode: M };

export function createHostRouteTable(
  input: HostRouteTableInput<"development">,
): HostRouteTable<"development">;
export function createHostRouteTable(
  input: HostRouteTableInput<"production">,
): HostRouteTable<"production">;
export function createHostRouteTable(
  input: HostRouteTableInput<HostRouteMode>,
): HostRouteTable<HostRouteMode>;
export function createHostRouteTable(
  input: HostRouteTableInput<HostRouteMode>,
): HostRouteTable<HostRouteMode> {
  const { channelRoutes } = input;
  const flatConfig = flattenAgentConfigExtensions(input.agentConfig);
  const agentName = flatConfig.name ?? flatConfig.id ?? "agent";
  const development = input.mode === "development";
  const resolvedChannels = resolveChannelsFromConfig(flatConfig.channels, agentName);
  const builtInHealthKeys = new Set(
    resolvedChannels
      .filter(
        (channel) =>
          (channel.method.toUpperCase() === "GET" || channel.method.toUpperCase() === "HEAD") &&
          isBuiltInHealthHandler(channel.handler),
      )
      .map((channel) => `${channel.method.toUpperCase()} ${channel.urlPath}`),
  );
  const routes: DevelopmentHostRoute[] = [
    ...channelRoutes.effective.map((route): ProductionHostRoute => {
      const routeKey = `${route.method} ${route.urlPath}`;
      const builtInHealth = route.cors === undefined && builtInHealthKeys.has(routeKey);
      return {
        ...(builtInHealth && { builtInHealth: true, channelName: route.name }),
        kind: "channel",
        method: route.method,
        path: route.urlPath,
      };
    }),
    ...channelRoutes.preflight.map((route): ProductionHostRoute => ({
      kind: "channel-preflight",
      method: "OPTIONS",
      path: route.urlPath,
    })),
  ];
  for (const [connectionName, entry] of Object.entries(flatConfig.connections ?? {})) {
    const resolved = resolveConnectionValue(
      {
        connectionName,
        exportName: "default",
        logicalPath: `connections/${connectionName}.ts`,
        sourceId: `inline:${agentName}:connection:${connectionName}`,
        sourceKind: "module",
      },
      entry,
      { kind: "application" },
    );
    if (resolved.kind !== "connection" || resolved.definition.experimental_events === undefined) {
      continue;
    }
    const path = connectionEventRoute(resolved.definition.connectionName);
    if (routes.some((route) => route.path === path))
      throw new Error(`Connection event receiver conflicts with an existing route: ${path}`);
    routes.push({
      kind: "connection-event",
      method: "POST",
      path,
      connectionName: resolved.definition.connectionName,
    });
  }
  if (development) {
    routes.push(
      {
        kind: "development-schedule",
        method: "POST",
        path: EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
      },
      {
        kind: "development-session",
        method: "POST",
        path: EVE_DEV_SESSION_ROUTE_PATH,
      },
    );
  }
  const scheduleCollections = resolveInlineScheduleCollections(flatConfig.schedules, agentName).map(
    (c) => ({
      providerKind: c.definition.provider.kind,
    }),
  );
  if (!development && input.vercel && hasVercelScheduleCollections({ scheduleCollections })) {
    routes.push({
      kind: "schedule-consumer",
      method: "POST",
      path: staticVercelFunctionPath(EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH),
      privateVercelFunction: "schedule-queue",
      vercelFunction: "schedule-queue",
    });
  }
  if (!development && input.host === "world") {
    routes.push({
      kind: "world-queue",
      method: "POST",
      path: staticVercelFunctionPath(EVE_WORLD_QUEUE_ROUTE_PATH),
      vercelFunction: "world-queue",
      ...(input.vercel && { privateVercelFunction: "world-queue" }),
    });
  } else {
    if (servesWorkflowBacklog(input)) {
      routes.push({ kind: "workflow-backlog", method: "GET", path: `${WORKFLOW_BACKLOG_PATH}/**` });
    }
    routes.push({
      kind: "workflow",
      method: "ALL",
      path: staticVercelFunctionPath(EVE_WORKFLOW_FLOW_ROUTE_PATH),
      vercelFunction: "workflow-queue",
      ...(input.vercel && { privateVercelFunction: "workflow-queue" }),
      ...(hasDirectWorkflowQueue(input) && {
        directQueuePrefix: deriveEveWorkflowQueuePrefix(agentName),
      }),
    });
  }

  const scheduleTasks = (development ? [] : input.scheduleRegistrations).map((task) => ({
    ...task,
    nitroTaskName: createVercelScheduleName({
      agentName: input.vercelService ? agentName : undefined,
      scheduleId: task.scheduleId,
    }),
  }));
  assertUniqueScheduleNames(scheduleTasks);
  return {
    routes,
    scheduleTasks,
  };
}

function assertUniqueScheduleNames(tasks: readonly HostScheduleTask[]): void {
  const byName = new Map<string, HostScheduleTask>();
  for (const task of tasks) {
    const other = byName.get(task.nitroTaskName);
    if (other !== undefined) {
      throw new Error(
        `Schedules "${other.scheduleId}" (${other.logicalPath}) and "${task.scheduleId}" (${task.logicalPath}) both get the Vercel schedule name "${task.nitroTaskName}". Rename one of them.`,
      );
    }
    byName.set(task.nitroTaskName, task);
  }
}

function hasDirectWorkflowQueue(input: HostRouteTableInput): boolean {
  const configuredWorld = input.agentConfig.experimental?.workflow?.world;
  return input.mode === "production" && !input.vercel && configuredWorld !== undefined;
}

function servesWorkflowBacklog(input: HostRouteTableInput): boolean {
  const configuredWorld = input.agentConfig.experimental?.workflow?.world;
  return hasDirectWorkflowQueue(input) && configuredWorld === WORLD_POSTGRES_PACKAGE;
}

function staticVercelFunctionPath(path: string): string {
  if (/[:*]/.test(path)) {
    throw new Error(`A route with its own Vercel function must be static: ${path}`);
  }
  return path;
}
