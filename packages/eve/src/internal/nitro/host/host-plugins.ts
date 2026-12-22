import { existsSync, readFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolvePackageRoot,
  resolveWorkflowModulePath,
  WORKFLOW_MODULE_SPECIFIERS,
} from "#internal/application/package.js";
import { createAuthoredPlugins } from "#internal/bundler/authored-plugins.js";
import {
  createExtensionMountPlugin,
  parseExtensionMountId,
  resolveExtensionMountForId,
  tagExtensionMountId,
} from "#internal/bundler/extension-mount-plugin.js";
import { createExtensionScopePlugin } from "#internal/bundler/extension-scope-plugin.js";
import { createPseudoPackagePlugin } from "#internal/bundler/pseudo-packages.js";
import type { ExtensionMountMetadata } from "#shared/host-metadata.js";
import { escapeRegex, exactRegex, pathsRegex } from "#internal/bundler/filters.js";
import type { ExternalsPolicy } from "#internal/nitro/host/externals-policy.js";
import { createHostedGraphPlugin } from "#internal/nitro/host/hosted-graph-plugin.js";
import { workflowHandlerPath } from "#internal/nitro/host/host-routes.js";
import type { WorkflowArtifacts } from "#internal/workflow-build/builder.js";
import {
  WORKFLOW_FLOW_ASSETS_DIR,
  WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER,
} from "#internal/workflow-build/builder-support.js";
import type { NitroBuildPlugin } from "nitro/types";
import { workflowTransformFilename } from "#internal/workflow-build/workflow-file-identity.js";
import { applyWorkflowTransform } from "#internal/workflow-build/workflow-builders.js";

export interface HostPluginsInput {
  readonly appRoot: string;
  readonly authoredPackageRoot: string;
  readonly externals: ExternalsPolicy;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly extensionOverridePaths: ReadonlyMap<string, string>;
  readonly instrumentationEntryPlugin?: NitroBuildPlugin;
  readonly instrumentationSourcePaths?: readonly string[];
  readonly hostBundledPackageRoots?: readonly string[];
  readonly runtimeModules: readonly string[];
  readonly workflowArtifacts: WorkflowArtifacts;
}

