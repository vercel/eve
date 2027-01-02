import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";

import type { NitroEventHandler } from "nitro/types";

import { createLogger } from "#context/logging.js";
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
import type { WorkflowArtifacts } from "#internal/workflow-build/builder.js";
import type { ProductionRouteData } from "#routes/host-route-runtime.js";
import type { HostRouteTable, WorkflowHostRoute } from "#routes/host-route-table.js";
import { WORKFLOW_BACKLOG_PATH, WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

const backlogLog = createLogger("build.workflow-backlog");

export interface HostNitroRoutes {
  readonly experimental?: { readonly tasks: true };
  readonly handlers: NitroEventHandler[];
  readonly scheduledTasks: Record<string, string | string[]>;
  readonly tasks: Record<string, { readonly description: string; readonly handler: string }>;
  readonly virtual: Record<string, string>;
}

export async function renderHostRoutes(
  table: HostRouteTable<"production">,
  input: {
    readonly appRoot: string;
    readonly artifactsConfig: ProductionRouteData;
    readonly artifactsConfigPath: string;
    readonly workflowArtifacts: WorkflowArtifacts;
    readonly workflowWorldPluginPath?: string;
    readonly timezoneRunner?: boolean;
  },
): Promise<HostNitroRoutes> {
  await mkdir(dirname(input.artifactsConfigPath), { recursive: true });
  await writeFile(input.artifactsConfigPath, JSON.stringify(input.artifactsConfig));
  const handlers: NitroEventHandler[] = [];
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
            modulePath: "src/routes/connection-events.ts",
          }),
          { method: route.method, route: route.path },
        );
        break;
      case "schedule-consumer":
        addVirtualHandler(
          `route${route.path}`,
          renderHostHandler({
            handlerExport: "handleScheduleCollectionConsumer",
            modulePath: "src/routes/schedule-collection-consumer.ts",
            privateVercelFunction: route.privateVercelFunction,
          }),
          { method: route.method, route: route.path },
        );
        break;
      case "workflow-backlog": {
        const modulePaths = resolveWorkflowBacklogModulePaths(input.appRoot);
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
      default: {
        const unexpected: never = route;
        throw new Error(
          `Nitro host routes are production-only; cannot render "${String((unexpected as { readonly kind?: unknown }).kind)}".`,
        );
      }
    }
  }

  const tasks: HostNitroRoutes["tasks"] = {};
  const scheduledTasks: Record<string, string[]> = {};
  for (const task of table.scheduleTasks) {
    const digest = createHash("sha256").update(task.taskName).digest("hex").slice(0, 16);
    const handler = addVirtualModule(`schedule-task/${digest}`, renderScheduleTaskModule(task));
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

function resolveWorkflowBacklogModulePaths(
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
      `Not serving the workflow backlog at ${WORKFLOW_BACKLOG_PATH}: ${WORLD_POSTGRES_PACKAGE}/kubernetes or pg can't be resolved from the app. KEDA and the Helm chart's prune job need it.`,
      { error: error instanceof Error ? error.message : String(error) },
    );
    return undefined;
  }
}

export function workflowHandlerPath(workflowArtifacts: WorkflowArtifacts): string {
  return join(dirname(workflowArtifacts.workflowsPath), "workflows-handler.mjs");
}

async function writeWorkflowFileHandler(
  route: WorkflowHostRoute,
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
