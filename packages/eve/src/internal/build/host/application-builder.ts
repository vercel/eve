import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  copyFile,
  cp,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, parse, resolve } from "node:path";

import { FullTracePackages, NodeNativePackages, NonBundleablePackages } from "nf3/db";
import type { Plugin, RolldownOutput } from "rolldown";
import semver from "semver";

import {
  comparePaths,
  createDiskSkillFileSource,
  MAX_SKILL_FILE_BYTES,
  type SkillFilesIndex,
  type SkillFilesIndexEntry,
} from "#channel/skill-files.js";
import { createLogger } from "#context/logging.js";
import { stringifyEsmImportSpecifier } from "#internal/application/import-specifier.js";
import {
  resolveInstalledPackageInfo,
  resolvePackageRoot,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
  WORKFLOW_MODULE_SPECIFIERS,
} from "#internal/application/package.js";
import { escapeRegex, exactRegex } from "#internal/bundler/filters.js";
import { onVendoredDependencyLog } from "#internal/bundler/vendored-dependency-log.js";
import { createProductionRouteData } from "#internal/build/host/artifacts-config.js";
import type { ApplicationBuildProfiler } from "#internal/build/host/build-profile.js";
import { DIRECT_SKILL_FILES_DIR } from "#internal/build/host/production-runtime.js";
import { createHostPlugins } from "#internal/build/host/host-plugins.js";
import type { HostRuntimePlugin, HostSpec } from "#internal/build/host/host-spec.js";
import {
  EVE_WORKFLOW_FLOW_ROUTE_PATH,
  VERCEL_DOT_SEGMENT_ROUTE,
  VERCEL_SCHEDULES_FUNCTION_ROUTE,
} from "#internal/build/host/vercel-build-output-config.js";
import { isForwardedVercelServiceRoute } from "#internal/build/host/vercel-output.js";
import { type WorkflowArtifacts, WorkflowBundleBuilder } from "#internal/workflow-build/builder.js";
import { WORKFLOW_FLOW_ASSETS_DIR } from "#internal/workflow-build/builder-support.js";
import type { ProductionRouteData } from "#routes/host-route-runtime.js";
import type { HostRouteTable, HostRouteVercelFunction } from "#routes/host-route-table.js";
import { PRIVATE_VERCEL_FUNCTION_ENV } from "#routes/private-function-guard.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { WORKFLOW_BACKLOG_PATH, WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

const backlogLog = createLogger("build.workflow-backlog");

const DIRECT_ROUTES_ID = "#eve/routes.mjs";
const DIRECT_SERVER_CORE_ID = "#eve/server-core.mjs";
const SUPPORTED_VERCEL_NODE_MAJORS = [22, 24, 26] as const;
const SHARED_VERCEL_SERVICE_FUNCTION = "/eve/__server";
const SHARED_VERCEL_FUNCTION = "/__server";

const BARE_OR_NODE_BINARY_ID_RE = /^(?![./\\]|node:|#|\0|[a-zA-Z]:)|\.node(?:[?#].*)?$/u;

async function readEnginesNodeRange(
  appRoot: string,
  authoredPackageRoot: string,
): Promise<string | undefined> {
  const roots = appRoot === authoredPackageRoot ? [appRoot] : [appRoot, authoredPackageRoot];
  for (const root of roots) {
    try {
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
        readonly engines?: { readonly node?: unknown };
      };
      if (typeof manifest.engines?.node === "string" && manifest.engines.node.trim().length > 0) {
        return manifest.engines.node.trim();
      }
    } catch {}
  }
  return undefined;
}

async function resolveVercelNodeRuntime(
  appRoot: string,
  authoredPackageRoot: string,
): Promise<string> {
  const enginesNode = await readEnginesNodeRange(appRoot, authoredPackageRoot);
  if (enginesNode !== undefined && semver.validRange(enginesNode) !== null) {
    const matched = SUPPORTED_VERCEL_NODE_MAJORS.filter((major) =>
      semver.intersects(`${major}.x`, enginesNode),
    ).at(-1);
    if (matched !== undefined) {
      return `nodejs${matched}.x`;
    }
  }
  const systemMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "", 10);
  const resolvedMajor = Number.isNaN(systemMajor)
    ? SUPPORTED_VERCEL_NODE_MAJORS[0]
    : (SUPPORTED_VERCEL_NODE_MAJORS.find((major) => major >= systemMajor) ??
      SUPPORTED_VERCEL_NODE_MAJORS[SUPPORTED_VERCEL_NODE_MAJORS.length - 1]!);
  return `nodejs${resolvedMajor}.x`;
}

const INSTRUMENTATION_ALIAS_PATHS = {
  "eve/instrumentation": "src/public/instrumentation/index.ts",
  "eve/instrumentation/otel": "src/public/instrumentation/otel.ts",
} as const;

const EVE_RUNTIME_PLUGIN_PATHS = {
  "sandbox-shutdown": "src/internal/build/host/sandbox-shutdown-plugin.ts",
} as const;

async function measurePhase<T>(
  profiler: ApplicationBuildProfiler | undefined,
  name: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  return profiler === undefined ? operation() : profiler.measure(name, operation);
}

export interface RenderedDirectGraph {
  readonly sideEffectIds: ReadonlySet<string>;
  readonly virtual: ReadonlyMap<string, string>;
}

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

