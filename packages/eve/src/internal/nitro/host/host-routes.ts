import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import type { NitroEventHandler } from "nitro/types";

import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import { normalizeRoutePattern } from "#compiler/channel-route-plan.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import type { ChannelRouteMethod } from "#public/definitions/channel.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import { connectionEventRoute } from "#runtime/subscriptions/path.js";
import { createVercelScheduleName } from "#internal/nitro/host/vercel-schedule-name.js";
import type { ScheduleRegistration } from "#runtime/schedules/register.js";
import {
  normalizeEsmImportSpecifier,
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  resolvePackageDependencyPath,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
} from "#internal/application/package.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import {
  EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
  hasVercelScheduleCollections,
} from "#internal/schedules/consumer-route.js";
import type { WorkflowArtifacts } from "#internal/workflow-bundle/builder.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#internal/workflow-bundle/flow-route.js";
import { usesParentDevelopmentWorkflowWorld } from "#internal/workflow/development-world-protocol.js";
import { deriveEveWorkflowQueuePrefix } from "#internal/workflow/queue-namespace.js";

export type HostRouteVercelFunction = "schedule-queue" | "workflow-queue";

type HostRoute =
  | {
      readonly kind: "channel";
      readonly method: ChannelRouteMethod;
      readonly path: string;
      readonly cors?: NormalizedChannelCorsOptions;
      readonly allow?: readonly string[];
    }
  | {
      readonly kind: "channel-preflight";
      readonly method: "OPTIONS";
      readonly path: string;
      readonly cors: NormalizedChannelCorsOptions;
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
      readonly vercelFunction: "schedule-queue";
    }
  | {
      readonly kind: "workflow";
      readonly method: "ALL";
      readonly path: string;
      readonly directQueuePrefix?: string;
      readonly vercelFunction: "workflow-queue";
    };

export interface HostScheduleTask extends ScheduleRegistration {
  readonly nitroTaskName: string;
}

export interface HostRouteTable {
  readonly routes: readonly HostRoute[];
  readonly scheduleTasks: readonly HostScheduleTask[];
}

interface HostRouteTableInput {
  readonly manifest: Pick<CompiledAgentManifest, "channelRoutes" | "config"> &
    Partial<Pick<CompiledAgentManifest, "connections" | "scheduleCollections">>;
  readonly mode: "development" | "production";
  readonly scheduleRegistrations: readonly ScheduleRegistration[];
  readonly vercel: boolean;
  readonly vercelService?: boolean;
}

