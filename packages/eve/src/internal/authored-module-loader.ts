import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Plugin } from "rolldown";

import {
  collectRootChannelModuleBindings,
  createChannelsEntrySource,
  createStaticAgentEntrySource,
  type StaticNodeSlotMap,
} from "#compiler/static-agent-entry.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { extensionOverridePaths, type HostBuildMetadata } from "#shared/host-metadata.js";
import {
  createAuthoredModuleBuildOptions,
  evaluatedBundleSourcemap,
} from "#internal/authored-module-build-options.js";
import { writeAuthoredModuleCacheFile } from "#internal/authored-module-cache.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import {
  canonicalizePath,
  collectExtensionBundleSpecifiers,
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
import { buildSingleRolldownChunk, buildWithRolldown } from "#internal/bundler/rolldown.js";
import { createNodeEsmCompatBannerPlugin } from "#internal/node-esm-compat-banner.js";
import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import {
  prepareAuthoredWorkflowDirectives,
  WORKFLOW_DIRECTIVE_CODE_FILTER,
} from "#internal/workflow-build/authored-workflow-directives.js";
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
  readonly evaluationId?: string;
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

const UNC_PATH_PREFIX = /^(?:\\\\|\/\/)/;

function createFileImportSpecifier(modulePath: string): string {
  if (
    typeof modulePath !== "string" ||
    modulePath.length === 0 ||
    modulePath.includes("\0") ||
    UNC_PATH_PREFIX.test(modulePath) ||
    !isAbsolute(modulePath)
  ) {
    throw new Error(
      `Expected an absolute filesystem path for authored module import, got ${JSON.stringify(modulePath)}.`,
    );
  }
  return pathToFileURL(modulePath).href;
}

export async function bundleAuthoredModuleCode(
  modulePath: string,
  options: AuthoredModuleLoadOptions = {},
): Promise<string> {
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
  return await buildAuthoredModuleBundle(modulePath, options, {
    packageBoundaryPlugin: createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: normalizeExternalDependencies(options.externalDependencies),
      packageRoot,
      ownedPackageRoots: mountChain
        .map((entry) => findAuthoredPackageRoot(entry.sourceRoot))
        .filter((root): root is string => root !== undefined),
      extensionSpecifiers: collectExtensionBundleSpecifiers(mountChain),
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
    ],
    sourcemap: evaluatedBundleSourcemap(),
  });
}

