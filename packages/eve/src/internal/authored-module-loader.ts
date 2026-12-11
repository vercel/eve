import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import type { Plugin } from "rolldown";

import { createAgentEntrySource } from "#compiler/agent-entry.js";
import { extensionOverridePaths, type HostBuildMetadata } from "#shared/host-metadata.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import {
  createAuthoredModuleBuildOptions,
  evaluatedBundleSourcemap,
} from "#internal/authored-module-build-options.js";
import { writeAuthoredModuleCacheFile } from "#internal/authored-module-cache.js";
import {
  computeAuthoredModuleCacheKey,
  createAuthoredModuleInputTracker,
  readAuthoredModuleDiskCache,
  writeAuthoredModuleDiskCache,
  type AuthoredModuleInputTracker,
} from "#internal/authored-module-disk-cache.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import {
  canonicalizePath,
  createExtensionMountPlugin,
  EXTENSION_CHUNK_DIRECTORY,
  parseExtensionMountId,
  resolveExtensionMountForId,
  tagExtensionMountId,
  type WorkflowExtensionMount,
} from "#internal/bundler/extension-mount-plugin.js";
import { createAuthoredModuleBundleError } from "#internal/authored-module-bundle.js";
import { createAuthoredModuleEvaluationError } from "#internal/authored-module-evaluation-error.js";
import { isInProcessCompile } from "#internal/in-process-compile-scope.js";
import {
  createAuthoredPlugins,
  resolveAuthoredTsConfigPath,
} from "#internal/bundler/authored-plugins.js";
import {
  createExtensionScopePlugin,
  createFixedMountScopePlugin,
} from "#internal/bundler/extension-scope-plugin.js";
import {
  RESOLVE_EXTENSIONS,
  createDistributionPackageBoundaryPlugin,
  createGenerationPackageBoundaryPlugin,
  type GenerationHostBundle,
  createRuntimeLoaderPackageBoundaryPlugin,
  findAuthoredPackageRoot,
  isNodeModulesPath,
  normalizeExternalDependencies,
  resolveAuthoredPackageRoot,
} from "#internal/authored-package-boundary.js";
import { expectObjectRecord, interopAuthoredModuleNamespace } from "#internal/authored-module.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolvePackageSourceFilePath } from "#internal/application/package.js";
import {
  buildSingleRolldownChunk,
  buildWithRolldown,
  type RolldownOutputChunk,
} from "#internal/bundler/rolldown.js";
import { createNodeEsmCompatBannerPlugin } from "#internal/node-esm-compat-banner.js";
import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import { prepareAuthoredWorkflowDirectives } from "#internal/workflow-build/authored-workflow-directives.js";
import {
  applyWorkflowTransform,
  isAuthoredApplicationModule,
  type WorkflowManifest,
} from "#internal/workflow-build/workflow-builders.js";

export const AUTHORED_BUNDLED_MODULE_EXTENSION = /\.[cm]?[jt]sx?$/;
export const AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH = join(
  "node_modules",
  ".cache",
  "eve",
  "authored-modules",
);

export interface ExtensionMountEntry {
  readonly config?: Record<string, unknown>;
  readonly declarationPath?: string;
  readonly mountSourcePath: string;
  readonly packageName: string;
  readonly sourceRoot: string;
  readonly specifier: string;
}

export interface AuthoredModuleLoadOptions {
  readonly appRoot?: string;
  readonly externalDependencies?: readonly string[];
  readonly extension?: {
    readonly mountId: string;
    readonly sourceRoot?: string;
    readonly entry?: ExtensionMountEntry;
    readonly ancestors?: readonly (ExtensionMountEntry & { readonly mountId: string })[];
    readonly evaluationId?: string;
  };
  readonly graph?: AuthoredModuleGraph;
}

const inFlightModuleLoads = new Map<string, Promise<Record<string, unknown>>>();

export function loadAuthoredModuleNamespace(
  modulePath: string,
  options: AuthoredModuleLoadOptions = {},
): Promise<Record<string, unknown>> {
  const cacheKey = resolve(modulePath);
  const inFlightKey = createInFlightModuleLoadKey(cacheKey, options);
  const inFlight = inFlightModuleLoads.get(inFlightKey);

  if (inFlight !== undefined) {
    return inFlight;
  }

  const loadPromise = (async () => {
    try {
      return await doLoadAuthoredModuleNamespace(modulePath, options);
    } finally {
      inFlightModuleLoads.delete(inFlightKey);
    }
  })();
  inFlightModuleLoads.set(inFlightKey, loadPromise);
  return loadPromise;
}

