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
import { dirname, join, parse, relative, resolve } from "node:path";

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
import {
  normalizeEsmImportSpecifier,
  stringifyEsmImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  resolveInstalledPackageInfo,
  resolvePackageRoot,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
  WORKFLOW_MODULE_SPECIFIERS,
} from "#internal/application/package.js";
import { escapeRegex, exactRegex } from "#internal/bundler/filters.js";
import { onVendoredDependencyLog } from "#internal/bundler/vendored-dependency-log.js";
import { createProductionNitroArtifactsConfig } from "#internal/build/host/artifacts-config.js";
import type { ApplicationBuildProfiler } from "#internal/build/host/build-profile.js";
import { DIRECT_SKILL_FILES_DIR } from "#internal/build/host/production-runtime.js";
import { createHostPlugins } from "#internal/build/host/host-plugins.js";
import type { HostRuntimePlugin, HostSpec } from "#internal/build/host/host-spec.js";
import {
  renderChannelHandler,
  renderChannelPreflightHandler,
  renderChannelWebSocketHandler,
  renderHostHandler,
  renderScheduleTaskModule,
  renderWorkflowBacklogHandler,
  renderWorkflowFileHandler,
  ROUTE_CONFIG_ID,
  workflowHandlerPath,
} from "#internal/build/host/route-handlers.js";
import {
  createRuntimePluginSource,
  EVE_RUNTIME_PLUGIN_ID,
} from "#internal/build/host/runtime-plugin.js";
import {
  EVE_WORKFLOW_FLOW_ROUTE_PATH,
  VERCEL_SCHEDULES_FUNCTION_ROUTE,
} from "#internal/build/host/vercel-build-output-config.js";
import { isForwardedVercelServiceRoute } from "#internal/build/host/vercel-output.js";
import { type WorkflowArtifacts, WorkflowBundleBuilder } from "#internal/workflow-build/builder.js";
import { WORKFLOW_FLOW_ASSETS_DIR } from "#internal/workflow-build/builder-support.js";
import type { ProductionRouteData } from "#routes/host-route-runtime.js";
import type { HostRouteTable, WorkflowHostRoute } from "#routes/host-route-table.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { WORKFLOW_BACKLOG_PATH, WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

const backlogLog = createLogger("build.workflow-backlog");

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
  "connection-drain": "src/internal/build/host/connection-drain-plugin.ts",
  "sandbox-shutdown": "src/internal/build/host/sandbox-shutdown-plugin.ts",
} as const;

async function measurePhase<T>(
  profiler: ApplicationBuildProfiler | undefined,
  name: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  return profiler === undefined ? operation() : profiler.measure(name, operation);
}

export interface RenderedDirectRoute {
  readonly handlerId: string;
  readonly head?: boolean;
  readonly kind: "http" | "ws";
  readonly method: string;
  readonly path: string;
}

export interface RenderedDirectTask {
  readonly handlerId: string;
  readonly nitroTaskName: string;
}

export interface RenderedDirectGraph {
  readonly routes: readonly RenderedDirectRoute[];
  readonly tasks: readonly RenderedDirectTask[];
  readonly virtual: ReadonlyMap<string, string>;
}

function renderPlainRouteConfigModule(configPath: string): string {
  const hostRouteRuntime = stringifyEsmImportSpecifier(
    resolvePackageSourceFilePath("src/routes/host-route-runtime.ts"),
  );
  return [
    `import data from ${stringifyEsmImportSpecifier(configPath)} with { type: "json" };`,
    `import { productionHostRouteRuntime } from ${hostRouteRuntime};`,
    "export default productionHostRouteRuntime(data);",
  ].join("\n");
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

function relativeImportSpecifier(fromDirectory: string, targetPath: string): string {
  const relativePath = relative(fromDirectory, targetPath).replaceAll("\\", "/");
  return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
}

async function writeWorkflowFileHandler(
  route: WorkflowHostRoute,
  workflowArtifacts: WorkflowArtifacts,
  workflowWorldPluginPath: string | undefined,
): Promise<string> {
  const directory = dirname(workflowArtifacts.workflowsPath);
  const handlerPath = workflowHandlerPath(workflowArtifacts);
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
                workflowWorldPluginPath === undefined
                  ? undefined
                  : relativeImportSpecifier(directory, workflowWorldPluginPath),
            },
      workflowsImportSpecifier: relativeImportSpecifier(directory, workflowArtifacts.workflowsPath),
    }),
  );
  return handlerPath;
}