export function createHostRouteTable(input: HostRouteTableInput): HostRouteTable {
  const { manifest } = input;
  const development = input.mode === "development";
  const routes: HostRoute[] = [
    ...manifest.channelRoutes.effective.map((route): HostRoute => ({
      cors: route.cors,
      kind: "channel",
      method: route.method,
      path: route.urlPath,
    })),
    ...manifest.channelRoutes.preflight.map((route): HostRoute => ({
      cors: route.cors,
      kind: "channel-preflight",
      method: "OPTIONS",
      path: route.urlPath,
    })),
  ];
  for (const connection of manifest.connections ?? []) {
    if (connection.experimental_events !== true) continue;
    const path = connectionEventRoute(connection.connectionName);
    if (routes.some((route) => route.path === path)) {
      throw new Error(`Connection event receiver conflicts with an existing route: ${path}`);
    }
    routes.push({
      kind: "connection-event",
      method: "POST",
      path,
      connectionName: connection.connectionName,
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
  if (!development && input.vercel && hasVercelScheduleCollections(manifest)) {
    routes.push({
      kind: "schedule-consumer",
      method: "POST",
      path: staticVercelFunctionPath(EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH),
      vercelFunction: "schedule-queue",
    });
  }
  routes.push({
    kind: "workflow",
    method: "ALL",
    path: staticVercelFunctionPath(EVE_WORKFLOW_FLOW_ROUTE_PATH),
    vercelFunction: "workflow-queue",
    ...(hasDirectWorkflowQueue(input) && {
      directQueuePrefix: deriveEveWorkflowQueuePrefix(manifest.config.name),
    }),
  });

  const scheduleTasks = (development ? [] : input.scheduleRegistrations).map((task) => ({
    ...task,
    nitroTaskName: createVercelScheduleName({
      agentName: input.vercelService ? manifest.config.name : undefined,
      scheduleId: task.scheduleId,
    }),
  }));
  assertUniqueScheduleNames(scheduleTasks);
  return {
    routes: routes.map((route) => withHeadAllow(route, routes)),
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
  const configuredWorld = input.manifest.config.experimental?.workflow?.world;
  return input.mode === "development"
    ? !usesParentDevelopmentWorkflowWorld(configuredWorld)
    : !input.vercel && configuredWorld !== undefined;
}

function withHeadAllow(route: HostRoute, routes: readonly HostRoute[]): HostRoute {
  if (route.kind !== "channel" || (route.method !== "GET" && route.method !== "WEBSOCKET")) {
    return route;
  }
  const pattern = normalizeRoutePattern(route.path);
  const methods = routes
    .filter((candidate) => normalizeRoutePattern(candidate.path) === pattern)
    .map((candidate) => candidate.method)
    .filter((method) => method !== "WEBSOCKET" && method !== "ALL");
  if (methods.includes("HEAD")) return route;
  if (route.method === "WEBSOCKET") {
    return methods.includes("GET") ? route : { ...route, allow: [...new Set(["GET", ...methods])] };
  }
  return { ...route, allow: [...new Set(methods)] };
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
    readonly artifactsConfig: NitroArtifactsConfig;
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

  const channelRoutes = table.routes.filter((route) => route.kind === "channel");
  const httpGetPatterns = new Set(
    channelRoutes
      .filter((route) => route.method === "GET")
      .map((route) => normalizeRoutePattern(route.path)),
  );
  const websocketRouteKeys = new Map(
    channelRoutes
      .filter((route) => route.method === "WEBSOCKET")
      .map((route) => [normalizeRoutePattern(route.path), `WEBSOCKET ${route.path}`]),
  );

  for (const route of table.routes) {
    if (route.kind === "channel") {
      const routeKey = `${route.method} ${route.path}`;
      const pattern = normalizeRoutePattern(route.path);
      if (route.method === "WEBSOCKET") {
        if (!httpGetPatterns.has(pattern)) {
          addVirtualHandler(
            `channel/${routeKey}`,
            renderChannelWebSocketHandler({ allow: route.allow, routeKey }),
            { method: "GET", route: route.path },
          );
        }
        continue;
      }
      const websocketRouteKey =
        route.method === "GET" ? websocketRouteKeys.get(pattern) : undefined;
      addVirtualHandler(
        `channel/${routeKey}`,
        renderChannelHandler({
          allow: route.allow,
          cors: route.cors,
          routeKey,
          ...(websocketRouteKey !== undefined && { websocketRouteKey }),
        }),
        { method: route.method, route: route.path },
      );
      continue;
    }
    if (route.kind === "channel-preflight") {
      addVirtualHandler(`channel/OPTIONS ${route.path}`, renderChannelPreflightHandler(route), {
        method: "OPTIONS",
        route: route.path,
      });
      continue;
    }
    if (route.kind === "workflow") {
      handlers.push({
        handler: await writeWorkflowFileHandler(route, input),
        route: route.path,
      });
      continue;
    }
    addVirtualHandler(`route${route.path}`, renderHostRouteHandler(route), {
      method: route.method,
      route: route.path,
    });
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

export const ROUTE_CONFIG_ID = "#eve/route-config";

const importRouteConfig = `import config from ${JSON.stringify(ROUTE_CONFIG_ID)};`;

const HOST_ROUTE_HANDLERS = {
  "connection-event": {
    handlerExport: "handleConnectionEventRequest",
    modulePath: "src/internal/nitro/routes/connection-events.ts",
  },
  "development-schedule": {
    handlerExport: "handleDevScheduleDispatchRequest",
    modulePath: "src/internal/nitro/routes/dev-schedule-dispatch.ts",
  },
  "development-session": {
    handlerExport: "handleDevSessionCreateRequest",
    modulePath: "src/internal/nitro/routes/dev-session-create.ts",
  },
  "schedule-consumer": {
    handlerExport: "handleScheduleCollectionConsumer",
    modulePath: "src/internal/nitro/routes/schedule-collection-consumer.ts",
  },
} as const;

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

function importNitroModule(specifier: "nitro" | "nitro/h3"): string {
  return stringifyEsmImportSpecifier(resolvePackageDependencyPath(specifier));
}

export function renderRouteConfigModule(input: { readonly configPath: string }): string {
  return [
    `import data from ${stringifyNitroDataImportSpecifier("text", input.configPath)};`,
    "export default JSON.parse(data);",
  ].join("\n");
}

function headGuard(allow: readonly string[] | undefined): {
  readonly imports: readonly string[];
  readonly statements: readonly string[];
} {
  if (allow === undefined) return { imports: [], statements: [] };
  return {
    imports: [
      `import { rejectHeadRequest } from ${importSourceModule("src/internal/nitro/routes/method-guard.ts")};`,
    ],
    statements: [`  rejectHeadRequest(event, ${JSON.stringify(allow.join(", "))});`],
  };
}

export function renderChannelHandler(input: {
  readonly allow?: readonly string[];
  readonly cors?: NormalizedChannelCorsOptions;
  readonly routeKey: string;
  readonly websocketRouteKey?: string;
}): string {
  const guard = headGuard(input.allow);
  const dispatch = `dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config)`;
  const body = [
    ...(input.cors === undefined
      ? []
      : [
          `  const corsResponse = handleCors(event, cors);`,
          `  if (corsResponse !== false) return corsResponse;`,
        ]),
    ...guard.statements,
  ];
  const handler =
    body.length === 0
      ? `(event) => ${dispatch}`
      : [`(event) => {`, ...body, `  return ${dispatch};`, `}`].join("\n");
  return [
    ...guard.imports,
    ...(input.cors === undefined
      ? []
      : [
          `import { handleCors } from ${importNitroModule("nitro/h3")};`,
          `const cors = ${JSON.stringify(input.cors)};`,
        ]),
    ...(input.websocketRouteKey === undefined
      ? [
          `import { dispatchChannelRequest } from ${importSourceModule("src/internal/nitro/routes/channel-dispatch.ts")};`,
        ]
      : [
          `import { defineWebSocketHandler } from ${importNitroModule("nitro")};`,
          `import { dispatchChannelRequest, dispatchChannelWebSocketRequest } from ${importSourceModule("src/internal/nitro/routes/channel-dispatch.ts")};`,
        ]),
    importRouteConfig,
    input.websocketRouteKey === undefined
      ? `export default ${handler};`
      : `export default defineWebSocketHandler((event) => dispatchChannelWebSocketRequest(event, ${JSON.stringify(input.websocketRouteKey)}, config), ${handler});`,
  ].join("\n");
}

export function renderChannelPreflightHandler(input: {
  readonly cors: NormalizedChannelCorsOptions;
}): string {
  return [
    `import { handleCors } from ${importNitroModule("nitro/h3")};`,
    `const cors = ${JSON.stringify(input.cors)};`,
    `export default (event) => {`,
    `  const corsResponse = handleCors(event, cors);`,
    `  if (corsResponse !== false) return corsResponse;`,
    `  return new Response(null, { status: 204 });`,
    `};`,
  ].join("\n");
}

export function renderChannelWebSocketHandler(input: {
  readonly allow?: readonly string[];
  readonly routeKey: string;
}): string {
  const guard = headGuard(input.allow);
  const dispatch = `dispatchChannelWebSocketRequest(event, ${JSON.stringify(input.routeKey)}, config)`;
  const hooks =
    guard.statements.length === 0
      ? `(event) => ${dispatch}`
      : [`(event) => {`, ...guard.statements, `  return ${dispatch};`, `}`].join("\n");
  return [
    ...guard.imports,
    `import { defineWebSocketHandler } from ${importNitroModule("nitro")};`,
    `import { dispatchChannelWebSocketRequest } from ${importSourceModule("src/internal/nitro/routes/channel-dispatch.ts")};`,
    importRouteConfig,
    `export default defineWebSocketHandler(${hooks});`,
  ].join("\n");
}

function renderHostRouteHandler(
  route: Exclude<HostRoute, { kind: "channel" | "channel-preflight" | "workflow" }>,
): string {
  const { handlerExport, modulePath } = HOST_ROUTE_HANDLERS[route.kind];
  const context =
    route.kind === "connection-event" ? { connectionName: route.connectionName } : undefined;
  const args =
    context === undefined ? "config" : `{ artifactsConfig: config, ...${JSON.stringify(context)} }`;
  return [
    `import { ${handlerExport} } from ${importSourceModule(modulePath)};`,
    importRouteConfig,
    `export default async (event) => ${handlerExport}(${args}, event.req);`,
  ].join("\n");
}

export function renderScheduleTaskModule(input: {
  readonly description: string;
  readonly taskName: string;
}): string {
  return [
    `import { dispatchScheduleTask } from ${importSourceModule("src/internal/nitro/routes/schedule-task.ts")};`,
    importRouteConfig,
    `export default {`,
    `  meta: { description: ${JSON.stringify(input.description)} },`,
    `  async run(event) {`,
    `    return { result: await dispatchScheduleTask(${JSON.stringify(input.taskName)}, config) };`,
    `  },`,
    `};`,
  ].join("\n");
}

export function renderWorkflowFileHandler(input: {
  readonly direct?: {
    readonly queuePrefix: string;
    readonly runtimeImportSpecifier: string;
    readonly workflowWorldPluginImportSpecifier?: string;
  };
  readonly workflowsImportSpecifier: string;
}): string {
  const lines: string[] = [
    "// Generated by eve. Do not edit by hand.",
    `import { POST } from ${JSON.stringify(input.workflowsImportSpecifier)};`,
  ];

  if (input.direct !== undefined) {
    if (input.direct.workflowWorldPluginImportSpecifier !== undefined) {
      lines.push(`import ${JSON.stringify(input.direct.workflowWorldPluginImportSpecifier)};`);
    }
    lines.push(
      `import { getWorld as __eveGetWorkflowWorld } from ${JSON.stringify(input.direct.runtimeImportSpecifier)};`,
      "",
      "try {",
      "  const __eveWorkflowWorld = await __eveGetWorkflowWorld();",
      '  if (typeof __eveWorkflowWorld?.registerHandler === "function") {',
      `    __eveWorkflowWorld.registerHandler(${JSON.stringify(input.direct.queuePrefix)}, POST);`,
      "  }",
      "} catch (err) {",
      '  console.warn("[eve] Failed to register direct workflow queue handlers:", err);',
      "}",
    );
  }

  lines.push("", "export default async ({ req }) => {", "  return await POST(req);", "};", "");
  return lines.join("\n");
}