async function doLoadAuthoredModuleNamespace(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
): Promise<Record<string, unknown>> {
  const loadedModule = AUTHORED_BUNDLED_MODULE_EXTENSION.test(modulePath)
    ? await loadBundledAuthoredModule(modulePath, options)
    : await import(createFileImportSpecifier(modulePath));

  return expectObjectRecord(
    interopAuthoredModuleNamespace(loadedModule),
    `Expected "${modulePath}" to export a module namespace object.`,
  );
}

function createFileImportSpecifier(modulePath: string): string {
  const normalizedPath = modulePath.replaceAll("\\", "/");

  if (/^[A-Za-z]:\//.test(normalizedPath)) {
    return `file:///${encodeURI(normalizedPath)}`;
  }

  if (normalizedPath.startsWith("/")) {
    return `file://${encodeURI(normalizedPath)}`;
  }

  return normalizedPath;
}

export async function bundleAuthoredModuleCode(
  modulePath: string,
  options: AuthoredModuleLoadOptions = {},
): Promise<string> {
  return (await bundleAuthoredModuleChunk(modulePath, options)).code;
}

async function bundleAuthoredModuleChunk(
  modulePath: string,
  options: AuthoredModuleLoadOptions = {},
  tracker?: AuthoredModuleInputTracker,
): Promise<RolldownOutputChunk> {
  const packageRoot = resolveAuthoredPackageRoot(modulePath);
  const mount = options.extension?.entry;
  const mountId = options.extension?.mountId;
  const mountChain =
    mount === undefined
      ? []
      : [...(options.extension?.ancestors ?? []), { ...mount, mountId: mountId! }];
  const fixedExtensionMount =
    mount === undefined && mountId !== undefined && options.extension?.sourceRoot !== undefined
      ? { mountId, sourceRoot: options.extension.sourceRoot }
      : undefined;
  return await buildAuthoredModuleChunk(modulePath, options, {
    packageBoundaryPlugin: createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: normalizeExternalDependencies(options.externalDependencies),
      packageRoot,
      ownedPackageRoots: mountChain
        .map((entry) => findAuthoredPackageRoot(entry.sourceRoot))
        .filter((root): root is string => root !== undefined),
      extensionSpecifiers: new Set(mountChain.map((entry) => entry.specifier)),
    }),
    plugins: [
      ...(mount === undefined
        ? []
        : [
            {
              name: "eve-compile-mount-entry",
              resolveId(id: string) {
                if (
                  id === "\0eve-compile-mount-entry" ||
                  id.startsWith("\0eve-compile-mount-init-")
                ) {
                  return id;
                }
                return undefined;
              },
              load(id: string) {
                if (id.startsWith("\0eve-compile-mount-init-")) {
                  const idx = Number(id.slice("\0eve-compile-mount-init-".length));
                  const entry = mountChain[idx];
                  if (entry === undefined || entry.declarationPath === undefined) return undefined;
                  const declId = JSON.stringify(
                    tagExtensionMountId(entry.declarationPath, entry.mountId),
                  );
                  if (entry.config === undefined) return `import ${declId};`;
                  return (
                    `import _ext from ${declId}; ` +
                    `const _bind = _ext?.[Symbol.for("eve.extension-bind-validated")]; ` +
                    `if (typeof _bind === "function") _bind(${JSON.stringify(entry.config)}); ` +
                    `else if (typeof _ext === "function") _ext(${JSON.stringify(entry.config)});`
                  );
                }
                if (id !== "\0eve-compile-mount-entry") return undefined;
                const mountImports = mountChain.map((entry, idx) =>
                  entry.declarationPath !== undefined
                    ? `import ${JSON.stringify(`\0eve-compile-mount-init-${idx}`)};`
                    : `import ${JSON.stringify(tagExtensionMountId(entry.mountSourcePath, entry.mountId))};`,
                );
                const contribution = tagExtensionMountId(modulePath, mountId!);
                return `${mountImports.join(" ")} export * from ${JSON.stringify(contribution)}; import entry from ${JSON.stringify(contribution)}; export default entry;`;
              },
            },
          ]),
      createAuthoredWorkflowDirectivePlugin({
        appRoot: options.appRoot ?? packageRoot,
        extensionMounts: mountChain,
        fixedExtensionMount,
      }),
      ...(mount === undefined ? [] : [createExtensionMountPlugin(mountChain)!]),
      ...(tracker === undefined ? [] : [tracker.plugin]),
    ],
    sourcemap: evaluatedBundleSourcemap(),
  });
}

