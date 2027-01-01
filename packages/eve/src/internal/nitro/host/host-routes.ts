import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import type { NitroEventHandler } from "nitro/types";

import { isBuiltInHealthHandler } from "#eve-channel/support.js";
import { resolveConnectionValue } from "#agent-config/connections.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  flattenAgentConfigExtensions,
  resolveChannelsFromConfig,
} from "#hosts/runtime/lower-agent-config.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import type { ChannelRoutePlan } from "#shared/host-metadata.js";
import type { ChannelRouteMethod } from "#definitions/authoring/channel.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import { connectionEventRoute } from "#execution/subscriptions/path.js";
import { createVercelScheduleName } from "#internal/nitro/host/vercel-schedule-name.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolveWorkflowModulePath } from "#internal/application/package.js";
import {
  renderChannelHandler,
  renderChannelPreflightHandler,
  renderChannelWebSocketHandler,
  renderHostHandler,
  renderRouteConfigModule,
  renderScheduleTaskModule,
  renderWorkflowBacklogHandler,
  renderWorkflowFileHandler,
  ROUTE_CONFIG_ID,
} from "#internal/nitro/host/route-handlers.js";
import type { PrivateVercelFunctionKind } from "#internal/nitro/routes/private-function-guard.js";
import type { ProductionNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import type { ScheduleTickClaimData } from "#internal/nitro/routes/schedule-tick-claim.js";
import {
  EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
  hasVercelScheduleCollections,
} from "#schedules/internal/consumer-route.js";
import type { WorkflowArtifacts } from "#internal/workflow-build/builder.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#hosts/workflow/flow-route.js";
import { deriveEveWorkflowQueuePrefix } from "#hosts/workflow/queue.js";
import { createLogger } from "#context/logging.js";
import { WORKFLOW_BACKLOG_PATH, WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

const backlogLog = createLogger("build.workflow-backlog");

export type HostRouteVercelFunction = PrivateVercelFunctionKind;

export type HostRouteAuthPolicy =
  | "channel-auth"
  | "verified-webhook"
  | "private-vercel-function"
  | "local-dev-only"
  | "public-discovery"
  | "internal-cluster";

type HostRoute =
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
  | { readonly kind: "development-schedule"; readonly method: "POST"; readonly path: string }
  | { readonly kind: "development-session"; readonly method: "POST"; readonly path: string }
  | {
      readonly kind: "schedule-consumer";
      readonly method: "POST";
      readonly path: string;
      readonly privateVercelFunction: "schedule-queue";
      readonly vercelFunction: "schedule-queue";
    }
  | { readonly kind: "workflow-backlog"; readonly method: "GET"; readonly path: string }
  | {
      readonly kind: "workflow";
      readonly method: "ALL";
      readonly path: string;
      readonly directQueuePrefix?: string;
      readonly privateVercelFunction?: "workflow-queue";
      readonly vercelFunction: "workflow-queue";
    };

export const HOST_ROUTE_AUTH_CLASSIFICATION = {
  channel: "channel-auth",
  "channel-preflight": "public-discovery",
  "connection-event": "verified-webhook",
  "development-schedule": "local-dev-only",
  "development-session": "local-dev-only",
  "schedule-consumer": "private-vercel-function",
  "workflow-backlog": "internal-cluster",
  workflow: "private-vercel-function",
} as const satisfies Record<HostRoute["kind"], HostRouteAuthPolicy>;

export interface HostScheduleTask extends ScheduleRegistration {
  readonly nitroTaskName: string;
}

export interface HostRouteTable {
  readonly routes: readonly HostRoute[];
  readonly scheduleTasks: readonly HostScheduleTask[];
  readonly scheduleTickClaim?: { readonly agent: string };
}

interface HostRouteTableInput {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly channelRoutes: ChannelRoutePlan;
  readonly mode: "development" | "production";
  readonly scheduleRegistrations: readonly ScheduleRegistration[];
  readonly vercel: boolean;
  readonly vercelService?: boolean;
}

export function createHostRouteTable(input: HostRouteTableInput): HostRouteTable {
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
  const routes: HostRoute[] = [
    ...channelRoutes.effective.map((route): HostRoute => {
      const routeKey = `${route.method} ${route.urlPath}`;
      const builtInHealth = route.cors === undefined && builtInHealthKeys.has(routeKey);
      return {
        ...(builtInHealth && { builtInHealth: true, channelName: route.name }),
        kind: "channel",
        method: route.method,
        path: route.urlPath,
      };
    }),
    ...channelRoutes.preflight.map((route): HostRoute => ({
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
  const selfHostedPostgres = selfHostsPostgresWorld(input);
  if (selfHostedPostgres) {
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
    ...(selfHostedPostgres &&
      scheduleTasks.length > 0 && { scheduleTickClaim: { agent: agentName } }),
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

function selfHostsPostgresWorld(input: HostRouteTableInput): boolean {
  const configuredWorld = input.agentConfig.experimental?.workflow?.world;
  return hasDirectWorkflowQueue(input) && configuredWorld === WORLD_POSTGRES_PACKAGE;
}

function staticVercelFunctionPath(path: string): string {
  if (/[:*]/.test(path)) {
    throw new Error(`A route with its own Vercel function must be static: ${path}`);
  }
  return path;
}

export interface HostNitroRoutes {
  readonly experimental?: { readonly tasks: true };
  readonly handlers: NitroEventHandler[];
  readonly scheduledTasks: Record<string, string | string[]>;
  readonly tasks: Record<string, { readonly description: string; readonly handler: string }>;
  readonly virtual: Record<string, string>;
}

export async function renderHostRoutes(
  table: HostRouteTable,
  input: {
    readonly appRoot: string;
    readonly artifactsConfig: ProductionNitroArtifactsConfig;
    readonly artifactsConfigPath: string;
    readonly workflowArtifacts: WorkflowArtifacts;
    readonly workflowWorldPluginPath?: string;
    readonly timezoneRunner?: boolean;
  },
): Promise<HostNitroRoutes> {
  await mkdir(dirname(input.artifactsConfigPath), { recursive: true });
  await writeFile(input.artifactsConfigPath, JSON.stringify(input.artifactsConfig));
  const handlers: NitroEventHandler[] = [];
  let resolvedWorldPostgres: ReturnType<typeof resolveWorldPostgresModulePaths> | null = null;
  const worldPostgresModulePaths = () =>
    (resolvedWorldPostgres ??= resolveWorldPostgresModulePaths(input.appRoot));
  const virtual: Record<string, string> = {
    [ROUTE_CONFIG_ID]: renderRouteConfigModule({ configPath: input.artifactsConfigPath }),
  };
  const addVirtualModule = (name: string, source: string): string => {
    const id = `#eve/${name}.mjs`;
    virtual[id] = source;
    return id;
  };
  const addVirtualHandler = (
    name: string,
    source: string,
    registration: Omit<NitroEventHandler, "handler">,
  ) => {
    handlers.push({ handler: addVirtualModule(name, source), ...registration });
  };

  for (const route of table.routes) {
    switch (route.kind) {
      case "channel": {
        const routeKey = `${route.method} ${route.path}`;
        const name = `channel/${routeKey}`;
        if (route.method === "WEBSOCKET") {
          addVirtualHandler(name, renderChannelWebSocketHandler({ routeKey }), {
            route: route.path,
            ws: true,
          });
          break;
        }
        addVirtualHandler(
          name,
          renderChannelHandler({
            ...(route.builtInHealth === true && {
              builtInHealth: true,
              ...(route.channelName !== undefined && { channelName: route.channelName }),
            }),
            routeKey,
          }),
          {
            ...(route.method === "GET" && { head: false }),
            method: route.method,
            route: route.path,
          },
        );
        break;
      }
      case "channel-preflight":
        addVirtualHandler(
          `channel/OPTIONS ${route.path}`,
          renderChannelPreflightHandler({ urlPath: route.path }),
          { method: "OPTIONS", route: route.path },
        );
        break;
      case "connection-event":
        addVirtualHandler(
          `route${route.path}`,
          renderHostHandler({
            context: { connectionName: route.connectionName },
            handlerExport: "handleConnectionEventRequest",
            modulePath: "src/internal/nitro/routes/connection-events.ts",
          }),
          { method: route.method, route: route.path },
        );
        break;
      case "development-schedule":
      case "development-session":
        throw new Error(`Nitro host routes are production-only; cannot render "${route.kind}".`);
      case "schedule-consumer":
        addVirtualHandler(
          `route${route.path}`,
          renderHostHandler({
            handlerExport: "handleScheduleCollectionConsumer",
            modulePath: "src/internal/nitro/routes/schedule-collection-consumer.ts",
            privateVercelFunction: route.privateVercelFunction,
          }),
          { method: route.method, route: route.path },
        );
        break;
      case "workflow-backlog": {
        const modulePaths = worldPostgresModulePaths();
        if (modulePaths === undefined) break;
        addVirtualHandler(
          `route${WORKFLOW_BACKLOG_PATH}`,
          renderWorkflowBacklogHandler(modulePaths),
          {
            method: route.method,
            route: route.path,
          },
        );
        break;
      }
      case "workflow":
        handlers.push({
          handler: await writeWorkflowFileHandler(route, input),
          route: route.path,
        });
        break;
    }
  }

  const tasks: HostNitroRoutes["tasks"] = {};
  const scheduledTasks: Record<string, string[]> = {};
  const pgModulePath =
    table.scheduleTickClaim === undefined ? undefined : worldPostgresModulePaths()?.pgModulePath;
  const claimsPath = join(dirname(input.artifactsConfigPath), "schedule-tick-claims.json");
  if (table.scheduleTickClaim !== undefined && pgModulePath !== undefined) {
    const { agent } = table.scheduleTickClaim;
    const claims: Record<string, ScheduleTickClaimData> = {};
    for (const { cron, scheduleId, taskName, timezone } of table.scheduleTasks) {
      claims[taskName] = {
        agent,
        cron,
        schedule: scheduleId,
        ...(timezone !== undefined && { timezone }),
      };
    }
    await writeFile(claimsPath, JSON.stringify(claims));
  }
  for (const task of table.scheduleTasks) {
    const digest = createHash("sha256").update(task.taskName).digest("hex").slice(0, 16);
    const handler = addVirtualModule(
      `schedule-task/${digest}`,
      renderScheduleTaskModule({
        description: task.description,
        taskName: task.taskName,
        ...(pgModulePath !== undefined && { tickClaim: { claimsPath, pgModulePath } }),
      }),
    );
    tasks[task.nitroTaskName] = { description: task.description, handler };
    if (input.timezoneRunner && task.timezone !== undefined) continue;
    const cronTasks = (scheduledTasks[task.cron] ??= []);
    if (!cronTasks.includes(task.nitroTaskName)) cronTasks.push(task.nitroTaskName);
  }

  return {
    handlers,
    scheduledTasks: Object.fromEntries(
      Object.entries(scheduledTasks).map(([cron, names]) => [
        cron,
        names.length === 1 ? names[0]! : names,
      ]),
    ),
    tasks,
    virtual,
    ...(table.scheduleTasks.length > 0 && { experimental: { tasks: true } }),
  };
}

function resolveWorldPostgresModulePaths(
  appRoot: string,
): { readonly kubernetesModulePath: string; readonly pgModulePath: string } | undefined {
  try {
    const kubernetesModulePath = createRequire(join(appRoot, "package.json")).resolve(
      `${WORLD_POSTGRES_PACKAGE}/kubernetes`,
    );
    return {
      kubernetesModulePath,
      pgModulePath: createRequire(kubernetesModulePath).resolve("pg"),
    };
  } catch (error) {
    backlogLog.warn(
      `Not serving the workflow backlog at ${WORKFLOW_BACKLOG_PATH} or claiming schedule ticks: ${WORLD_POSTGRES_PACKAGE}/kubernetes or pg can't be resolved from the app. KEDA, the Helm chart's prune job, and running schedules on more than one replica need it.`,
      { error: error instanceof Error ? error.message : String(error) },
    );
    return undefined;
  }
}

export function workflowHandlerPath(workflowArtifacts: WorkflowArtifacts): string {
  return join(dirname(workflowArtifacts.workflowsPath), "workflows-handler.mjs");
}

async function writeWorkflowFileHandler(
  route: Extract<HostRoute, { kind: "workflow" }>,
  input: {
    readonly workflowArtifacts: WorkflowArtifacts;
    readonly workflowWorldPluginPath?: string;
  },
): Promise<string> {
  const directory = dirname(input.workflowArtifacts.workflowsPath);
  const handlerPath = workflowHandlerPath(input.workflowArtifacts);
  await writeFile(
    handlerPath,
    renderWorkflowFileHandler({
      direct:
        route.directQueuePrefix === undefined
          ? undefined
          : {
              queuePrefix: route.directQueuePrefix,
              runtimeImportSpecifier: normalizeEsmImportSpecifier(
                resolveWorkflowModulePath("workflow/runtime"),
              ),
              workflowWorldPluginImportSpecifier:
                input.workflowWorldPluginPath === undefined
                  ? undefined
                  : relativeImportSpecifier(directory, input.workflowWorldPluginPath),
            },
      privateVercelFunction: route.privateVercelFunction,
      workflowsImportSpecifier: relativeImportSpecifier(
        directory,
        input.workflowArtifacts.workflowsPath,
      ),
    }),
  );
  return handlerPath;
}

function relativeImportSpecifier(fromDirectory: string, targetPath: string): string {
  const relativePath = relative(fromDirectory, targetPath).replaceAll("\\", "/");
  return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
}