async function stageSkillFilesAssets(input: {
  readonly outputDir: string;
  readonly skills: readonly string[];
  readonly skillsRoot: string;
}): Promise<void> {
  const source = createDiskSkillFileSource(resolve(input.skillsRoot));
  const filesDirectory = join(input.outputDir, "files");
  await rm(input.outputDir, { force: true, recursive: true });
  await mkdir(filesDirectory, { recursive: true });

  const shipped = new Set<string>();
  const skills: [string, SkillFilesIndexEntry[], readonly string[]][] = [];
  for (const skill of [...new Set(input.skills)].sort(comparePaths)) {
    const files: SkillFilesIndexEntry[] = [];
    for (const { path, size } of await source.listFiles(skill)) {
      if (size > MAX_SKILL_FILE_BYTES) {
        files.push([path, size, null]);
        continue;
      }
      const bytes = await source.readFile(skill, path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (!shipped.has(sha256)) {
        await writeFile(join(filesDirectory, sha256), bytes);
        shipped.add(sha256);
      }
      files.push([path, bytes.byteLength, sha256]);
    }
    skills.push([skill, files, await source.listDirectories(skill)]);
  }

  await writeFile(
    join(input.outputDir, "index.json"),
    JSON.stringify({ skills } satisfies SkillFilesIndex),
  );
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

function renderPrivateFunctionHandler(input: {
  readonly handlerExpr: string;
  readonly privateVercelFunction?: HostRouteVercelFunction;
}): string {
  return input.privateVercelFunction === undefined
    ? input.handlerExpr
    : `(event) => rejectUnlessPrivateFunction(${JSON.stringify(input.privateVercelFunction)}) ?? (${input.handlerExpr})(event)`;
}

export function renderDirectRoutesModule(
  table: HostRouteTable<"production">,
  input: {
    readonly appRoot: string;
    readonly routeData: ProductionRouteData;
    readonly workflowArtifacts?: Pick<WorkflowArtifacts, "workflowsPath">;
    readonly workflowWorldId?: string;
  },
): string {
  const ensureWorkflowWorld = input.routeData.host !== "world";
  let needsChannelDispatch = false;
  let needsChannelHttp = false;
  let needsBuiltInHealth = false;
  let needsChannelWs = false;
  let needsChannelPreflight = false;
  let needsConnectionEvents = false;
  let needsPrivateFunctionGuard = false;
  let needsScheduleConsumer = false;
  let needsWorldQueue = false;
  let needsLazyWorkflow = false;
  let directWorkflowPrefix: string | undefined;
  let backlogModules:
    | { readonly kubernetesModulePath: string; readonly pgModulePath: string }
    | undefined;

  const httpEntries: string[] = [];
  const wsEntries: string[] = [];

  for (const route of table.routes) {
    switch (route.kind) {
      case "channel": {
        const routeKey = `${route.method} ${route.path}`;
        needsChannelDispatch = true;
        if (route.method === "WEBSOCKET") {
          needsChannelWs = true;
          wsEntries.push(
            `  { path: ${JSON.stringify(route.path)}, handler: channelWsRoute(${JSON.stringify(routeKey)}) },`,
          );
          break;
        }
        const headField = route.method === "GET" ? ", head: false" : "";
        if (route.builtInHealth === true) {
          needsBuiltInHealth = true;
          needsChannelHttp = true;
          const channelName = route.channelName ?? "eve";
          httpEntries.push(
            `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}${headField}, handler: builtInHealthRoute(${JSON.stringify(routeKey)}, ${JSON.stringify(channelName)}) },`,
          );
        } else {
          needsChannelHttp = true;
          httpEntries.push(
            `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}${headField}, handler: channelRoute(${JSON.stringify(routeKey)}) },`,
          );
        }
        break;
      }
      case "channel-preflight":
        needsChannelDispatch = true;
        needsChannelPreflight = true;
        httpEntries.push(
          `  { method: "OPTIONS", path: ${JSON.stringify(route.path)}, handler: channelPreflightRoute(${JSON.stringify(route.path)}) },`,
        );
        break;
      case "connection-event":
        needsConnectionEvents = true;
        httpEntries.push(
          `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}, handler: connectionEventRoute(${JSON.stringify(route.connectionName)}) },`,
        );
        break;
      case "schedule-consumer":
        needsScheduleConsumer = true;
        if (route.privateVercelFunction !== undefined) needsPrivateFunctionGuard = true;
        httpEntries.push(
          `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}, handler: ${renderPrivateFunctionHandler({ handlerExpr: "scheduleConsumerRoute", privateVercelFunction: route.privateVercelFunction })} },`,
        );
        break;
      case "world-queue":
        needsWorldQueue = true;
        if (route.privateVercelFunction !== undefined) needsPrivateFunctionGuard = true;
        httpEntries.push(
          `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}, handler: ${renderPrivateFunctionHandler({ handlerExpr: "worldQueueRoute", privateVercelFunction: route.privateVercelFunction })} },`,
        );
        break;
      case "workflow-backlog": {
        backlogModules ??= resolveWorkflowBacklogModulePaths(input.appRoot);
        if (backlogModules === undefined) break;
        httpEntries.push(
          `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}, handler: workflowBacklogRoute },`,
        );
        break;
      }
      case "workflow":
        if (route.privateVercelFunction !== undefined) needsPrivateFunctionGuard = true;
        if (route.directQueuePrefix !== undefined) {
          directWorkflowPrefix = route.directQueuePrefix;
          httpEntries.push(
            `  { method: "ALL", path: ${JSON.stringify(route.path)}, handler: ${renderPrivateFunctionHandler({ handlerExpr: "({ req }) => (__eveAllowHttpFlowDelivery ? workflowPost(req) : new Response(null, { status: 404 }))", privateVercelFunction: route.privateVercelFunction })} },`,
          );
        } else {
          needsLazyWorkflow = true;
          httpEntries.push(
            `  { method: "ALL", path: ${JSON.stringify(route.path)}, handler: ${renderPrivateFunctionHandler({ handlerExpr: "lazyWorkflowRoute", privateVercelFunction: route.privateVercelFunction })} },`,
          );
        }
        break;
      default: {
        const unexpected: never = route;
        throw new Error(
          `Direct production host cannot render route kind "${String((unexpected as { readonly kind?: unknown }).kind)}".`,
        );
      }
    }
  }

  const needsScheduleTasks = table.scheduleTasks.length > 0;
  const needsConfig =
    needsChannelDispatch ||
    needsConnectionEvents ||
    needsScheduleConsumer ||
    needsWorldQueue ||
    needsScheduleTasks;
  const needsWorld =
    ensureWorkflowWorld &&
    (needsChannelHttp ||
      needsChannelWs ||
      needsConnectionEvents ||
      needsScheduleConsumer ||
      needsLazyWorkflow ||
      needsScheduleTasks);
  const needsLazy =
    needsChannelDispatch ||
    needsConnectionEvents ||
    needsScheduleConsumer ||
    needsWorldQueue ||
    needsLazyWorkflow ||
    needsScheduleTasks ||
    backlogModules !== undefined;

  const lines: string[] = [];
  if (needsConfig) {
    lines.push(
      `import { productionHostRouteRuntime } from ${importSourceModule("src/routes/host-route-runtime.ts")};`,
    );
  }
  if (needsWorld) {
    lines.push(
      `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
    );
  }
  if (needsPrivateFunctionGuard) {
    lines.push(
      `import { rejectUnlessPrivateFunction } from ${importSourceModule("src/routes/private-function-guard.ts")};`,
    );
  }
  if (needsBuiltInHealth) {
    lines.push(
      `import { readCompiledArtifactsOverride } from ${importSourceModule("src/execution/session/runtime-artifacts-source.ts")};`,
      `import { traceChannelRequest } from ${importSourceModule("src/routes/channel-request-instrumentation.ts")};`,
      ...(ensureWorkflowWorld
        ? [
            `import { workflowEntryReference } from ${importSourceModule("src/hosts/workflow/references.ts")};`,
          ]
        : []),
    );
  }
  if (directWorkflowPrefix !== undefined) {
    if (input.workflowArtifacts === undefined) {
      throw new Error("Workflow route requires built workflow artifacts.");
    }
    lines.push(
      `import { POST as workflowPost } from ${stringifyEsmImportSpecifier(input.workflowArtifacts.workflowsPath)};`,
    );
    if (input.workflowWorldId !== undefined) {
      lines.push(
        `import { installWorkflowWorldPlugin as __eveInstallWorkflowWorld } from ${stringifyEsmImportSpecifier(input.workflowWorldId)};`,
      );
    }
    lines.push(
      `import { getWorld as __eveGetWorkflowWorld } from ${stringifyEsmImportSpecifier(resolveWorkflowModulePath("workflow/runtime"))};`,
    );
  }

  lines.push("");
  if (needsConfig) {
    lines.push(`const config = productionHostRouteRuntime(${JSON.stringify(input.routeData)});`);
  }
  if (needsLazy) {
    lines.push(
      "const lazy = (load) => { let pending; return () => (pending ??= load().catch((error) => { pending = undefined; throw error; })); };",
    );
  }
  if (needsChannelDispatch) {
    lines.push(
      `const loadChannelDispatch = lazy(() => import(${importSourceModule("src/routes/channel-dispatch.ts")}));`,
    );
  }
  if (needsChannelHttp) {
    lines.push(
      ensureWorkflowWorld
        ? "const channelRoute = (routeKey) => (event) => Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelRequest(event, routeKey, config));"
        : "const channelRoute = (routeKey) => (event) => loadChannelDispatch().then((mod) => mod.dispatchChannelRequest(event, routeKey, config));",
    );
  }
  if (needsBuiltInHealth) {
    lines.push(
      "const builtInHealthRoute = (routeKey, channelName) => {",
      "  const channelKind = `channel:${channelName}`;",
      "  const dispatch = channelRoute(routeKey);",
      "  return async (event) => {",
      "    if (readCompiledArtifactsOverride() !== undefined) return await dispatch(event);",
      "    return await traceChannelRequest({ request: event.req, routeKey }, async (span) => {",
      "      span?.channel({ channelName, channelKind });",
      ensureWorkflowWorld
        ? '      return Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });'
        : '      return Response.json({ host: "world", ok: true, status: "ready" });',
      "    });",
      "  };",
      "};",
    );
  }
  if (needsChannelWs) {
    lines.push(
      ensureWorkflowWorld
        ? "const channelWsRoute = (routeKey) => (event) => Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelWebSocketRequest(event, routeKey, config));"
        : "const channelWsRoute = (routeKey) => (event) => loadChannelDispatch().then((mod) => mod.dispatchChannelWebSocketRequest(event, routeKey, config));",
    );
  }
  if (needsChannelPreflight) {
    lines.push(
      "const channelPreflightRoute = (urlPath) => async (event) => (await loadChannelDispatch()).dispatchChannelPreflightRequest(event, urlPath, config);",
    );
  }
  if (needsConnectionEvents) {
    lines.push(
      `const loadConnectionEvents = lazy(() => import(${importSourceModule("src/routes/connection-events.ts")}));`,
      ensureWorkflowWorld
        ? "const connectionEventRoute = (connectionName) => (event) => Promise.all([ensureWorkflowWorldInstalled(), loadConnectionEvents()]).then(([, mod]) => mod.handleConnectionEventRequest({ runtime: config, connectionName }, event.req));"
        : "const connectionEventRoute = (connectionName) => (event) => loadConnectionEvents().then((mod) => mod.handleConnectionEventRequest({ runtime: config, connectionName }, event.req));",
    );
  }
  if (needsScheduleConsumer) {
    lines.push(
      `const loadScheduleConsumer = lazy(() => import(${importSourceModule("src/routes/schedule-collection-consumer.ts")}));`,
      ensureWorkflowWorld
        ? "const scheduleConsumerRoute = (event) => Promise.all([ensureWorkflowWorldInstalled(), loadScheduleConsumer()]).then(([, mod]) => mod.handleScheduleCollectionConsumer(config, event.req));"
        : "const scheduleConsumerRoute = (event) => loadScheduleConsumer().then((mod) => mod.handleScheduleCollectionConsumer(config, event.req));",
    );
  }
  if (needsWorldQueue) {
    lines.push(
      `const loadWorldQueue = lazy(() => import(${importSourceModule("src/routes/world-runtime.ts")}));`,
      "const worldQueueRoute = (event) => loadWorldQueue().then((mod) => mod.handleWorldQueueRequest(config, event.req));",
    );
  }
  if (needsLazyWorkflow) {
    if (input.workflowArtifacts === undefined) {
      throw new Error("Workflow route requires built workflow artifacts.");
    }
    lines.push(
      `const loadWorkflow = lazy(() => import(${stringifyEsmImportSpecifier(input.workflowArtifacts.workflowsPath)}));`,
      "const lazyWorkflowRoute = async ({ req }) => { const [, { POST }] = await Promise.all([ensureWorkflowWorldInstalled(), loadWorkflow()]); return await POST(req); };",
    );
  }
  if (backlogModules !== undefined) {
    lines.push(
      "const loadWorkflowBacklog = lazy(() => Promise.all([",
      `  import(${importSourceModule("src/routes/workflow-backlog.ts")}),`,
      `  import(${stringifyEsmImportSpecifier(backlogModules.kubernetesModulePath)}),`,
      `  import(${stringifyEsmImportSpecifier(backlogModules.pgModulePath)}),`,
      "]).then(([handler, kubernetes, pg]) => ({",
      "  handler,",
      "  modules: { createBacklogEndpoints: kubernetes.createBacklogEndpoints, Pool: (pg.default ?? pg).Pool },",
      "})));",
      "const workflowBacklogRoute = async (event) => { const { handler, modules } = await loadWorkflowBacklog(); return await handler.handleWorkflowBacklogRequest(modules, event.req); };",
    );
  }
  if (needsScheduleTasks) {
    lines.push(
      `const loadScheduleTask = lazy(() => import(${importSourceModule("src/routes/schedule-task.ts")}));`,
      "const scheduleTask = (nitroTaskName, taskName, description) => ({",
      "  nitroTaskName,",
      "  meta: { description },",
      "  async run() {",
      ensureWorkflowWorld
        ? "    const [, { dispatchScheduleTask }] = await Promise.all([ensureWorkflowWorldInstalled(), loadScheduleTask()]);"
        : "    const { dispatchScheduleTask } = await loadScheduleTask();",
      "    return { result: await dispatchScheduleTask(taskName, config) };",
      "  },",
      "});",
    );
  }

  if (directWorkflowPrefix !== undefined) {
    lines.push("");
    if (input.workflowWorldId !== undefined) {
      lines.push("await __eveInstallWorkflowWorld();");
    }
    lines.push(
      "let __eveAllowHttpFlowDelivery = false;",
      "try {",
      "  const __eveWorkflowWorld = await __eveGetWorkflowWorld();",
      '  if (typeof __eveWorkflowWorld?.registerHandler === "function") {',
      `    __eveWorkflowWorld.registerHandler(${JSON.stringify(directWorkflowPrefix)}, workflowPost);`,
      '  } else if (__eveWorkflowWorld?.queueAuthMode === "loopback") {',
      "    __eveAllowHttpFlowDelivery = true;",
      "  }",
      "} catch (err) {",
      '  console.warn("[eve] Failed to register direct workflow queue handlers:", err);',
      "}",
    );
  }

  const taskEntries = table.scheduleTasks.map(
    (task) =>
      `  scheduleTask(${JSON.stringify(task.nitroTaskName)}, ${JSON.stringify(task.taskName)}, ${JSON.stringify(task.description)}),`,
  );

  lines.push(
    "",
    "export const httpRoutes = [",
    ...httpEntries,
    "];",
    "export const wsRoutes = [",
    ...wsEntries,
    "];",
    "export const tasks = [",
    ...taskEntries,
    "];",
    "",
  );
  return lines.join("\n");
}

function renderDirectGraph(
  spec: HostSpec,
  workflowArtifacts: WorkflowArtifacts | undefined,
): RenderedDirectGraph {
  const { locations } = spec;
  const virtual = new Map<string, string>(locations.compiledArtifacts.virtualModules);
  virtual.set(
    DIRECT_ROUTES_ID,
    renderDirectRoutesModule(spec.routes, {
      appRoot: locations.appRoot,
      routeData: createProductionRouteData(locations.appRoot, {
        agentId: spec.agentId,
        host: spec.host,
        legacyAgentNames: spec.legacyAgentNames,
      }),
      ...(workflowArtifacts !== undefined && { workflowArtifacts }),
      workflowWorldId: locations.compiledArtifacts.workflowWorldId,
    }),
  );
  virtual.set(DIRECT_SERVER_CORE_ID, renderServerCoreSource(spec));
  const sideEffectIds = new Set<string>([
    ...locations.compiledArtifacts.sideEffectIds,
    DIRECT_ROUTES_ID,
    DIRECT_SERVER_CORE_ID,
  ]);
  return { sideEffectIds, virtual };
}

function renderServerCoreSource(spec: HostSpec): string {
  const directRuntimeImport = importSourceModule("src/internal/build/host/production-runtime.ts");
  const worldLifecycleImport = importSourceModule("src/hosts/workflow/world-lifecycle.ts");
  const sandboxLoaderImport = importSourceModule(
    "src/internal/build/host/workflow-sandbox-loader.ts",
  );
  const sandboxRuntimeImport = importSourceModule(
    "src/internal/build/host/workflow-sandbox-runtime.ts",
  );
  const bootstrapId = stringifyEsmImportSpecifier(spec.locations.compiledArtifacts.bootstrapId);
  const workflowWorldId = stringifyEsmImportSpecifier(
    spec.locations.compiledArtifacts.workflowWorldId,
  );
  const isWorldHost = spec.host === "world";
  const worldRuntimeImport = importSourceModule("src/routes/world-runtime.ts");
  const lazyWorld = spec.runtime.lazyWorkflowWorld === true;

  const activePlugins = spec.runtimePlugins.filter(
    (
      plugin,
    ): plugin is Exclude<
      HostRuntimePlugin,
      "instrumentation" | "skill-files" | "timezone-schedules"
    > =>
      plugin !== "instrumentation" && plugin !== "skill-files" && plugin !== "timezone-schedules",
  );
  const pluginImports = activePlugins.map(
    (plugin, index) =>
      `import runtimePlugin${index} from ${importSourceModule(EVE_RUNTIME_PLUGIN_PATHS[plugin])};`,
  );
  const pluginCalls = activePlugins.map((_, index) => `runtimePlugin${index}(app);`);

  const nodeSchedules =
    spec.preset !== "vercel" && spec.routes.scheduleTasks.length > 0
      ? spec.routes.scheduleTasks.map((task) => ({
          cron: task.cron,
          nitroTaskName: task.nitroTaskName,
          ...(task.timezone !== undefined && { timezone: task.timezone }),
        }))
      : [];

  return [
    `import ${bootstrapId};`,
    ...(isWorldHost
      ? [`import { closeProductionWorldHosts } from ${worldRuntimeImport};`]
      : lazyWorld
        ? [
            `import { closeInstalledWorkflowWorld, registerWorkflowWorldLoader } from ${worldLifecycleImport};`,
          ]
        : [
            `import { installWorkflowWorldPlugin } from ${workflowWorldId};`,
            `import { closeInstalledWorkflowWorld } from ${worldLifecycleImport};`,
          ]),
    ...(spec.runtime.workflowSandbox
      ? [`import { installWorkflowSandboxLoader } from ${sandboxLoaderImport};`]
      : []),
    `import { createDirectApp, createDirectNodeMiddleware, createDirectRouter, handleVercelScheduleRequest, installDirectSchedules, installDirectSkillFiles, startDirectNodeServer } from ${directRuntimeImport};`,
    `import { httpRoutes, tasks, wsRoutes } from ${JSON.stringify(DIRECT_ROUTES_ID)};`,
    ...pluginImports,
    "",
    ...(isWorldHost
      ? []
      : lazyWorld
        ? [
            `registerWorkflowWorldLoader(() => import(${workflowWorldId}).then((mod) => mod.installWorkflowWorldPlugin()));`,
          ]
        : ["await installWorkflowWorldPlugin();"]),
    "",
    "export const app = createDirectApp();",
    isWorldHost
      ? "app.onClose(closeProductionWorldHosts);"
      : "app.onClose(closeInstalledWorkflowWorld);",
    ...(spec.runtime.workflowSandbox
      ? [
          `installWorkflowSandboxLoader(() => import(${sandboxRuntimeImport}).then((mod) => mod.workflowSandboxModule));`,
        ]
      : []),
    ...pluginCalls,
    "for (const task of tasks) {",
    "  app.registerTask(task.nitroTaskName, () => Promise.resolve(task));",
    "}",
    ...(nodeSchedules.length > 0
      ? [`installDirectSchedules(app, ${JSON.stringify(nodeSchedules)});`]
      : []),
    "",
    "export function initSkillFiles(serverDir) {",
    "  installDirectSkillFiles(serverDir);",
    "}",
    "",
    "const router = createDirectRouter({ httpRoutes, wsRoutes });",
    "",
    "const scheduledTaskNames = new Set(tasks.map((task) => task.nitroTaskName));",
    "",
    "export const scheduleHandler = {",
    "  fetch(request, context) {",
    "    return handleVercelScheduleRequest(request, context, app, scheduledTaskNames);",
    "  },",
    "};",
    "",
    "export function startServer() {",
    `  return startDirectNodeServer(app, router, { websocket: ${JSON.stringify(spec.websocket)} });`,
    "}",
    "",
    "export function createMiddleware() {",
    `  return createDirectNodeMiddleware(app, router, { websocket: ${JSON.stringify(spec.websocket)} });`,
    "}",
    "",
    "export default {",
    "  fetch(request, context) {",
    "    return router.fetch(request, context);",
    "  },",
    "};",
    "",
  ].join("\n");
}

function renderEntryShimSource(input: {
  readonly hasInstrumentation: boolean;
  readonly mode: "node" | "node-middleware" | "vercel-server" | "vercel-tasks";
}): string {
  const lines: string[] = [];
  if (input.hasInstrumentation) {
    lines.push('const __eveInstrumentation = await import("./instrumentation.mjs");');
  }
  lines.push('const __eveCore = await import("./server-app.mjs");');
  lines.push("__eveCore.initSkillFiles(import.meta.dirname);");
  if (input.hasInstrumentation) {
    lines.push("__eveInstrumentation.default?.(__eveCore.app);");
  }
  if (input.mode === "node") {
    lines.push("await __eveCore.startServer();");
  } else if (input.mode === "node-middleware") {
    lines.push("const __eveMiddleware = __eveCore.createMiddleware();");
    lines.push("export const middleware = __eveMiddleware.middleware;");
    lines.push("export const handleUpgrade = __eveMiddleware.handleUpgrade;");
    lines.push("export default __eveMiddleware.middleware;");
  } else if (input.mode === "vercel-tasks") {
    lines.push("export default __eveCore.scheduleHandler;");
  } else {
    lines.push("export default __eveCore.default;");
  }
  lines.push("");
  return lines.join("\n");
}

function createWorkflowCodeTextPlugin(workflowArtifacts: WorkflowArtifacts): Plugin {
  const workflowDir = dirname(workflowArtifacts.workflowsPath).replaceAll("\\", "/");
  const prefix = `text:${workflowDir}/`;
  const virtualPrefix = "\0eve-workflow-text:";
  const virtualSuffix = ".mjs";
  return {
    name: "eve:workflow-code-text",
    resolveId: {
      filter: { id: /^text:/ },
      handler(source) {
        if (!source.startsWith(prefix)) return null;
        return `${virtualPrefix}${source.slice("text:".length)}${virtualSuffix}`;
      },
    },
    load: {
      filter: { id: /^\0eve-workflow-text:/ },
      async handler(id) {
        const filePath = id.slice(virtualPrefix.length, -virtualSuffix.length);
        const text = await readFile(filePath, "utf8");
        return { code: `export default ${JSON.stringify(text)};\n`, moduleType: "js" };
      },
    },
  };
}

function createVirtualModulesPlugin(
  virtual: ReadonlyMap<string, string>,
  sideEffectIds: ReadonlySet<string>,
): Plugin {
  const virtualIds = [...virtual.keys()];
  const relativeIds = virtualIds
    .filter((id) => id.startsWith("#eve/"))
    .map((id) => `./${id.slice("#eve/".length)}`);
  const resolveFilter = [...virtualIds, ...relativeIds].map((id) => exactRegex(id));
  const loadFilter = virtualIds.map((id) => exactRegex(id));
  return {
    name: "eve:virtual-modules",
    resolveId: {
      filter: { id: resolveFilter },
      handler(source, importer) {
        const target = virtual.has(source)
          ? source
          : importer?.startsWith("#eve/") && source.startsWith("./")
            ? `#eve/${source.slice(2)}`
            : undefined;
        if (target === undefined || !virtual.has(target)) return null;
        return sideEffectIds.has(target)
          ? { id: target, moduleSideEffects: "no-treeshake" as const }
          : target;
      },
    },
    load: {
      filter: { id: loadFilter },
      handler(id) {
        return virtual.get(id) ?? null;
      },
    },
  };
}

function normalizeTraceDepPackageName(entry: string): string {
  return entry.endsWith("*") ? entry.slice(0, -1) : entry;
}

function extractPackageName(specifier: string): string | undefined {
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("\0") ||
    specifier.startsWith("file:") ||
    isBuiltin(specifier)
  ) {
    return undefined;
  }
  const clean = specifier.split(/[?#]/u, 1)[0] ?? specifier;
  if (clean.startsWith("@")) {
    const parts = clean.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  }
  return clean.split("/")[0];
}

function resolveSpecifierEntryFile(
  specifier: string,
  searchRoots: readonly string[],
): string | undefined {
  for (const root of searchRoots) {
    const anchorPath = join(root, "package.json");
    try {
      return realpathSync(createRequire(anchorPath).resolve(specifier));
    } catch {}
  }
  return undefined;
}

function tryRealpath(filePath: string): string | undefined {
  try {
    return realpathSync(filePath);
  } catch {
    return undefined;
  }
}

function createExternalsPolicyPlugin(input: {
  readonly appRoot: string;
  readonly authoredPackageRoot: string;
  readonly traceDeps: readonly string[];
  readonly untracedExternals: readonly string[];
}): Plugin {
  const untracedSet = new Set(input.untracedExternals);
  const fullTracePackages = [
    ...new Set(
      [
        ...FullTracePackages,
        ...input.traceDeps
          .filter((entry) => entry.endsWith("*"))
          .map(normalizeTraceDepPackageName)
          .filter((name) => name.length > 0),
      ].filter((name) => !untracedSet.has(name)),
    ),
  ];
  const explicitExternalSet = new Set(
    [
      ...input.traceDeps.map(normalizeTraceDepPackageName).filter((name) => name.length > 0),
      ...NodeNativePackages,
      ...NonBundleablePackages,
    ].filter((name) => name !== EVE_PACKAGE_NAME && name !== "tslib" && !untracedSet.has(name)),
  );
  const searchRoots = [
    ...new Set([input.appRoot, input.authoredPackageRoot, resolvePackageRoot()]),
  ];
  const resolvedExternalFiles = new Map<string, string>();

  return {
    name: "eve:externals-policy",
    resolveId: {
      filter: { id: BARE_OR_NODE_BINARY_ID_RE },
      async handler(source: string, importer: string | undefined, resolveOptions) {
        const isNodeBinary = /\.node(?:[?#].*)?$/u.test(source);
        const pkgName = isNodeBinary ? undefined : extractPackageName(source);
        if (!isNodeBinary) {
          if (pkgName === undefined || untracedSet.has(pkgName)) return null;
          if (!explicitExternalSet.has(pkgName)) return null;
        }
        if (!resolvedExternalFiles.has(source)) {
          try {
            const resolved = await this.resolve(source, importer, {
              ...resolveOptions,
              skipSelf: true,
            });
            if (resolved !== null && !resolved.external && !resolved.id.startsWith("\0")) {
              const real = tryRealpath(resolved.id.split(/[?#]/u, 1)[0] ?? resolved.id);
              if (real !== undefined) resolvedExternalFiles.set(source, real);
            }
          } catch {}
        }
        return { external: true, id: source };
      },
    },
    writeBundle: {
      order: "pre",
      sequential: true,
      async handler(outputOptions, bundle) {
        if (outputOptions.dir === undefined) return;
        const neededSpecifiers = new Set<string>();
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk") continue;
          for (const specifier of [...item.imports, ...item.dynamicImports]) {
            const pkg = extractPackageName(specifier);
            if (pkg !== undefined && !untracedSet.has(pkg)) {
              neededSpecifiers.add(specifier);
            }
          }
        }
        if (neededSpecifiers.size === 0) return;
        const entryFiles = new Set<string>();
        for (const specifier of neededSpecifiers) {
          const pkgName = extractPackageName(specifier);
          const resolved =
            resolvedExternalFiles.get(specifier) ??
            resolveSpecifierEntryFile(specifier, searchRoots) ??
            (pkgName === undefined
              ? undefined
              : resolveSpecifierEntryFile(`${pkgName}/package.json`, searchRoots));
          if (resolved !== undefined) entryFiles.add(resolved);
        }
        if (entryFiles.size === 0) return;
        const { traceNodeModules } = await import("nf3");
        const entriesByRoot = new Map<string, string[]>();
        for (const entryFile of entryFiles) {
          const root = parse(resolve(entryFile)).root;
          const list = entriesByRoot.get(root);
          if (list === undefined) entriesByRoot.set(root, [entryFile]);
          else list.push(entryFile);
        }
        for (const [traceBase, entryList] of entriesByRoot) {
          await traceNodeModules(entryList, {
            conditions: ["node", "import", "require", "default"],
            fullTraceInclude: fullTracePackages,
            hooks: {
              tracedPackages(packages) {
                for (const pkg of Object.values(packages)) {
                  for (const versionEntry of Object.values(pkg.versions)) {
                    versionEntry.files = versionEntry.files.filter(
                      (filePath) => !/\.(?:d\.[cm]?ts|map)$/u.test(filePath),
                    );
                  }
                }
              },
            },
            nft: { base: traceBase, mixedModules: true },
            outDir: outputOptions.dir,
            rootDir: input.appRoot,
            writePackageJson: true,
          });
        }
      },
    },
  };
}

function toVercelRouteRegex(routePath: string): string {
  const segments = routePath.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segments.length === 0) return "^\\/$";
  const regexSegments = segments.map((seg) => {
    if (seg === "**" || seg === "*") return "(.*)";
    if (seg.startsWith("**:")) return `(?<${seg.slice(3)}>.*)`;
    if (seg.startsWith(":")) return `(?<${seg.slice(1)}>[^/]+)`;
    return escapeRegex(seg);
  });
  return `^\\/${regexSegments.join("\\/")}\\/?$`;
}

function resolveDefaultVercelEnvironment(spec: HostSpec): Record<string, string> {
  const wildcardRule = spec.vercel?.functionRules["/**"];
  const source = wildcardRule?.environment ??
    Object.values(spec.vercel?.functionRules ?? {})[0]?.environment ?? {
      WORKFLOW_PRECONDITION_GUARD: "1",
    };
  const base = { ...source };
  for (const envName of Object.values(PRIVATE_VERCEL_FUNCTION_ENV)) {
    delete base[envName];
  }
  return base;
}

async function writeVercelFunctionConfig(
  funcDir: string,
  input: {
    readonly environment: Record<string, string>;
    readonly experimentalTriggers?: readonly unknown[];
    readonly maxDuration?: number | "max";
    readonly runtime: string;
  },
): Promise<void> {
  await writeFile(
    join(funcDir, ".vc-config.json"),
    `${JSON.stringify(
      {
        handler: "index.mjs",
        launcherType: "Nodejs",
        runtime: input.runtime,
        shouldAddHelpers: false,
        supportsResponseStreaming: true,
        ...(input.maxDuration !== undefined && { maxDuration: input.maxDuration }),
        ...(input.experimentalTriggers !== undefined && {
          experimentalTriggers: input.experimentalTriggers,
        }),
        environment: input.environment,
      },
      null,
      2,
    )}\n`,
  );
}

async function linkOrCopyFile(src: string, dest: string): Promise<void> {
  try {
    await link(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

async function cloneFunctionDir(
  srcDir: string,
  destDir: string,
  excludeTopLevel?: ReadonlySet<string>,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludeTopLevel?.has(entry.name) === true) continue;
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await cloneFunctionDir(srcPath, destPath);
    } else if (entry.isFile()) {
      await linkOrCopyFile(srcPath, destPath);
    } else {
      await cp(srcPath, destPath, { dereference: true, recursive: true });
    }
  }
}

async function emitVercelOutput(input: {
  readonly hasInstrumentation: boolean;
  readonly normalizeVercelServiceFunctions: boolean;
  readonly spec: HostSpec;
  readonly sharedFuncDir: string;
}): Promise<void> {
  const { hasInstrumentation, normalizeVercelServiceFunctions, spec, sharedFuncDir } = input;
  const outputDir = spec.locations.outputDir;
  const functionsDir = join(outputDir, "functions");
  const sharedFuncRoute = normalizeVercelServiceFunctions
    ? SHARED_VERCEL_SERVICE_FUNCTION
    : SHARED_VERCEL_FUNCTION;
  const vercelOptions = spec.vercel;
  const baseEnv = resolveDefaultVercelEnvironment(spec);
  const vercelNodeRuntime = await resolveVercelNodeRuntime(
    spec.locations.appRoot,
    spec.authored.packageRoot,
  );

  const flowAssetsInShared = join(sharedFuncDir, WORKFLOW_FLOW_ASSETS_DIR);
  const excludeQuickJS =
    vercelOptions?.functions?.excludeFiles?.includes(WORKFLOW_FLOW_ASSETS_DIR) === true;
  let stagedFlowAssets: string | undefined;
  if (excludeQuickJS && existsSync(flowAssetsInShared)) {
    stagedFlowAssets = join(spec.locations.buildDir, WORKFLOW_FLOW_ASSETS_DIR);
    await mkdir(spec.locations.buildDir, { recursive: true });
    await rm(stagedFlowAssets, { force: true, recursive: true });
    await rename(flowAssetsInShared, stagedFlowAssets);
  }

  await writeFile(
    join(sharedFuncDir, "index.mjs"),
    renderEntryShimSource({ hasInstrumentation, mode: "vercel-server" }),
  );

  if (spec.routes.scheduleTasks.length > 0) {
    const tasksFuncDir = join(functionsDir, `${VERCEL_SCHEDULES_FUNCTION_ROUTE.slice(1)}.func`);
    await cloneFunctionDir(sharedFuncDir, tasksFuncDir, new Set(["index.mjs"]));
    await writeFile(
      join(tasksFuncDir, "index.mjs"),
      renderEntryShimSource({ hasInstrumentation, mode: "vercel-tasks" }),
    );
    const tasksRule = vercelOptions?.functionRules[VERCEL_SCHEDULES_FUNCTION_ROUTE];
    await writeVercelFunctionConfig(tasksFuncDir, {
      environment: tasksRule?.environment ?? baseEnv,
      experimentalTriggers: [{ type: "schedule/v1beta" }],
      runtime: vercelNodeRuntime,
    });
  }

  const dedicatedRoutes = new Map<string, (typeof spec.routes.routes)[number]>();
  for (const route of spec.routes.routes) {
    if ("vercelFunction" in route && !dedicatedRoutes.has(route.path)) {
      dedicatedRoutes.set(route.path, route);
    }
  }

  for (const [routePath] of dedicatedRoutes) {
    const funcDir = join(functionsDir, `${routePath.slice(1)}.func`);
    await cloneFunctionDir(sharedFuncDir, funcDir);
    if (routePath === EVE_WORKFLOW_FLOW_ROUTE_PATH && stagedFlowAssets !== undefined) {
      await rename(stagedFlowAssets, join(funcDir, WORKFLOW_FLOW_ASSETS_DIR));
      stagedFlowAssets = undefined;
    }
    const rule = vercelOptions?.functionRules[routePath];
    await writeVercelFunctionConfig(funcDir, {
      environment: rule?.environment ?? baseEnv,
      ...(rule?.experimentalTriggers !== undefined && {
        experimentalTriggers: rule.experimentalTriggers,
      }),
      ...(rule?.maxDuration !== undefined && { maxDuration: rule.maxDuration }),
      runtime: vercelNodeRuntime,
    });
  }

  await writeVercelFunctionConfig(sharedFuncDir, {
    environment: baseEnv,
    runtime: vercelNodeRuntime,
  });

  const configRoutes: Array<Record<string, unknown>> = [
    VERCEL_DOT_SEGMENT_ROUTE,
    { handle: "filesystem" },
  ];
  if (normalizeVercelServiceFunctions) {
    const seenPaths = new Set<string>(dedicatedRoutes.keys());
    for (const route of spec.routes.routes) {
      if (route.method === "WEBSOCKET") continue;
      if (seenPaths.has(route.path)) continue;
      if (!isForwardedVercelServiceRoute(route.path)) continue;
      seenPaths.add(route.path);
      configRoutes.push({ src: toVercelRouteRegex(route.path), dest: sharedFuncRoute });
    }
  } else {
    configRoutes.push({ src: "/(.*)", dest: sharedFuncRoute });
  }

  const schedules =
    spec.routes.scheduleTasks.length > 0
      ? Object.fromEntries(
          spec.routes.scheduleTasks.map((task) => [
            task.nitroTaskName,
            {
              schedule: task.cron,
              ...(task.timezone !== undefined && { timezone: task.timezone }),
              function: VERCEL_SCHEDULES_FUNCTION_ROUTE.slice(1),
            },
          ]),
        )
      : undefined;

  await mkdir(join(outputDir, "static"), { recursive: true });
  await writeFile(
    join(outputDir, "config.json"),
    `${JSON.stringify(
      {
        version: 3,
        framework: {
          slug: EVE_PACKAGE_NAME,
          version: resolveInstalledPackageInfo().version,
        },
        ...(schedules !== undefined && { schedules }),
        overrides: {},
        routes: configRoutes,
      },
      null,
      2,
    )}\n`,
  );
}

export async function buildDirectHost(
  spec: HostSpec,
  options: {
    readonly normalizeVercelServiceFunctions: boolean;
    readonly profiler?: ApplicationBuildProfiler;
  },
): Promise<RolldownOutput> {
  const { locations } = spec;
  const { normalizeVercelServiceFunctions, profiler } = options;
  const requestedPreset = process.env.NITRO_PRESET || process.env.SERVER_PRESET;
  const isVercel = spec.preset === "vercel" || requestedPreset === "vercel";
  const isNodeMiddleware = !isVercel && requestedPreset === "node-middleware";

  if (
    !isVercel &&
    requestedPreset !== undefined &&
    requestedPreset !== "" &&
    requestedPreset !== "node-server"
  ) {
    if (spec.runtimePlugins.includes("timezone-schedules")) {
      throw new Error(
        `Schedule timezones require the node-server or Vercel host. The "${requestedPreset}" Nitro preset is not supported. Build for Node and run with eve start, or deploy to Vercel.`,
      );
    }
    if (!isNodeMiddleware) {
      throw new Error(
        `Unsupported server preset "${requestedPreset}". eve builds for "node-server" (default), "node-middleware", or "vercel".`,
      );
    }
  }

  const isWorldHost = spec.host === "world";
  const workflowArtifacts = isWorldHost
    ? undefined
    : await measurePhase(profiler, "workflow.build", () =>
        new WorkflowBundleBuilder({
          agentName: spec.agentName,
          appRoot: locations.appRoot,
          authoredWorkflowModules: locations.compiledArtifacts.authoredWorkflowModules,
          compiledArtifactsBootstrapPath: locations.compiledArtifacts.bootstrapId,
          extensionMounts: spec.extensionMounts,
          extensionOverridePaths: spec.extensionOverridePaths,
          outDir: locations.workflowBuildDir,
          inlineSourcemap: false,
          rootDir: resolvePackageRoot(),
          workflowVm: spec.workflowVm,
        }).build(),
      );

  const { graph, hostPlugins } = await measurePhase(profiler, "direct.prepare", () => {
    const builtGraph = renderDirectGraph(spec, workflowArtifacts);
    const builtHostPlugins = createHostPlugins({
      appRoot: locations.appRoot,
      authoredPackageRoot: spec.authored.packageRoot,
      externals: spec.externals,
      extensionMounts: spec.extensionMounts,
      extensionOverridePaths: spec.extensionOverridePaths,
      hostBundledPackageRoots: locations.compiledArtifacts.hostBundledPackageRoots,
      ...(workflowArtifacts !== undefined && { workflowArtifacts }),
    });
    return { graph: builtGraph, hostPlugins: builtHostPlugins };
  });

  const serverOutDir = isVercel
    ? join(
        locations.outputDir,
        "functions",
        `${(normalizeVercelServiceFunctions ? SHARED_VERCEL_SERVICE_FUNCTION : SHARED_VERCEL_FUNCTION).slice(1)}.func`,
      )
    : join(locations.outputDir, "server");

  const instrumentationId = locations.compiledArtifacts.instrumentationId;
  const hasInstrumentation = instrumentationId !== undefined;
  const input: Record<string, string> = { "server-app": DIRECT_SERVER_CORE_ID };
  if (hasInstrumentation) {
    input.instrumentation = instrumentationId;
  }

  const alias: Record<string, string> = {
    ...Object.fromEntries(
      WORKFLOW_MODULE_SPECIFIERS.map((specifier) => [
        specifier,
        resolveWorkflowModulePath(specifier),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(INSTRUMENTATION_ALIAS_PATHS).map(([specifier, sourcePath]) => [
        specifier,
        resolvePackageSourceFilePath(sourcePath),
      ]),
    ),
  };

  const rolldownOutput = await measurePhase(profiler, "rolldown.bundle", async () => {
    const { build } = await import("rolldown");
    return await build({
      checks: { bundlerTimings: false },
      cwd: locations.appRoot,
      experimental: { attachDebugInfo: "none" },
      input,
      onLog: onVendoredDependencyLog,
      output: {
        chunkFileNames: "_chunks/[name]-[hash].mjs",
        dir: serverOutDir,
        entryFileNames: "[name].mjs",
        format: "esm",
        sourcemapIgnoreList: /node_modules/,
      },
      platform: "node",
      plugins: [
        createVirtualModulesPlugin(graph.virtual, graph.sideEffectIds),
        ...(workflowArtifacts !== undefined
          ? [createWorkflowCodeTextPlugin(workflowArtifacts)]
          : []),
        createExternalsPolicyPlugin({
          appRoot: locations.appRoot,
          authoredPackageRoot: spec.authored.packageRoot,
          traceDeps: spec.externals.traceDeps,
          untracedExternals: spec.externals.untracedExternals,
        }),
        ...hostPlugins,
      ],
      resolve: { alias },
      tsconfig: spec.authored.tsconfig,
    });
  });

  await measurePhase(profiler, "direct.assets", async () => {
    await stageSkillFilesAssets({
      outputDir: join(serverOutDir, DIRECT_SKILL_FILES_DIR),
      skills: spec.skills,
      skillsRoot: locations.skillsRoot,
    });
    if (!isVercel) {
      await writeFile(
        join(serverOutDir, "index.mjs"),
        renderEntryShimSource({
          hasInstrumentation,
          mode: isNodeMiddleware ? "node-middleware" : "node",
        }),
      );
    }
  });

  if (isVercel) {
    await measurePhase(profiler, "vercel.output.emit", () =>
      emitVercelOutput({
        hasInstrumentation,
        normalizeVercelServiceFunctions,
        sharedFuncDir: serverOutDir,
        spec,
      }),
    );
  }

  return rolldownOutput;
}