export async function bundleAuthoredModuleForGeneration(
  modulePath: string,
  options: AuthoredModuleLoadOptions & { readonly hostBundle?: GenerationHostBundle } = {},
): Promise<string> {
  return (
    await buildAuthoredModuleChunk(modulePath, options, {
      packageBoundaryPlugin: createGenerationPackageBoundaryPlugin({
        externalDependencies: normalizeExternalDependencies(options.externalDependencies),
        packageRoot: resolveAuthoredPackageRoot(modulePath),
        hostBundle: options.hostBundle,
      }),
      plugins: [createAuthoredDirectiveGuardPlugin()],
      sourcemap: false,
    })
  ).code;
}

export interface ExtensionDistributionGraphEntry {
  readonly name: string;
  readonly path: string;
}

export async function bundleExtensionDistributionGraph(input: {
  readonly entries: readonly ExtensionDistributionGraphEntry[];
  readonly packageRoot: string;
  readonly runtimeDependencies: readonly string[];
}): Promise<{
  readonly files: ReadonlyMap<string, string>;
  readonly imports: readonly string[];
}> {
  const plugins = [
    createExtensionDistributionDirectivePlugin(),
    ...createAuthoredPlugins({ packageRoot: input.packageRoot }),
    createNodeEsmCompatBannerPlugin(),
    createDistributionPackageBoundaryPlugin({
      packageRoot: input.packageRoot,
      runtimeDependencies: input.runtimeDependencies,
    }),
  ];

  try {
    const entryPaths = new Set(input.entries.map((entry) => canonicalizePath(entry.path)));
    const result = await buildWithRolldown({
      cwd: input.packageRoot,
      input: Object.fromEntries(input.entries.map((entry) => [entry.name, entry.path])),
      platform: "node",
      plugins,
      preserveEntrySignatures: "allow-extension",
      resolve: {
        extensions: [...RESOLVE_EXTENSIONS],
      },
      tsconfig: resolveAuthoredTsConfigPath(input.packageRoot),
      write: false,
      output: {
        chunkFileNames: (chunk) => {
          const base = chunk.name.split("~", 1)[0]!.replace(/[^A-Za-z0-9_-]/g, "_");
          return `${EXTENSION_CHUNK_DIRECTORY}/${base.length > 0 ? base : "chunk"}-[hash].mjs`;
        },
        codeSplitting: {
          groups: [
            {
              name: "shared",
              entriesAware: true,
              includeDependenciesRecursively: false,
              minShareCount: 2,
              test: (id) => !id.startsWith("\0") && !entryPaths.has(canonicalizePath(id)),
            },
          ],
        },
        comments: false,
        entryFileNames: "[name].mjs",
        format: "esm",
        sourcemap: false,
      },
    });

    const files = new Map<string, string>();
    const imports = new Set<string>();
    for (const item of result.output) {
      if (item.type === "chunk") {
        files.set(item.fileName, item.code);
        for (const specifier of [...item.imports, ...item.dynamicImports]) imports.add(specifier);
      }
    }
    return { files, imports: [...imports] };
  } catch (error) {
    throw createAuthoredModuleBundleError(input.packageRoot, error);
  }
}

export interface AuthoredAgentEntryBundle {
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly code: string;
}

export async function bundleAuthoredAgentEntryForGeneration(input: {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly data?: "factory" | "inline";
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostBundle?: GenerationHostBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly resolveExternalPaths?: boolean;
}): Promise<AuthoredAgentEntryBundle> {
  const packageRoot = resolveAuthoredPackageRoot(input.hostMetadata.agentRoot);
  const programmaticLoaderImportSpecifier = resolvePackageSourceFilePath(
    "src/public/internal/programmatic-source-loader.ts",
  );
  const externalDependencies = normalizeExternalDependencies(
    input.hostMetadata.externalDependencies,
  );
  const agentEntrySource = createAgentEntrySource({
    agentEntryPath: input.agentEntryPath,
    data: input.data ?? "inline",
    graph: input.graph,
    hostMetadata: input.hostMetadata,
    programmaticLoaderImportSpecifier,
  });
  const extensionMounts = input.hostMetadata.extensionMounts;
  const extensionScopePlugin = createExtensionScopePlugin(
    extensionMounts.map((mount) => ({
      mountId: mount.mountId,
      sourceRoot: mount.sourceRoot,
    })),
  );
  const workflowSources = new AuthoredWorkflowSourceRecorder();

  try {
    const chunk = await buildSingleRolldownChunk("authored agent entry", {
      ...createAuthoredModuleBuildOptions({
        packageBoundaryPlugin: createGenerationPackageBoundaryPlugin({
          externalDependencies,
          packageRoot,
          extensionSpecifiers: new Set(extensionMounts.map((mount) => mount.specifier)),
          resolveExternalPaths: input.resolveExternalPaths,
          hostBundle: input.hostBundle,
        }),
        packageRoot,
        plugins: [
          createVirtualGenerationEntryPlugin({
            id: input.agentEntryPath,
            source: agentEntrySource,
          }),
          createExternalRuntimeImportPlugin(programmaticLoaderImportSpecifier),
          createAuthoredWorkflowDirectivePlugin({
            appRoot: input.appRoot,
            extensionMounts,
            recorder: workflowSources,
          }),
          createExtensionMountPlugin(extensionMounts, extensionOverridePaths(input.hostMetadata)),
          extensionScopePlugin,
        ],
      }),
      input: input.agentEntryPath,
      output: {
        comments: false,
        format: "esm",
        sourcemap: false,
      },
    });
    return {
      authoredWorkflowModules: workflowSources.modules(),
      code: chunk.code,
    };
  } catch (error) {
    throw createAuthoredModuleBundleError(input.agentEntryPath, error);
  }
}

