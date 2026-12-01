import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  comparePaths,
  createDiskSkillFileSource,
  MAX_SKILL_FILE_BYTES,
  type SkillFilesIndex,
  type SkillFilesIndexEntry,
} from "#channel/skill-files.js";

import { createNitro } from "nitro/builder";
import type { LoadConfigOptions, Nitro, NitroConfig } from "nitro/types";

import {
  resolvePackageRoot,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
  WORKFLOW_MODULE_SPECIFIERS,
} from "#internal/application/package.js";
import type { GeneratedCompiledArtifactsFiles } from "#internal/application/compiled-artifacts.js";
import {
  createDevelopmentNitroArtifactsConfig,
  createProductionNitroArtifactsConfig,
} from "#internal/nitro/host/artifacts-config.js";
import { resolveRolldownPackageDir } from "#internal/bundler/rolldown.js";
import { onVendoredDependencyLog } from "#internal/bundler/vendored-dependency-log.js";
import { createHostNoExternals } from "#internal/nitro/host/externals-policy.js";
import { createHostPlugins } from "#internal/nitro/host/host-plugins.js";
import { type HostNitroRoutes, renderHostRoutes } from "#internal/nitro/host/host-routes.js";
import type { HostRuntime, HostRuntimePlugin, HostSpec } from "#internal/nitro/host/host-spec.js";
import { createInstrumentationEntry } from "#internal/nitro/host/instrumentation-entry.js";
import {
  type WorkflowArtifacts,
  WorkflowBundleBuilder,
} from "#internal/workflow-bundle/builder.js";

const INSTRUMENTATION_ALIAS_PATHS = {
  "eve/instrumentation": "src/public/instrumentation/index.ts",
  "eve/instrumentation/otel": "src/public/instrumentation/otel.ts",
} as const;

const EVE_NITRO_BUILDER = "rolldown";
const EVE_RUNTIME_PLUGIN_ID = "#eve/runtime";
const TIMEZONE_SCHEDULES_PLUGIN_ID = "#eve/timezone-schedules.mjs";

const EVE_NITRO_COMPATIBILITY_DATE = "2026-11-03";

function createNitroLoadOptions(buildDir: string): LoadConfigOptions {
  return {
    c12: { configFile: join(buildDir, "nitro.config"), packageJson: false, rcFile: false },
    dotenv: false,
  };
}

export async function createHostNitro(spec: HostSpec): Promise<Nitro> {
  const { locations } = spec;
  const runtimePlugins = new Set(spec.runtimePlugins);
  const workflowArtifacts = await new WorkflowBundleBuilder({
    agentName: spec.agentName,
    appRoot: locations.appRoot,
    authoredWorkflowModules: locations.compiledArtifacts.authoredWorkflowModules,
    compiledArtifactsBootstrapPath: locations.compiledArtifacts.bootstrapPath,
    extensionMounts: spec.extensionMounts,
    extensionOverridePaths: spec.extensionOverridePaths,
    outDir: locations.workflowBuildDir,
    inlineSourcemap: spec.development,
    rootDir: resolvePackageRoot(),
  }).build();
  const skillFilesPlugin = runtimePlugins.has("skill-files")
    ? await writeSkillFilesPlugin({
        skills: spec.skills,
        skillsRoot: locations.skillsRoot,
        stagingDirectory: join(locations.buildDir, "eve-skill-files"),
      })
    : undefined;
  const routes = await renderHostRoutes(spec.routes, {
    artifactsConfig: spec.development
      ? createDevelopmentNitroArtifactsConfig({
          appRoot: locations.appRoot,
          configuredWorld: spec.world,
        })
      : createProductionNitroArtifactsConfig(locations.appRoot),
    artifactsConfigPath: join(locations.buildDir, "eve-route-config.json"),
    workflowArtifacts,
    workflowWorldPluginPath: locations.compiledArtifacts.workflowWorldPluginPath,
    timezoneRunner: runtimePlugins.has("timezone-schedules"),
  });
  const timezoneSchedulesConfigPath = join(locations.buildDir, "eve-timezone-schedules.json");
  const timezoneSchedulesPlugin = runtimePlugins.has("timezone-schedules")
    ? createTimezoneSchedulesPlugin(timezoneSchedulesConfigPath)
    : undefined;

  const nitro = await createNitro(
    toNitroConfig(spec, { routes, skillFilesPlugin, timezoneSchedulesPlugin, workflowArtifacts }),
    createNitroLoadOptions(locations.buildDir),
  );
  if (timezoneSchedulesPlugin !== undefined) {
    if (nitro.options.preset !== "node-server") {
      await nitro.close().catch(() => undefined);
      throw new Error(
        `Schedule timezones require the node-server or Vercel host. The "${nitro.options.preset}" Nitro preset is not supported. Build for Node and run with eve start, or deploy to Vercel.`,
      );
    }
    await writeFile(
      timezoneSchedulesConfigPath,
      JSON.stringify(spec.routes.scheduleTasks.filter((task) => task.timezone !== undefined)),
    );
  }
  return nitro;
}