export async function bundleAuthoredModuleForGeneration(
  modulePath: string,
  options: AuthoredModuleLoadOptions & {
    readonly hostBundle?: GenerationHostBundle;
    readonly portable?: boolean;
  } = {},
): Promise<string> {
  return await buildAuthoredModuleBundle(modulePath, options, {
    packageBoundaryPlugin: createGenerationPackageBoundaryPlugin({
      externalDependencies: normalizeExternalDependencies(options.externalDependencies),
      packageRoot: resolveAuthoredPackageRoot(modulePath),
      hostBundle: options.hostBundle,
      portable: options.portable,
    }),
    plugins: [createAuthoredDirectiveGuardPlugin()],
    sourcemap: false,
  });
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

export const COMPILED_AGENT_ENTRY_FILE_NAME = "compiled-artifacts-agent-entry.mjs";
export const COMPILED_CHANNELS_ENTRY_FILE_NAME = "compiled-artifacts-channels-entry.mjs";

export interface AuthoredAgentEntryBundle {
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly code: string;
}

export interface AuthoredRuntimeEntryChunks {
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly chunks: Readonly<Record<string, string>>;
}

interface GenerationEntryBuildInput {
  readonly appRoot: string;
  readonly externalImports: readonly string[];
  readonly hostBundle?: GenerationHostBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly portable?: boolean;
  readonly resolveExternalPaths?: boolean;
  readonly virtualEntries: ReadonlyMap<string, string>;
}

function createGenerationEntryBuildOptions(input: GenerationEntryBuildInput) {
  const packageRoot = findAuthoredPackageRoot(input.hostMetadata.appRoot);
  if (packageRoot === undefined) {
    throw new Error(
      `Failed to resolve the authored package root for "${input.hostMetadata.agentRoot}".`,
    );
  }
  const externalDependencies = normalizeExternalDependencies(
    input.hostMetadata.externalDependencies,
  );
  const extensionMounts = input.hostMetadata.extensionMounts;
  const workflowSources = new AuthoredWorkflowSourceRecorder();
  const buildOptions = createAuthoredModuleBuildOptions({
    packageBoundaryPlugin: createGenerationPackageBoundaryPlugin({
      externalDependencies,
      packageRoot,
      extensionSpecifiers: collectExtensionBundleSpecifiers(extensionMounts),
      portable: input.portable,
      resolveExternalPaths: input.resolveExternalPaths,
      hostBundle: input.hostBundle,
    }),
    packageRoot,
    plugins: [
      createVirtualGenerationEntryPlugin(input.virtualEntries),
      createExternalRuntimeImportPlugin(input.externalImports),
      createAuthoredWorkflowDirectivePlugin({
        appRoot: input.appRoot,
        extensionMounts,
        recorder: workflowSources,
      }),
      createExtensionMountPlugin(extensionMounts, extensionOverridePaths(input.hostMetadata), {
        bindHandles: true,
      }),
      createExtensionScopePlugin(
        extensionMounts.map((mount) => ({
          mountId: mount.mountId,
          sourceRoot: mount.sourceRoot,
        })),
      ),
    ],
  });
  return { buildOptions, workflowSources };
}

export async function bundleAuthoredAgentEntryForGeneration(input: {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly data?: "factory" | "inline";
  readonly hostBundle?: GenerationHostBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly portable?: boolean;
  readonly resolveExternalPaths?: boolean;
  readonly staticResources: Readonly<Record<string, unknown>>;
}): Promise<AuthoredAgentEntryBundle> {
  const programmaticLoaderImportSpecifier = input.portable
    ? "eve/internal/programmatic-source-loader"
    : resolvePackageSourceFilePath("src/public/internal/programmatic-source-loader.ts");
  const agentEntrySource = createStaticAgentEntrySource({
    agentEntryPath: input.agentEntryPath,
    data: input.portable ? "inline" : (input.data ?? "inline"),
    hostMetadata: input.hostMetadata,
    nodeSlots: input.nodeSlots,
    programmaticLoaderImportSpecifier,
    staticResources: input.staticResources,
  });
  const { buildOptions, workflowSources } = createGenerationEntryBuildOptions({
    appRoot: input.appRoot,
    externalImports: [programmaticLoaderImportSpecifier],
    hostBundle: input.hostBundle,
    hostMetadata: input.hostMetadata,
    portable: input.portable,
    resolveExternalPaths: input.resolveExternalPaths,
    virtualEntries: new Map([[input.agentEntryPath, agentEntrySource]]),
  });

  try {
    const chunk = await buildSingleRolldownChunk("authored agent entry", {
      ...buildOptions,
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

export async function bundleAuthoredRuntimeEntriesForGeneration(input: {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly hostBundle?: GenerationHostBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly resolveExternalPaths?: boolean;
  readonly staticResources: Readonly<Record<string, unknown>>;
}): Promise<AuthoredRuntimeEntryChunks> {
  const programmaticLoaderImportSpecifier = resolvePackageSourceFilePath(
    "src/public/internal/programmatic-source-loader.ts",
  );
  const channelsLoaderImportSpecifier = resolvePackageSourceFilePath(
    "src/internal/build/host/bundled-channels-loader.ts",
  );
  const programmaticSourceRegistryImportSpecifier = resolvePackageSourceFilePath(
    "src/framework/sources/registry.ts",
  );
  const agentEntryPath = resolve(input.agentEntryPath);
  const channelsEntryPath = join(dirname(agentEntryPath), COMPILED_CHANNELS_ENTRY_FILE_NAME);
  const rootMeta = input.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  const sharedRootSourceIds =
    rootMeta === undefined
      ? new Set<string>()
      : new Set(collectRootChannelModuleBindings(rootMeta).map((m) => m.sourceId));
  const agentEntrySource = createStaticAgentEntrySource({
    agentEntryPath,
    data: "factory",
    hostMetadata: input.hostMetadata,
    nodeSlots: input.nodeSlots,
    programmaticLoaderImportSpecifier,
    sharedRootModules: {
      importSpecifier: `./${COMPILED_CHANNELS_ENTRY_FILE_NAME}`,
      sourceIds: sharedRootSourceIds,
    },
    staticResources: input.staticResources,
  });
  const channelsEntrySource = createChannelsEntrySource({
    agentEntryPath: channelsEntryPath,
    channelsLoaderImportSpecifier,
    hostMetadata: input.hostMetadata,
    programmaticSourceRegistryImportSpecifier,
  });
  const { buildOptions, workflowSources } = createGenerationEntryBuildOptions({
    appRoot: input.appRoot,
    externalImports: [
      programmaticLoaderImportSpecifier,
      channelsLoaderImportSpecifier,
      programmaticSourceRegistryImportSpecifier,
    ],
    hostBundle: input.hostBundle,
    hostMetadata: input.hostMetadata,
    resolveExternalPaths: input.resolveExternalPaths,
    virtualEntries: new Map([
      [agentEntryPath, agentEntrySource],
      [channelsEntryPath, channelsEntrySource],
    ]),
  });

  try {
    const output = await buildWithRolldown({
      ...buildOptions,
      input: {
        "compiled-artifacts-agent-entry": agentEntryPath,
        "compiled-artifacts-channels-entry": channelsEntryPath,
      },
      output: {
        chunkFileNames: "compiled-artifacts-shared-[hash].mjs",
        comments: false,
        entryFileNames: "[name].mjs",
        format: "esm",
        sourcemap: false,
      },
      write: false,
    });
    const chunks: Record<string, string> = {};
    for (const item of output.output) {
      if (item.type === "chunk") {
        chunks[item.fileName] = item.code;
      }
    }
    return {
      authoredWorkflowModules: workflowSources.modules(),
      chunks,
    };
  } catch (error) {
    throw createAuthoredModuleBundleError(input.agentEntryPath, error);
  }
}

function createExternalRuntimeImportPlugin(importSpecifiers: readonly string[]): Plugin {
  const externalIds = new Set(importSpecifiers.map(normalizeEsmImportSpecifier));
  return {
    name: "eve-external-runtime-import",
    resolveId(id: string) {
      return externalIds.has(id) ? { external: true, id } : undefined;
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

function createVirtualGenerationEntryPlugin(entries: ReadonlyMap<string, string>): Plugin {
  return {
    name: "eve-generation-agent-entry",
    resolveId(id: string, importer?: string) {
      if (entries.has(id)) return id;
      if (importer !== undefined && id.startsWith(".")) {
        const resolved = resolve(dirname(importer), id);
        if (entries.has(resolved)) return resolved;
      }
      return undefined;
    },
    load(id: string) {
      const source = entries.get(id);
      return source === undefined ? undefined : { code: source, moduleType: "js" as const };
    },
  };
}

async function buildAuthoredModuleBundle(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
  configuration: {
    readonly packageBoundaryPlugin: Plugin;
    readonly plugins: readonly Plugin[];
    readonly sourcemap: false | "inline";
  },
): Promise<string> {
  const packageRoot = resolveAuthoredPackageRoot(modulePath);
  try {
    const chunk = await buildSingleRolldownChunk(`authored module for "${modulePath}"`, {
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
    return chunk.code;
  } catch (error) {
    throw createAuthoredModuleBundleError(modulePath, error);
  }
}

const AUTHORED_DIRECTIVE_FILTER = {
  id: { include: AUTHORED_BUNDLED_MODULE_EXTENSION, exclude: /[\\/]node_modules[\\/]/ },
  code: WORKFLOW_DIRECTIVE_CODE_FILTER,
};

function createAuthoredDirectiveGuardPlugin(): Plugin {
  return {
    name: "eve-authored-directive-guard",
    transform: {
      filter: AUTHORED_DIRECTIVE_FILTER,
      async handler(source: string, id: string) {
        const { hasDirectives } = await prepareAuthoredWorkflowDirectives({ filePath: id, source });
        if (hasDirectives) {
          throw new Error(
            `Module "${id}" uses Workflow directives ("use step" or "use workflow"). ` +
              "Workflow directives are supported in application and extension modules only, not in instrumentation.",
          );
        }
        return undefined;
      },
    },
  };
}

function createExtensionDistributionDirectivePlugin(): Plugin {
  return {
    name: "eve-extension-distribution-directives",
    transform: {
      filter: AUTHORED_DIRECTIVE_FILTER,
      async handler(source: string, id: string) {
        const prepared = await prepareAuthoredWorkflowDirectives({ filePath: id, source });
        return prepared.source === source ? undefined : { code: prepared.source, map: null };
      },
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
    transform: {
      filter: {
        id: /\.[cm]?[jt]sx?(?:\?|$)/,
        code: WORKFLOW_DIRECTIVE_CODE_FILTER,
      },
      async handler(source: string, id: string) {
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
  const code = await bundleAuthoredModuleCode(modulePath, options);
  const externalDependencies = normalizeExternalDependencies(options.externalDependencies);

  const bundleHash = createHash("sha1")
    .update(modulePath)
    .update("\0")
    .update(externalDependencies.join("\0"))
    .update("\0")
    .update(options.extension?.mountId ?? "")
    .update("\0")
    .update(code)
    .digest("hex");
  const bundleDirectoryPath = join(
    resolveAuthoredPackageRoot(modulePath),
    AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH,
  );
  const bundlePath = writeAuthoredModuleCacheFile(bundleDirectoryPath, `${bundleHash}.mjs`, code);
  const instance = options.evaluationId ?? options.extension?.evaluationId ?? "";
  return `${createFileImportSpecifier(bundlePath)}?v=${bundleHash}&instance=${encodeURIComponent(instance)}`;
}

function createInFlightModuleLoadKey(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
): string {
  const externalDependencies = normalizeExternalDependencies(options.externalDependencies);
  const evaluationId = options.evaluationId ?? options.extension?.evaluationId ?? "";

  return `${modulePath}\0${externalDependencies.join("\0")}\0${options.extension?.mountId ?? ""}\0${evaluationId}\0${options.appRoot ?? ""}`;
}