function createExternalRuntimeImportPlugin(importSpecifier: string): Plugin {
  const normalizedImportSpecifier = normalizeEsmImportSpecifier(importSpecifier);
  return {
    name: "eve-external-runtime-import",
    resolveId(id: string) {
      return id === normalizedImportSpecifier
        ? { external: true, id: normalizedImportSpecifier }
        : undefined;
    },
  };
}

class AuthoredWorkflowSourceRecorder {
  readonly #directiveModules = new Set<string>();
  readonly #workflowModules = new Set<string>();

  record(id: string, manifest: WorkflowManifest): void {
    if (manifest.steps !== undefined || manifest.workflows !== undefined) {
      this.#directiveModules.add(id);
    }
    if (Object.values(manifest.workflows ?? {})[0] !== undefined) this.#workflowModules.add(id);
  }

  modules(): AuthoredWorkflowModules {
    return {
      directiveModules: [...this.#directiveModules].sort(),
      workflowModules: [...this.#workflowModules].sort(),
    };
  }
}

function createVirtualGenerationEntryPlugin(input: {
  readonly id: string;
  readonly source: string;
}): Plugin {
  return {
    name: "eve-generation-agent-entry",
    resolveId(id: string) {
      return id === input.id ? id : undefined;
    },
    load(id: string) {
      return id === input.id ? { code: input.source, moduleType: "js" as const } : undefined;
    },
  };
}

async function buildAuthoredModuleChunk(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
  configuration: {
    readonly packageBoundaryPlugin: Plugin;
    readonly plugins: readonly Plugin[];
    readonly sourcemap: false | "inline";
  },
): Promise<RolldownOutputChunk> {
  const packageRoot = resolveAuthoredPackageRoot(modulePath);
  try {
    return await buildSingleRolldownChunk(`authored module for "${modulePath}"`, {
      ...createAuthoredModuleBuildOptions({
        packageBoundaryPlugin: configuration.packageBoundaryPlugin,
        packageRoot,
        plugins: [
          ...configuration.plugins,
          options.extension === undefined
            ? null
            : createFixedMountScopePlugin(options.extension.mountId),
        ],
      }),
      input: options.extension?.entry === undefined ? modulePath : "\0eve-compile-mount-entry",
      output: {
        comments: false,
        format: "esm",
        sourcemap: configuration.sourcemap,
      },
    });
  } catch (error) {
    throw createAuthoredModuleBundleError(modulePath, error);
  }
}

function createAuthoredDirectiveGuardPlugin(): Plugin {
  return {
    name: "eve-authored-directive-guard",
    async transform(source: string, id: string) {
      if (!AUTHORED_BUNDLED_MODULE_EXTENSION.test(id) || isNodeModulesPath(id)) {
        return undefined;
      }

      const { hasDirectives } = await prepareAuthoredWorkflowDirectives({ filePath: id, source });
      if (hasDirectives) {
        throw new Error(
          `Module "${id}" uses Workflow directives ("use step" or "use workflow"). ` +
            "Workflow directives are supported in application and extension modules only, not in instrumentation.",
        );
      }
      return undefined;
    },
  };
}

function createExtensionDistributionDirectivePlugin(): Plugin {
  return {
    name: "eve-extension-distribution-directives",
    async transform(source: string, id: string) {
      if (!AUTHORED_BUNDLED_MODULE_EXTENSION.test(id) || isNodeModulesPath(id)) {
        return undefined;
      }
      const prepared = await prepareAuthoredWorkflowDirectives({ filePath: id, source });
      return prepared.source === source ? undefined : { code: prepared.source, map: null };
    },
  };
}

export function createAuthoredWorkflowDirectivePlugin(input: {
  readonly appRoot: string;
  readonly extensionMounts?: readonly WorkflowExtensionMount[];
  readonly fixedExtensionMount?: WorkflowExtensionMount;
  readonly recorder?: AuthoredWorkflowSourceRecorder;
}): Plugin {
  const inProcess = isInProcessCompile();
  return {
    name: "eve-authored-workflow-directives",
    async transform(source: string, id: string) {
      if (inProcess || isInProcessCompile()) {
        return undefined;
      }
      const { filePath } = parseExtensionMountId(id);
      if (!AUTHORED_BUNDLED_MODULE_EXTENSION.test(filePath)) {
        return undefined;
      }
      const extensionMount = resolveExtensionMountForId(
        id,
        input.extensionMounts,
        input.fixedExtensionMount,
      );
      if (
        extensionMount === undefined &&
        (isNodeModulesPath(filePath) || !isAuthoredApplicationModule(filePath, input.appRoot))
      ) {
        return undefined;
      }

      const transformed = await applyWorkflowTransform(
        filePath,
        source,
        "client",
        filePath,
        input.appRoot,
        undefined,
        extensionMount,
      );
      input.recorder?.record(id, transformed.workflowManifest);
      return transformed.code === source ? undefined : { code: transformed.code, map: null };
    },
  };
}

async function loadBundledAuthoredModule(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
): Promise<unknown> {
  const graphEntryPath =
    options.extension === undefined
      ? await options.graph?.entryPath(modulePath, options.externalDependencies ?? [])
      : undefined;
  const specifier =
    graphEntryPath === undefined
      ? await writeAuthoredModuleBundle(modulePath, options)
      : createFileImportSpecifier(graphEntryPath);
  try {
    return await import(specifier);
  } catch (error) {
    throw createAuthoredModuleEvaluationError(modulePath, error);
  }
}

async function writeAuthoredModuleBundle(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
): Promise<string> {
  const externalDependencies = normalizeExternalDependencies(options.externalDependencies);
  const packageRoot = resolveAuthoredPackageRoot(modulePath);
  const bundleDirectoryPath = join(packageRoot, AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH);
  const instance = options.extension?.evaluationId ?? "";
  const resolvedModulePath = resolve(modulePath);
  const singleCacheKey =
    options.extension === undefined
      ? computeAuthoredModuleCacheKey({
          appRoot: options.appRoot ?? packageRoot,
          entries: [["entry-0", resolvedModulePath]],
          externalDependencies,
          kind: "single",
          packageRoot,
          sourcemap: evaluatedBundleSourcemap(),
        })
      : undefined;

  if (singleCacheKey !== undefined) {
    const cached = await readAuthoredModuleDiskCache({
      cacheKey: singleCacheKey,
      directoryPath: bundleDirectoryPath,
      packageRoot,
    });
    const cachedPath = cached?.entryPaths.get(resolvedModulePath);
    if (cachedPath !== undefined && cached?.metadata !== undefined) {
      return `${createFileImportSpecifier(cachedPath)}?v=${cached.metadata}&instance=${encodeURIComponent(instance)}`;
    }
  }

  const tracker = singleCacheKey === undefined ? undefined : createAuthoredModuleInputTracker();
  const chunk = await bundleAuthoredModuleChunk(modulePath, options, tracker);
  const code = chunk.code;

  const bundleHash = createHash("sha1")
    .update(modulePath)
    .update("\0")
    .update(externalDependencies.join("\0"))
    .update("\0")
    .update(options.extension?.mountId ?? "")
    .update("\0")
    .update(code)
    .digest("hex");
  const fileName = `${bundleHash}.mjs`;
  const bundlePath = writeAuthoredModuleCacheFile(bundleDirectoryPath, fileName, code);
  if (singleCacheKey !== undefined && tracker !== undefined) {
    await writeAuthoredModuleDiskCache({
      cacheKey: singleCacheKey,
      chunks: [chunk],
      directoryPath: bundleDirectoryPath,
      entries: [[resolvedModulePath, fileName]],
      metadata: bundleHash,
      outputFiles: [fileName],
      packageRoot,
      tracker,
    });
  }
  return `${createFileImportSpecifier(bundlePath)}?v=${bundleHash}&instance=${encodeURIComponent(instance)}`;
}

function createInFlightModuleLoadKey(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
): string {
  const externalDependencies = normalizeExternalDependencies(options.externalDependencies);

  return `${modulePath}\0${externalDependencies.join("\0")}\0${options.extension?.mountId ?? ""}\0${options.extension?.evaluationId ?? ""}\0${options.appRoot ?? ""}`;
}