function createTimezoneSchedulesPlugin(configPath: string): string {
  return [
    `import data from ${stringifyNitroDataImportSpecifier("text", configPath)};`,
    `import { installTimezoneSchedules } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/internal/nitro/host/timezone-schedules-runtime.ts"))};`,
    "export default function timezoneSchedulesPlugin(app) { installTimezoneSchedules(app, JSON.parse(data)); }",
  ].join("\n");
}

function toNitroConfig(
  spec: HostSpec,
  built: {
    readonly routes: HostNitroRoutes;
    readonly skillFilesPlugin: string | undefined;
    readonly timezoneSchedulesPlugin: string | undefined;
    readonly workflowArtifacts: WorkflowArtifacts;
  },
): NitroConfig {
  const { compiledArtifacts, ...locations } = spec.locations;
  const instrumentationEntry =
    compiledArtifacts.instrumentationPluginPath === undefined
      ? undefined
      : createInstrumentationEntry(compiledArtifacts.instrumentationPluginPath);

  return {
    ...built.routes,
    alias: {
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
    },
    buildDir: locations.buildDir,
    builder: EVE_NITRO_BUILDER,
    buildPlugins: createHostPlugins({
      appRoot: locations.appRoot,
      authoredPackageRoot: spec.authored.packageRoot,
      loadPackageModulesNatively: spec.development && !import.meta.url.endsWith(".ts"),
      externals: spec.externals,
      extensionMounts: spec.extensionMounts,
      extensionOverridePaths: spec.extensionOverridePaths,
      instrumentationEntryPlugin: instrumentationEntry?.plugin,
      instrumentationSourcePaths: compiledArtifacts.instrumentationSourcePaths,
      hostBundledPackageRoots: compiledArtifacts.hostBundledPackageRoots,
      runtimeModules: [compiledArtifacts.bootstrapPath, compiledArtifacts.workflowWorldPluginPath],
      workflowArtifacts: built.workflowArtifacts,
    }),
    compatibilityDate: EVE_NITRO_COMPATIBILITY_DATE,
    deps: { install: false, paths: { rolldown: resolveRolldownPackageDir() } },
    dev: spec.development,
    features: { websocket: spec.websocket },
    ...(instrumentationEntry && {
      inlineDynamicImports: instrumentationEntry.inlineDynamicImports,
    }),
    logLevel: spec.development ? 1 : undefined,
    logging: spec.development ? undefined : { compressedSizes: false },
    modules: instrumentationEntry ? [instrumentationEntry.module] : [],
    noExternals: createHostNoExternals(built.workflowArtifacts.stepTargets, spec.extensionMounts),
    output: { dir: locations.outputDir },
    plugins: [
      EVE_RUNTIME_PLUGIN_ID,
      ...spec.runtimePlugins.map((plugin) => resolveRuntimePluginPath(plugin, compiledArtifacts)),
    ],
    preset: spec.preset,
    publicAssets: [],
    renderer: false,
    rolldownConfig: {
      checks: { bundlerTimings: false },
      onLog: onVendoredDependencyLog,
      output: { sourcemapIgnoreList: /node_modules/ },
      transform: {
        define: { __dirname: "import.meta.dirname", __filename: "import.meta.filename" },
      },
      tsconfig: spec.authored.tsconfig,
      ...(!spec.development && { experimental: { attachDebugInfo: "none" as const } }),
    },
    rootDir: locations.appRoot,
    scanDirs: [],
    serverDir: false,
    serverEntry: false,
    traceDeps: [...spec.externals.traceDeps],
    typescript: { tsconfigPaths: false },
    vercel: spec.vercel,
    virtual: {
      ...built.routes.virtual,
      [EVE_RUNTIME_PLUGIN_ID]: createRuntimePluginSource(spec.runtime, compiledArtifacts),
      ...(built.timezoneSchedulesPlugin !== undefined && {
        [TIMEZONE_SCHEDULES_PLUGIN_ID]: built.timezoneSchedulesPlugin,
      }),
      ...(built.skillFilesPlugin !== undefined && {
        [SKILL_FILES_PLUGIN_ID]: built.skillFilesPlugin,
      }),
    },
  };
}

