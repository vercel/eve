import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Plugin } from "rolldown";
import { atomicWriteFile } from "#shared/atomic-write-file.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import { compareFrameworkWorkflowFilenames } from "#internal/workflow-build/workflow-file-identity.js";

import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import type { ExtensionMountMetadata } from "#shared/host-metadata.js";
import {
  resolvePackageSourceDirectoryPath,
  resolveWorkflowModulePath,
} from "#internal/application/package.js";
import { findAuthoredPackageRoot } from "#internal/authored-package-boundary.js";
import {
  createAuthoredPlugins,
  resolveAuthoredTsConfigPath,
} from "#internal/bundler/authored-plugins.js";
import { createExtensionMountPlugin } from "#internal/bundler/extension-mount-plugin.js";
import {
  type AuthoredWorkflowModules,
  bundleFinalWorkflowOutput,
  collectWorkflowInputFiles,
  composeWorkflowDriverCode,
  mergeWorkflowManifest,
  convertClassesManifest,
  convertStepsManifest,
  convertWorkflowsManifest,
  createEvePackageImportsPlugin,
  createWorkflowImport,
  createWorkflowNodeBuiltinGuardPlugin,
  createWorkflowDriverAliasPlugin,
  createWorkflowTransformPlugin,
  createWorkflowVirtualEntryPlugin,
  WORKFLOW_SOURCE_EXTENSIONS,
  WORKFLOW_VIRTUAL_ENTRY_ID,
  type WorkflowBundleBuilderConfig,
  type WorkflowBundleBuilderOptions,
  type WorkflowBundleCreateWorkflowsBundleOptions,
  type WorkflowBundleCreateWorkflowsBundleResult,
  type WorkflowBundleDiscoveredEntries,
} from "#internal/workflow-build/builder-support.js";
import { buildSingleRolldownChunk } from "#internal/bundler/rolldown.js";
import { onVendoredDependencyLog } from "#internal/bundler/vendored-dependency-log.js";
import {
  type DriverChunk,
  resolveInstalledEveRoot,
  reuseFrameworkDriverChunk,
} from "#internal/workflow-build/framework-driver-cache.js";
import {
  type NitroStepEntrypointDiscoveredEntries,
  writeNitroStepEntrypoint,
} from "#internal/workflow-build/nitro-step-entry.js";
import {
  findWorkflowPatterns,
  type WorkflowManifest,
} from "#internal/workflow-build/workflow-builders.js";
import { deriveEveWorkflowQueueNamespace } from "#hosts/workflow/runtime/queue-namespace.js";

export interface WorkflowArtifacts {
  readonly quickjsAssetsDir?: string;
  readonly stepTargets: readonly string[];
  readonly stepsPath: string;
  readonly workflowsPath: string;
}

export class WorkflowBundleBuilder {
  readonly #authoredWorkflowModules: AuthoredWorkflowModules;
  readonly #compiledArtifactsBootstrapPath: string;
  readonly #extensionMounts: readonly ExtensionMountMetadata[];
  readonly #extensionOverridePaths: ReadonlyMap<string, string>;
  readonly #outDir: string;
  readonly #queueNamespace: string;
  readonly #inlineSourcemap: boolean;
  readonly #workflowVm: AgentWorkflowVmDefinition | undefined;
  protected readonly config: WorkflowBundleBuilderConfig;