export function createHostPlugins(input: HostPluginsInput): NitroBuildPlugin[] {
  const { quickjsAssetsDir, stepTargets, stepsPath, workflowsPath } = input.workflowArtifacts;
  const plugins: (NitroBuildPlugin | null)[] = [
    stepTargets.length === 0
      ? null
      : createStepTransformPlugin(input.appRoot, stepTargets, input.extensionMounts),
    quickjsAssetsDir === undefined
      ? createWorkflowQuickJSStubPlugin()
      : createWorkflowFlowAssetsPlugin(quickjsAssetsDir),
    createWorkflowWorldFactoryStubPlugin(),
    createSideEffectModulesPlugin(input.appRoot, [
      ...stepTargets,
      stepsPath,
      workflowsPath,
      workflowHandlerPath(input.workflowArtifacts),
      ...(input.instrumentationSourcePaths ?? []),
      ...input.runtimeModules,
    ]),
    input.instrumentationEntryPlugin ?? null,
    createPseudoPackagePlugin(),
    createHostedGraphPlugin({
      appRoot: input.appRoot,
      authoredPackageRoot: input.authoredPackageRoot,
      externals: input.externals,
    }),
    createExtensionMountPlugin(input.extensionMounts, input.extensionOverridePaths, {
      bindHandles: true,
    }),
    createExtensionScopePlugin(
      input.extensionMounts.map((mount) => ({
        mountId: mount.mountId,
        sourceRoot: mount.sourceRoot,
      })),
    ),
    ...createAuthoredPlugins({
      authoredSourceOnly: true,
      hostBundledPackageRoots: input.hostBundledPackageRoots,
      packageRoot: input.authoredPackageRoot,
    }),
  ];
  return plugins
    .filter((plugin) => plugin !== null)
    .map((plugin) => ({ ...plugin, enforce: "pre" as const }));
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

function stripPathQueryAndHash(path: string): string {
  return path.split(/[?#]/u, 1)[0] ?? path;
}

export interface ModulePathMatcher {
  readonly match: (specifier: string, importer?: string) => string | null;
  readonly idFilter: RegExp;
  readonly specifierFilter: RegExp[];
}

export function createModulePathMatcher(
  rootDir: string,
  paths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): ModulePathMatcher {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const toPath = (directory: string, specifier: string) =>
    normalizePath(
      path.resolve(
        directory,
        specifier.startsWith("file://")
          ? fileURLToPath(specifier, { windows })
          : stripPathQueryAndHash(specifier),
      ),
    );
  const toKey = (resolved: string) => (windows ? resolved.toLowerCase() : resolved);
  const targets = paths.map((target) => toPath(rootDir, target));
  const keys = new Set(targets.map(toKey));

  const match = (specifier: string, importer?: string) => {
    let resolved: string;
    if (WORKFLOW_MODULE_SPECIFIERS.includes(specifier)) {
      resolved = toPath(rootDir, resolveWorkflowModulePath(specifier));
    } else if (
      specifier.startsWith(".") ||
      specifier.startsWith("file://") ||
      path.isAbsolute(specifier)
    ) {
      const directory = importer === undefined ? rootDir : path.dirname(toPath(rootDir, importer));
      resolved = toPath(directory, specifier);
    } else {
      return null;
    }
    return keys.has(toKey(resolved)) ? resolved : null;
  };
  const basenames = new Set(targets.map((target) => target.slice(target.lastIndexOf("/") + 1)));
  const pathSpecifier = new RegExp(
    `^(?=\\.|[\\\\/]|[A-Za-z]:[\\\\/])(?:[^?#]*[\\\\/])?(?:${[...basenames].map(escapeRegex).join("|")}|\\.{0,2})(?:[?#].*)?$`,
    windows ? "i" : undefined,
  );
  return {
    idFilter: pathsRegex(
      [...new Set([...paths.map((target) => stripPathQueryAndHash(target)), ...targets])],
      platform,
    ),
    match,
    specifierFilter: [
      pathSpecifier,
      /^file:\/\//,
      ...WORKFLOW_MODULE_SPECIFIERS.map((specifier) => exactRegex(specifier)),
    ],
  };
}

function createSideEffectModulesPlugin(
  rootDir: string,
  paths: readonly string[],
): NitroBuildPlugin {
  const { match, specifierFilter } = createModulePathMatcher(rootDir, paths);
  const windows = process.platform === "win32";
  const toKey = (resolved: string, mountId: string | undefined) =>
    `${windows ? resolved.toLowerCase() : resolved}\0${mountId ?? ""}`;
  const targetKeys = new Set(
    paths.flatMap((path) => {
      const resolved = match(path);
      return resolved === null ? [] : [toKey(resolved, parseExtensionMountId(path).mountId)];
    }),
  );
  return {
    name: "eve:side-effect-modules",
    resolveId: {
      filter: { id: specifierFilter },
      async handler(source: string, importer: string | undefined) {
        const sourceMountId = parseExtensionMountId(source).mountId;
        if (
          sourceMountId === undefined &&
          importer !== undefined &&
          parseExtensionMountId(importer).mountId !== undefined
        ) {
          return null;
        }
        const id = match(source, importer);
        if (id === null || !targetKeys.has(toKey(id, sourceMountId))) return null;
        const targetId = sourceMountId === undefined ? id : tagExtensionMountId(id, sourceMountId);
        if (sourceMountId !== undefined) {
          const delegated = await this.resolve(targetId, importer, { skipSelf: true });
          if (delegated !== null) {
            return { ...delegated, moduleSideEffects: "no-treeshake" as const };
          }
        }
        return {
          id: targetId,
          moduleSideEffects: "no-treeshake" as const,
        };
      },
    },
  };
}

function createStepTransformPlugin(
  rootDir: string,
  stepTargets: readonly string[],
  extensionMounts: readonly ExtensionMountMetadata[],
) {
  const { idFilter, match } = createModulePathMatcher(rootDir, stepTargets);
  return {
    name: "eve:workflow-step-transform",
    transform: {
      filter: { id: idFilter },
      async handler(code: string, id: string) {
        const resolvedId = match(id);
        if (resolvedId === null) return null;
        const extensionMount = resolveExtensionMountForId(id, extensionMounts);
        const result = await applyWorkflowTransform(
          workflowTransformFilename(rootDir, resolvedId, resolvePackageRoot()),
          code,
          "step",
          resolvedId,
          rootDir,
          undefined,
          extensionMount,
        );
        return result.code === code ? null : { code: result.code, map: null };
      },
    },
  };
}

const WORKFLOW_QUICKJS_STUB_ID = "#eve/workflow-quickjs-stub.mjs";

const WORKFLOW_QUICKJS_STUB_SOURCE = [
  "const message =",
  "  'QuickJS workflow VM is not bundled in this build. Set experimental.workflow.vm: \"quickjs\" in agent.ts or WORKFLOW_VM=quickjs at build time and rebuild.';",
  'export const quickjsWasiVersion = "";',
  "export async function resolveBaselineDictionary() {",
  "  throw new Error(message);",
  "}",
  "export async function runWorkflowWithQuickJS() {",
  "  throw new Error(message);",
  "}",
].join("\n");

const WORKFLOW_CORE_IMPORTER_RE =
  /\/(?:vendor\/(?:workflow-core(?:[^/]*\.m?js|\/)|_chunks\/)|node_modules\/.*@workflow\/core\/)/;

function createWorkflowQuickJSStubPlugin(): NitroBuildPlugin {
  return {
    name: "eve:workflow-quickjs-stub",
    resolveId: {
      filter: { id: /quickjs-entrypoint/ },
      handler(_id: string, importer?: string) {
        if (importer !== undefined && WORKFLOW_CORE_IMPORTER_RE.test(normalizePath(importer))) {
          return WORKFLOW_QUICKJS_STUB_ID;
        }
        return null;
      },
    },
    load: {
      filter: { id: exactRegex(WORKFLOW_QUICKJS_STUB_ID) },
      handler() {
        return WORKFLOW_QUICKJS_STUB_SOURCE;
      },
    },
  };
}

const WORKFLOW_WORLD_FACTORY_STUB_ID = "#eve/workflow-world-factory-stub.mjs";

const WORKFLOW_WORLD_FACTORY_STUB_SOURCE = [
  'export function createWorld() { throw new Error("Unsupported in eve: @workflow/core createWorld()"); }',
].join("\n");

function createWorkflowWorldFactoryStubPlugin(): NitroBuildPlugin {
  return {
    name: "eve:workflow-world-factory-stub",
    resolveId: {
      filter: { id: /^@workflow\/world-(?:local|vercel)$/ },
      handler(_id: string, importer?: string) {
        if (
          importer !== undefined &&
          /\/node_modules\/.*@workflow\/core\//.test(normalizePath(importer))
        ) {
          return WORKFLOW_WORLD_FACTORY_STUB_ID;
        }
        return null;
      },
    },
    load: {
      filter: { id: exactRegex(WORKFLOW_WORLD_FACTORY_STUB_ID) },
      handler() {
        return WORKFLOW_WORLD_FACTORY_STUB_SOURCE;
      },
    },
    transform: {
      filter: { id: /@workflow[\\/]world-local[\\/]dist[\\/]init\.js$/ },
      handler(code: string, id: string) {
        if (!code.includes("version: 'bundled'")) return null;
        const manifestPath = join(dirname(id), "..", "package.json");
        if (!existsSync(manifestPath)) return null;
        const { version } = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: string };
        if (typeof version !== "string" || version.length === 0) return null;
        return {
          code: code.replace("version: 'bundled'", `version: ${JSON.stringify(version)}`),
          map: null,
        };
      },
    },
  };
}

function createWorkflowFlowAssetsPlugin(quickjsAssetsDir: string): NitroBuildPlugin {
  return {
    name: "eve:workflow-flow-assets",
    renderChunk: {
      filter: { code: WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER },
      handler(code: string, chunk: { fileName: string }) {
        if (!code.includes(WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER)) return null;
        const rel = posix.relative(
          posix.dirname(chunk.fileName.replaceAll("\\", "/")),
          WORKFLOW_FLOW_ASSETS_DIR,
        );
        const replacement = rel.startsWith(".") ? rel : `./${rel}`;
        return {
          code: code.replaceAll(WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER, replacement),
          map: null,
        };
      },
    },
    async writeBundle(options: { dir?: string }) {
      if (options.dir === undefined || !existsSync(quickjsAssetsDir)) return;
      await cp(quickjsAssetsDir, join(options.dir, WORKFLOW_FLOW_ASSETS_DIR), {
        recursive: true,
      });
    },
  };
}