export async function renderDirectRouteTable(
  table: HostRouteTable<"production">,
  input: {
    readonly appRoot: string;
    readonly artifactsConfig: ProductionRouteData;
    readonly artifactsConfigPath: string;
    readonly workflowArtifacts?: WorkflowArtifacts;
    readonly workflowWorldPluginPath?: string;
  },
): Promise<RenderedDirectGraph> {
  await mkdir(dirname(input.artifactsConfigPath), { recursive: true });
  await writeFile(input.artifactsConfigPath, JSON.stringify(input.artifactsConfig));

  const ensureWorkflowWorld = input.artifactsConfig.host !== "world";
  const virtual = new Map<string, string>([
    [ROUTE_CONFIG_ID, renderPlainRouteConfigModule(input.artifactsConfigPath)],
  ]);

  const addVirtual = (name: string, source: string): string => {
    const id = `#eve/${name}.mjs`;
    virtual.set(id, source);
    return id;
  };

  const routes: RenderedDirectRoute[] = [];
  for (const route of table.routes) {
    switch (route.kind) {
      case "channel": {
        const routeKey = `${route.method} ${route.path}`;
        const name = `channel/${routeKey}`;
        if (route.method === "WEBSOCKET") {
          routes.push({
            handlerId: addVirtual(
              name,
              renderChannelWebSocketHandler(routeKey, { ensureWorkflowWorld }),
            ),
            kind: "ws",
            method: "WEBSOCKET",
            path: route.path,
          });
          break;
        }
        routes.push({
          handlerId: addVirtual(
            name,
            renderChannelHandler({
              ...(route.builtInHealth === true && {
                builtInHealth: true,
                ...(route.channelName !== undefined && { channelName: route.channelName }),
              }),
              ensureWorkflowWorld,
              routeKey,
            }),
          ),
          ...(route.method === "GET" && { head: false }),
          kind: "http",
          method: route.method,
          path: route.path,
        });
        break;
      }
      case "channel-preflight":
        routes.push({
          handlerId: addVirtual(
            `channel/OPTIONS ${route.path}`,
            renderChannelPreflightHandler({ urlPath: route.path }),
          ),
          kind: "http",
          method: "OPTIONS",
          path: route.path,
        });
        break;
      case "connection-event":
        routes.push({
          handlerId: addVirtual(
            `route${route.path}`,
            renderHostHandler({
              context: { connectionName: route.connectionName },
              ensureWorkflowWorld,
              handlerExport: "handleConnectionEventRequest",
              modulePath: "src/routes/connection-events.ts",
            }),
          ),
          kind: "http",
          method: route.method,
          path: route.path,
        });
        break;
      case "schedule-consumer":
        routes.push({
          handlerId: addVirtual(
            `route${route.path}`,
            renderHostHandler({
              ensureWorkflowWorld,
              handlerExport: "handleScheduleCollectionConsumer",
              modulePath: "src/routes/schedule-collection-consumer.ts",
            }),
          ),
          kind: "http",
          method: route.method,
          path: route.path,
        });
        break;
      case "world-queue":
        routes.push({
          handlerId: addVirtual(
            `route${route.path}`,
            renderHostHandler({
              ensureWorkflowWorld: false,
              handlerExport: "handleWorldQueueRequest",
              modulePath: "src/routes/world-runtime.ts",
            }),
          ),
          kind: "http",
          method: route.method,
          path: route.path,
        });
        break;
      case "workflow-backlog": {
        const modulePaths = resolveWorkflowBacklogModulePaths(input.appRoot);
        if (modulePaths === undefined) break;
        routes.push({
          handlerId: addVirtual(
            `route${WORKFLOW_BACKLOG_PATH}`,
            renderWorkflowBacklogHandler(modulePaths),
          ),
          kind: "http",
          method: route.method,
          path: route.path,
        });
        break;
      }
      case "workflow": {
        if (input.workflowArtifacts === undefined) {
          throw new Error("Workflow route requires built workflow artifacts.");
        }
        const handlerPath = await writeWorkflowFileHandler(
          route,
          input.workflowArtifacts,
          input.workflowWorldPluginPath,
        );
        routes.push({
          handlerId: handlerPath,
          kind: "http",
          method: "ALL",
          path: route.path,
        });
        break;
      }
      default: {
        const unexpected: never = route;
        throw new Error(
          `Direct production host cannot render route kind "${String((unexpected as { readonly kind?: unknown }).kind)}".`,
        );
      }
    }
  }

  const tasks: RenderedDirectTask[] = [];
  for (const task of table.scheduleTasks) {
    const digest = createHash("sha256").update(task.taskName).digest("hex").slice(0, 16);
    const handlerId = addVirtual(
      `schedule-task/${digest}`,
      renderScheduleTaskModule({ ...task, ensureWorkflowWorld }),
    );
    tasks.push({ handlerId, nitroTaskName: task.nitroTaskName });
  }

  return { routes, tasks, virtual };
}