  constructor(options: WorkflowBundleBuilderOptions) {
    const dirs = [
      resolvePackageSourceDirectoryPath("src/backcompat"),
      resolvePackageSourceDirectoryPath("src/hosts/workflow"),
    ];
    if (options.includeTestFixtures === true) {
      dirs.push(resolvePackageSourceDirectoryPath("src/testing"));
    }
    this.config = {
      dirs,
      projectRoot: options.appRoot,
      workingDir: options.rootDir,
    };

    this.#authoredWorkflowModules = options.authoredWorkflowModules ?? {
      directiveModules: [],
      workflowModules: [],
    };
    this.#compiledArtifactsBootstrapPath = options.compiledArtifactsBootstrapPath;
    this.#extensionMounts = options.extensionMounts ?? [];
    this.#extensionOverridePaths = options.extensionOverridePaths ?? new Map();
    this.#outDir = options.outDir;
    this.#queueNamespace = deriveEveWorkflowQueueNamespace(options.agentName);
    this.#inlineSourcemap = options.inlineSourcemap ?? true;
    this.#workflowVm = options.workflowVm;
  }

  async build(): Promise<WorkflowArtifacts> {
    const frameworkInputFiles = await this.#getBuildInputFiles();

    if (frameworkInputFiles.length === 0) {
      throw new Error(
        `Expected framework workflow source files under eve's backcompat or hosts/workflow source directories.`,
      );
    }

    await mkdir(this.#outDir, { recursive: true });
    const frameworkEntries = await this.discoverEntries(frameworkInputFiles);
    const appEntries = this.#authoredWorkflowModules;
    const stepsPath = join(this.#outDir, "steps.mjs");
    const workflowsPath = join(this.#outDir, "workflows.mjs");
    const { manifest: stepsManifest, stepTargets } = await writeNitroStepEntrypoint({
      builtinsPath: resolveWorkflowModulePath("workflow/internal/builtins"),
      discoveredEntries: mergeStepEntries(frameworkEntries, appEntries),
      extensionMounts: this.#extensionMounts,
      outfile: stepsPath,
      projectRoot: this.transformProjectRoot,
      sideEffectFiles: [this.#compiledArtifactsBootstrapPath],
    });
    const { manifest: workflowsManifest, quickjsAssetsDir } = await this.createWorkflowsBundle({
      appWorkflowFiles: appEntries.workflowModules,
      frameworkSerdeFiles: frameworkEntries.discoveredSerdeFiles,
      frameworkWorkflowFiles: frameworkEntries.discoveredWorkflows,
      outfile: workflowsPath,
      stepRegistrationsPath: stepsPath,
    });

    await this.createManifest({
      workflowBundlePath: workflowsPath,
      manifestDir: this.#outDir,
      manifest: {
        steps: {
          ...stepsManifest.steps,
          ...workflowsManifest.steps,
        },
        workflows: {
          ...stepsManifest.workflows,
          ...workflowsManifest.workflows,
        },
        classes: {
          ...stepsManifest.classes,
          ...workflowsManifest.classes,
        },
      },
    });

    return {
      ...(quickjsAssetsDir !== undefined && { quickjsAssetsDir }),
      stepTargets,
      stepsPath,
      workflowsPath,
    };
  }

  protected get transformProjectRoot(): string {
    return this.config.projectRoot ?? this.config.workingDir;
  }

  protected get authoredPackageRoot(): string {
    return findAuthoredPackageRoot(this.transformProjectRoot) ?? this.transformProjectRoot;
  }

  protected async getInputFiles(): Promise<string[]> {
    const roots = this.config.dirs.map((dir) => resolve(this.config.workingDir, dir));
    const files = await Promise.all(roots.map((root) => collectWorkflowInputFiles(root)));
    const bundleRoot = resolvePackageSourceDirectoryPath("src/internal/workflow-build");
    const builtins = resolveWorkflowModulePath("workflow/internal/builtins");
    return files
      .flat()
      .filter((file) => file !== builtins && !isPathInsideOrEqual(file, bundleRoot));
  }

  protected async discoverEntries(
    inputs: readonly string[],
  ): Promise<WorkflowBundleDiscoveredEntries> {
    const discovered: WorkflowBundleDiscoveredEntries = {
      discoveredSerdeFiles: [],
      discoveredSteps: [],
      discoveredWorkflows: [],
    };

    const entries = await mapConcurrent(inputs, async (filePath) => {
      const source = await readFile(filePath, "utf8");
      const patterns = await findWorkflowPatterns(filePath, source);
      return { filePath, patterns };
    });

    for (const { filePath, patterns } of entries) {
      if (patterns.hasUseStep) discovered.discoveredSteps.push(filePath);
      if (patterns.hasUseWorkflow) discovered.discoveredWorkflows.push(filePath);
      if (patterns.hasSerde) discovered.discoveredSerdeFiles.push(filePath);
    }

    return discovered;
  }

  protected async createWorkflowsBundle({
    appWorkflowFiles,
    frameworkSerdeFiles,
    frameworkWorkflowFiles,
    outfile,
    stepRegistrationsPath,
  }: WorkflowBundleCreateWorkflowsBundleOptions): Promise<WorkflowBundleCreateWorkflowsBundleResult> {
    const manifest: WorkflowManifest = {};
    const installedEveRoot = resolveInstalledEveRoot();
    const chunks = await mapConcurrent(
      [
        {
          label: "framework",
          serdeFiles: frameworkSerdeFiles,
          workflowFiles: frameworkWorkflowFiles,
        },
        { label: "app", serdeFiles: [], workflowFiles: appWorkflowFiles },
      ],
      async (layer) =>
        layer.label === "framework" && installedEveRoot !== undefined
          ? await reuseFrameworkDriverChunk(
              {
                eveRoot: installedEveRoot,
                inlineSourcemap: this.#inlineSourcemap,
                inputFiles: [...layer.workflowFiles, ...layer.serdeFiles],
                packageRoot: this.authoredPackageRoot,
                projectRoot: this.transformProjectRoot,
                workingDir: this.config.workingDir,
              },
              async (graphPlugin) =>
                await this.#buildDriverChunk({ ...layer, authoredTsConfig: false, graphPlugin }),
            )
          : await this.#buildDriverChunk({ ...layer, authoredTsConfig: true }),
    );
    for (const chunk of chunks) mergeWorkflowManifest(manifest, chunk.manifest);
    const workflowCode = composeWorkflowDriverCode(chunks.map((chunk) => chunk.code));

    const { quickjsAssetsDir } = await bundleFinalWorkflowOutput({
      appRoot: this.config.projectRoot,
      code: workflowCode,
      outfile,
      queueNamespace: this.#queueNamespace,
      stepRegistrationsPath,
      workflowVm: this.#workflowVm,
    });

    return { manifest, ...(quickjsAssetsDir !== undefined && { quickjsAssetsDir }) };
  }

  async #buildDriverChunk(options: {
    authoredTsConfig: boolean;
    graphPlugin?: Plugin;
    label: string;
    serdeFiles: readonly string[];
    workflowFiles: readonly string[];
  }): Promise<DriverChunk> {
    const manifest: WorkflowManifest = {};
    const workflowFiles = [...options.workflowFiles].sort(compareFrameworkWorkflowFilenames);
    const workflowFileSet = new Set(workflowFiles);
    const serdeOnlyFiles = [...options.serdeFiles]
      .sort(compareFrameworkWorkflowFilenames)
      .filter((filePath) => !workflowFileSet.has(filePath));
    if (workflowFiles.length === 0 && serdeOnlyFiles.length === 0) return { code: "", manifest };

    const virtualEntrySource = [
      ...workflowFiles.map((filePath) => createWorkflowImport(filePath, this.config.workingDir)),
      ...serdeOnlyFiles.map((filePath) => createWorkflowImport(filePath, this.config.workingDir)),
    ].join("\n");
    const isAppLayer = options.label === "app";
    const interimBundle = await buildSingleRolldownChunk(`${options.label} workflow driver chunk`, {
      cwd: this.config.workingDir,
      onLog(level, log, defaultHandler) {
        if (level === "warn" && log.code === "UNRESOLVED_IMPORT") {
          throw new Error(`Cannot build workflow bundle: ${log.message}`);
        }
        onVendoredDependencyLog(level, log, defaultHandler);
      },
      input: WORKFLOW_VIRTUAL_ENTRY_ID,
      platform: "neutral",
      plugins: [
        createWorkflowVirtualEntryPlugin(virtualEntrySource),
        createWorkflowDriverAliasPlugin(this.config.workingDir),
        createEvePackageImportsPlugin(this.config.workingDir),
        createWorkflowTransformPlugin({
          extensionMounts: isAppLayer ? this.#extensionMounts : undefined,
          manifest,
          projectRoot: this.transformProjectRoot,
          sideEffectFiles: [...workflowFiles, ...serdeOnlyFiles],
        }),
        ...(isAppLayer
          ? [
              createExtensionMountPlugin(this.#extensionMounts, this.#extensionOverridePaths, {
                bindHandles: true,
              }),
            ]
          : []),
        ...createAuthoredPlugins({
          authoredSourceOnly: true,
          extensions: WORKFLOW_SOURCE_EXTENSIONS,
          packageRoot: this.authoredPackageRoot,
        }),
        createWorkflowNodeBuiltinGuardPlugin(),
        options.graphPlugin,
      ],
      resolve: {
        conditionNames: ["eve-source", "workflow"],
        extensions: [...WORKFLOW_SOURCE_EXTENSIONS],
        mainFields: ["module", "main"],
      },
      tsconfig: options.authoredTsConfig
        ? resolveAuthoredTsConfigPath(this.authoredPackageRoot)
        : false,
      output: {
        comments: false,
        format: "cjs",
        sourcemap: this.#inlineSourcemap ? "inline" : false,
      },
    });
    return { code: interimBundle.code, manifest };
  }

  protected async createManifest({
    manifest,
    manifestDir,
  }: {
    manifest: WorkflowManifest;
    manifestDir: string;
    workflowBundlePath: string;
  }): Promise<string | undefined> {
    const output = {
      version: "1.0.0",
      steps: convertStepsManifest(manifest.steps),
      workflows: convertWorkflowsManifest(manifest.workflows),
      classes: convertClassesManifest(manifest.classes),
    };
    const manifestJson = JSON.stringify(output, null, 2);

    await mkdir(manifestDir, { recursive: true });
    await atomicWriteFile(join(manifestDir, "manifest.json"), manifestJson);
    return manifestJson;
  }

  async #getBuildInputFiles(): Promise<string[]> {
    return await this.getInputFiles();
  }
}

function mergeStepEntries(
  framework: WorkflowBundleDiscoveredEntries,
  app: AuthoredWorkflowModules,
): NitroStepEntrypointDiscoveredEntries {
  return {
    discoveredSerdeFiles: framework.discoveredSerdeFiles,
    discoveredSteps: [...new Set([...framework.discoveredSteps, ...app.directiveModules])],
  };
}