const EVE_RUNTIME_PLUGIN_PATHS = {
  "connection-drain": "src/internal/nitro/host/connection-drain-plugin.ts",
  "local-schedules": "src/internal/nitro/host/local-schedules-runtime-plugin.ts",
  "sandbox-shutdown": "src/internal/nitro/host/sandbox-shutdown-plugin.ts",
} as const;

function resolveRuntimePluginPath(
  plugin: HostRuntimePlugin,
  compiledArtifacts: HostSpec["locations"]["compiledArtifacts"],
): string {
  switch (plugin) {
    case "instrumentation":
      if (compiledArtifacts.instrumentationPluginPath === undefined) {
        throw new Error("Instrumented host has no instrumentation plugin.");
      }
      return compiledArtifacts.instrumentationPluginPath;
    case "skill-files":
      return SKILL_FILES_PLUGIN_ID;
    case "timezone-schedules":
      return TIMEZONE_SCHEDULES_PLUGIN_ID;
    default:
      return resolvePackageSourceFilePath(EVE_RUNTIME_PLUGIN_PATHS[plugin]);
  }
}

const SKILL_FILES_PLUGIN_ID = "#eve/skill-files";

function createRuntimePluginSource(
  runtime: HostRuntime,
  compiledArtifacts: Pick<
    GeneratedCompiledArtifactsFiles,
    "bootstrapPath" | "workflowWorldPluginPath"
  >,
): string {
  const source = (path: string) => stringifyEsmImportSpecifier(resolvePackageSourceFilePath(path));
  return [
    "// Generated by eve. Do not edit by hand.",
    `import ${stringifyEsmImportSpecifier(compiledArtifacts.bootstrapPath)};`,
    `import ${stringifyEsmImportSpecifier(compiledArtifacts.workflowWorldPluginPath)};`,
    `import { closeWorkflowWorld } from ${source("src/execution/install-workflow-world.ts")};`,
    ...(runtime.localTracing
      ? [
          `import { installLocalTracing } from ${source("src/internal/nitro/host/local-tracing-runtime.ts")};`,
        ]
      : []),
    ...(runtime.workflowSandbox
      ? [
          `import { installWorkflowSandboxRuntime } from ${source("src/internal/nitro/host/workflow-sandbox-runtime.ts")};`,
        ]
      : []),
    "",
    "export default function eveRuntimePlugin(nitroApp) {",
    '  nitroApp.hooks.hook("close", closeWorkflowWorld);',
    ...(runtime.localTracing ? ["  installLocalTracing(nitroApp);"] : []),
    ...(runtime.workflowSandbox ? ["  installWorkflowSandboxRuntime();"] : []),
    "}",
    "",
  ].join("\n");
}

async function writeSkillFilesPlugin(input: {
  readonly skills: readonly string[];
  readonly skillsRoot: string;
  readonly stagingDirectory: string;
}): Promise<string> {
  const source = createDiskSkillFileSource(resolve(input.skillsRoot));
  const filesDirectory = join(input.stagingDirectory, "files");
  await rm(input.stagingDirectory, { force: true, recursive: true });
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

  const indexPath = join(input.stagingDirectory, "index.json");
  await writeFile(indexPath, JSON.stringify({ skills } satisfies SkillFilesIndex));
  return [
    "// Generated by eve. Do not edit by hand.",
    `import index from ${stringifyNitroDataImportSpecifier("text", indexPath)};`,
    `import { installBundledSkillFiles } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/channel/skill-files.ts"))};`,
    "const files = {",
    ...[...shipped].map(
      (sha256) =>
        `  ${JSON.stringify(sha256)}: () => import(${stringifyNitroDataImportSpecifier("bytes", join(filesDirectory, sha256))}),`,
    ),
    "};",
    "export default function installSkillFilesPlugin() {",
    "  installBundledSkillFiles({ index, read: async (sha256) => (await files[sha256]()).default });",
    "}",
    "",
  ].join("\n");
}