async function renderDirectGraph(
  spec: HostSpec,
  workflowArtifacts: WorkflowArtifacts | undefined,
): Promise<RenderedDirectGraph> {
  const { locations } = spec;
  const rendered = await renderDirectRouteTable(spec.routes, {
    appRoot: locations.appRoot,
    artifactsConfig: createProductionNitroArtifactsConfig(locations.appRoot, {
      agentId: spec.agentId,
      host: spec.host,
      legacyAgentNames: spec.legacyAgentNames,
    }),
    artifactsConfigPath: join(locations.buildDir, "eve-route-config.json"),
    workflowArtifacts,
    workflowWorldPluginPath: locations.compiledArtifacts.workflowWorldPluginPath,
  });
  const virtual = new Map(rendered.virtual);
  virtual.set(
    EVE_RUNTIME_PLUGIN_ID,
    createRuntimePluginSource(spec.runtime, locations.compiledArtifacts),
  );
  virtual.set(DIRECT_SERVER_CORE_ID, renderServerCoreSource(spec, rendered.routes, rendered.tasks));
  return { routes: rendered.routes, tasks: rendered.tasks, virtual };
}

function renderServerCoreSource(
  spec: HostSpec,
  routes: readonly RenderedDirectRoute[],
  tasks: readonly RenderedDirectTask[],
): string {
  const directRuntimeImport = stringifyEsmImportSpecifier(
    resolvePackageSourceFilePath("src/internal/build/host/production-runtime.ts"),
  );
  const pluginImports: string[] = [
    `import eveRuntimePlugin from ${JSON.stringify(EVE_RUNTIME_PLUGIN_ID)};`,
  ];
  const pluginCalls: string[] = ["eveRuntimePlugin(app);"];

  const activePlugins = spec.runtimePlugins.filter(
    (
      plugin,
    ): plugin is Exclude<
      HostRuntimePlugin,
      "instrumentation" | "skill-files" | "timezone-schedules"
    > =>
      plugin !== "instrumentation" && plugin !== "skill-files" && plugin !== "timezone-schedules",
  );
  activePlugins.forEach((plugin, index) => {
    const ident = `runtimePlugin${index}`;
    const target = stringifyEsmImportSpecifier(
      resolvePackageSourceFilePath(EVE_RUNTIME_PLUGIN_PATHS[plugin]),
    );
    pluginImports.push(`import ${ident} from ${target};`);
    pluginCalls.push(`${ident}(app);`);
  });

  const routeImports: string[] = [];
  const httpRouteEntries: string[] = [];
  const wsRouteEntries: string[] = [];
  routes.forEach((route, index) => {
    const ident = `routeHandler${index}`;
    const specifier = route.handlerId.startsWith("#eve/")
      ? JSON.stringify(route.handlerId)
      : stringifyEsmImportSpecifier(route.handlerId);
    routeImports.push(`import ${ident} from ${specifier};`);
    if (route.kind === "ws") {
      wsRouteEntries.push(`  { path: ${JSON.stringify(route.path)}, handler: ${ident} },`);
    } else {
      const headField = route.head === false ? ", head: false" : "";
      httpRouteEntries.push(
        `  { method: ${JSON.stringify(route.method)}, path: ${JSON.stringify(route.path)}${headField}, handler: ${ident} },`,
      );
    }
  });

  const taskRegistrations = tasks.map(
    (task) =>
      `app.registerTask(${JSON.stringify(task.nitroTaskName)}, () => import(${JSON.stringify(task.handlerId)}).then((mod) => mod.default));`,
  );

  const nodeSchedules =
    spec.preset !== "vercel" && spec.routes.scheduleTasks.length > 0
      ? spec.routes.scheduleTasks.map((task) => ({
          cron: task.cron,
          nitroTaskName: task.nitroTaskName,
          ...(task.timezone !== undefined && { timezone: task.timezone }),
        }))
      : [];

  const scheduleNames = tasks.map((task) => task.nitroTaskName);

  return [
    `import { createDirectApp, createDirectNodeMiddleware, createDirectRouter, handleVercelScheduleRequest, installDirectSchedules, installDirectSkillFiles, startDirectNodeServer } from ${directRuntimeImport};`,
    ...pluginImports,
    ...routeImports,
    "",
    "export const app = createDirectApp();",
    ...pluginCalls,
    ...taskRegistrations,
    ...(nodeSchedules.length > 0
      ? [`installDirectSchedules(app, ${JSON.stringify(nodeSchedules)});`]
      : []),
    "",
    "export function initSkillFiles(serverDir) {",
    "  installDirectSkillFiles(serverDir);",
    "}",
    "",
    "const router = createDirectRouter({",
    "  httpRoutes: [",
    ...httpRouteEntries,
    "  ],",
    "  wsRoutes: [",
    ...wsRouteEntries,
    "  ],",
    "});",
    "",
    `const scheduledTaskNames = new Set(${JSON.stringify(scheduleNames)});`,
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

function createVirtualModulesPlugin(virtual: ReadonlyMap<string, string>): Plugin {
  const filter = [...virtual.keys()].map((id) => exactRegex(id));
  return {
    name: "eve:virtual-modules",
    resolveId: {
      filter: { id: filter },
      handler(source) {
        return virtual.has(source) ? source : null;
      },
    },
    load: {
      filter: { id: filter },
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
  const firstRule = Object.values(spec.vercel?.functionRules ?? {})[0];
  return firstRule?.environment ?? { WORKFLOW_PRECONDITION_GUARD: "1" };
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

  const configRoutes: Array<Record<string, unknown>> = [{ handle: "filesystem" }];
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
          compiledArtifactsBootstrapPath: locations.compiledArtifacts.bootstrapPath,
          extensionMounts: spec.extensionMounts,
          extensionOverridePaths: spec.extensionOverridePaths,
          outDir: locations.workflowBuildDir,
          inlineSourcemap: false,
          rootDir: resolvePackageRoot(),
          workflowVm: spec.workflowVm,
        }).build(),
      );

  const { graph, hostPlugins } = await measurePhase(profiler, "direct.prepare", async () => {
    const builtGraph = await renderDirectGraph(spec, workflowArtifacts);
    const builtHostPlugins = createHostPlugins({
      appRoot: locations.appRoot,
      authoredPackageRoot: spec.authored.packageRoot,
      externals: spec.externals,
      extensionMounts: spec.extensionMounts,
      extensionOverridePaths: spec.extensionOverridePaths,
      instrumentationSourcePaths: locations.compiledArtifacts.instrumentationSourcePaths,
      hostBundledPackageRoots: locations.compiledArtifacts.hostBundledPackageRoots,
      runtimeModules: isWorldHost
        ? [locations.compiledArtifacts.bootstrapPath]
        : [
            locations.compiledArtifacts.bootstrapPath,
            locations.compiledArtifacts.workflowWorldPluginPath,
          ],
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

  const instrumentationPath = locations.compiledArtifacts.instrumentationPluginPath;
  const hasInstrumentation = instrumentationPath !== undefined;
  const input: Record<string, string> = { "server-app": DIRECT_SERVER_CORE_ID };
  if (hasInstrumentation) {
    input.instrumentation = instrumentationPath;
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
        createVirtualModulesPlugin(graph.virtual),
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
