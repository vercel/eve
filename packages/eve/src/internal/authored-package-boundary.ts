import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ImportKind, Plugin, PluginContext } from "rolldown";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import {
  resolvePackageDependencyPath,
  resolvePackageRoot,
  resolveWorkflowModulePath,
} from "#internal/application/package.js";
import { matchesExtensionSpecifier } from "#internal/bundler/extension-mount-plugin.js";
import { prefixRegex } from "#internal/bundler/filters.js";
import { hasEsmModuleSyntaxWithRolldown } from "#internal/bundler/rolldown.js";
import { matchesHostTracedDependency } from "#internal/host-traced-dependencies.js";
import {
  type InstalledPackage,
  installedDependencyClosure,
  installedPackageRoot,
} from "#internal/installed-packages.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

export const RESOLVE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
] as const;

interface ResolvedAuthoredExternalModule {
  readonly packageName: string;
  readonly resolvedId: string;
}

export interface GenerationHostBundle {
  readonly tracedDependencies: readonly string[];
  readonly externalPackageRoots: Set<string>;
}

const VIRTUAL_CJS_EXTERNAL_PREFIX = "\0eve-cjs-external:";
const VIRTUAL_CJS_EXTERNAL_RAW_PREFIX = "\0eve-cjs-external-raw:";
const VIRTUAL_CJS_EXTERNAL_SUFFIX = ".proxy";

const commonJsExternalProxyLoadHook = {
  filter: {
    id: [prefixRegex(VIRTUAL_CJS_EXTERNAL_PREFIX), prefixRegex(VIRTUAL_CJS_EXTERNAL_RAW_PREFIX)],
  },
  handler(id: string) {
    if (!id.endsWith(VIRTUAL_CJS_EXTERNAL_SUFFIX)) {
      return undefined;
    }
    if (id.startsWith(VIRTUAL_CJS_EXTERNAL_PREFIX)) {
      const target = id.slice(
        VIRTUAL_CJS_EXTERNAL_PREFIX.length,
        -VIRTUAL_CJS_EXTERNAL_SUFFIX.length,
      );
      const rawId = `${VIRTUAL_CJS_EXTERNAL_RAW_PREFIX}${target}${VIRTUAL_CJS_EXTERNAL_SUFFIX}`;
      return {
        code: `import d from ${JSON.stringify(target)}; export default d; export * from ${JSON.stringify(rawId)}; export * from ${JSON.stringify(target)};`,
        moduleType: "js" as const,
      };
    }
    if (id.startsWith(VIRTUAL_CJS_EXTERNAL_RAW_PREFIX)) {
      const target = id.slice(
        VIRTUAL_CJS_EXTERNAL_RAW_PREFIX.length,
        -VIRTUAL_CJS_EXTERNAL_SUFFIX.length,
      );
      return {
        code: `import d from ${JSON.stringify(target)}; module.exports = d;`,
        moduleType: "js" as const,
      };
    }
    return undefined;
  },
};

function resolveCommonJsExternalProxyEdge(
  source: string,
  importer: string | undefined,
): { readonly external: true; readonly id: string } | { readonly id: string } | undefined {
  if (source.startsWith(VIRTUAL_CJS_EXTERNAL_RAW_PREFIX)) {
    return { id: source };
  }
  if (
    importer?.startsWith(VIRTUAL_CJS_EXTERNAL_PREFIX) === true ||
    importer?.startsWith(VIRTUAL_CJS_EXTERNAL_RAW_PREFIX) === true
  ) {
    return { external: true, id: source };
  }
  return undefined;
}

const PORTABLE_V1_CONTRACT_EXPORTS: Readonly<Record<string, string>> = {
  zod: "eve/internal/compiled/zod/index.js",
  "zod/v3": "eve/internal/compiled/zod/v3.js",
  "zod/v4": "eve/internal/compiled/zod/index.js",
  "zod/v4/core": "eve/internal/compiled/zod/v4/core.js",
  "zod/v4/locales/en.js": "eve/internal/compiled/zod/v4/locales/en.js",
  "@opentelemetry/api": "eve/internal/compiled/@opentelemetry/api/index.js",
};

function isFrameworkVendorFilePath(filePath: string): boolean {
  canonicalFrameworkPackageRoot ??= toCanonicalPath(resolvePackageRoot());
  const vendorRoot = join(canonicalFrameworkPackageRoot, "dist", "vendor");
  return isPathInsideOrEqual(toCanonicalPath(filePath), vendorRoot);
}

export function createGenerationPackageBoundaryPlugin(input: {
  readonly externalDependencies: readonly string[];
  readonly packageRoot: string;
  readonly extensionSpecifiers?: ReadonlySet<string>;
  readonly portable?: boolean;
  readonly resolveExternalPaths?: boolean;
  readonly hostBundle?: GenerationHostBundle;
}): Plugin {
  const dependencyClosures = new Map<string, readonly InstalledPackage[]>();
  const commonJsByFilePath = new Map<string, boolean>();
  return {
    name: "eve-generation-package-boundary",
    buildStart() {
      commonJsByFilePath.clear();
    },
    async resolveId(source, importer, options) {
      const proxyEdge = resolveCommonJsExternalProxyEdge(source, importer);
      if (proxyEdge !== undefined) {
        return proxyEdge;
      }

      if (isNativeNodeAddonPath(source) && (!input.portable || isPackageImport(source))) {
        const resolved = await this.resolve(source, importer, {
          kind: options.kind,
          skipSelf: true,
        });
        const resolvedId =
          resolved !== null && typeof resolved.id === "string" && !resolved.id.startsWith("\0")
            ? resolved.id
            : undefined;
        if (
          resolvedId !== undefined &&
          input.hostBundle !== undefined &&
          isNodeModulesPath(resolvedId)
        ) {
          const packageRoot = installedPackageRoot(resolvedId);
          if (packageRoot !== undefined) input.hostBundle.externalPackageRoots.add(packageRoot);
        }
        const useResolvedPath =
          resolvedId !== undefined &&
          !input.portable &&
          (!isPackageImport(source) || input.resolveExternalPaths === true);
        return {
          external: true,
          id: useResolvedPath
            ? toExternalModuleId(normalizeEsmImportSpecifier(resolvedId), options.kind)
            : source,
        };
      }

      if (!isPackageImport(source)) {
        if (input.portable && typeof importer === "string" && source.startsWith(".")) {
          const cleanImporter = stripPathQuery(importer);
          if (isFrameworkPackagePath(cleanImporter)) {
            const candidate = resolve(dirname(cleanImporter), source);
            if (isFrameworkVendorFilePath(candidate) && existsSync(candidate)) {
              return { id: candidate };
            }
          }
        }
        return undefined;
      }

      if (matchesExtensionSpecifier(input.extensionSpecifiers, source)) return undefined;
      if (isFrameworkRuntimeImport(source, importer)) {
        return {
          external: true,
          id: input.portable
            ? source
            : toExternalModuleId(resolveFrameworkRuntimeImport(source), options.kind),
        };
      }

      if (input.portable && typeof importer === "string") {
        const cleanImporter = stripPathQuery(importer);
        if (isFrameworkPackagePath(cleanImporter)) {
          const v1Export = PORTABLE_V1_CONTRACT_EXPORTS[source];
          if (v1Export !== undefined) {
            return { external: true, id: v1Export };
          }
        }
      }

      if (source.startsWith("#")) {
        const resolvedPackageImport = resolvePackageImport(source, importer, input.packageRoot);
        if (resolvedPackageImport !== undefined) {
          if (!isFrameworkPackagePath(resolvedPackageImport)) return { id: resolvedPackageImport };
          if (input.portable) {
            assertPortableFrameworkImport(source);
          }
          return {
            external: true,
            id: toExternalModuleId(
              normalizeEsmImportSpecifier(resolvedPackageImport),
              options.kind,
            ),
          };
        }
      }

      const externalModule = await resolveConfiguredExternalModule.call(this, {
        externalDependencies: input.externalDependencies,
        importer,
        kind: options.kind,
        packageRoot: input.packageRoot,
        source,
      });
      if (externalModule !== undefined) {
        const resolvedId =
          resolveExistingExternalFilePath(externalModule.resolvedId) ?? externalModule.resolvedId;
        const externalId =
          input.resolveExternalPaths && !input.portable
            ? toExternalModuleId(normalizeEsmImportSpecifier(resolvedId), options.kind)
            : source;
        return await resolveExternalWithCommonJsInterop(
          externalId,
          resolvedId,
          options,
          commonJsByFilePath,
        );
      }

      if (input.hostBundle === undefined || !isHostBundleImportKind(options.kind)) return undefined;
      const resolved = await this.resolve(source, importer, {
        kind: options.kind,
        skipSelf: true,
      });
      if (
        resolved !== null &&
        typeof resolved.id === "string" &&
        !resolved.id.startsWith("\0") &&
        (isNativeNodeAddonPath(resolved.id) ||
          (isNodeModulesPath(resolved.id) &&
            !isFrameworkPackagePath(resolved.id) &&
            canHostBundleInstalledPackage(
              resolved.id,
              input.hostBundle.tracedDependencies,
              dependencyClosures,
            )))
      ) {
        if (isNodeModulesPath(resolved.id)) {
          const packageRoot = installedPackageRoot(resolved.id);
          if (packageRoot !== undefined) input.hostBundle.externalPackageRoots.add(packageRoot);
        }
        return {
          external: true,
          id: input.portable
            ? source
            : toExternalModuleId(normalizeEsmImportSpecifier(resolved.id), options.kind),
        };
      }

      return undefined;
    },
    load: commonJsExternalProxyLoadHook,
  };
}

export function createRuntimeLoaderPackageBoundaryPlugin(input: {
  readonly externalDependencies: readonly string[];
  readonly packageRoot: string;
  readonly ownedPackageRoots?: readonly string[];
  readonly extensionSpecifiers?: ReadonlySet<string>;
}): Plugin {
  const canonicalPackageRoot = toCanonicalPath(input.packageRoot);
  const canonicalOwnedPackageRoots = [
    ...new Set([canonicalPackageRoot, ...(input.ownedPackageRoots ?? []).map(toCanonicalPath)]),
  ];
  const commonJsByFilePath = new Map<string, boolean>();

  return {
    name: "eve-runtime-loader-package-boundary",
    buildStart() {
      commonJsByFilePath.clear();
    },
    async resolveId(source, importer, options) {
      const proxyEdge = resolveCommonJsExternalProxyEdge(source, importer);
      if (proxyEdge !== undefined) {
        return proxyEdge;
      }

      if (isNativeNodeAddonPath(source)) {
        const resolved = await this.resolve(source, importer, {
          kind: options.kind,
          skipSelf: true,
        });
        const resolvedId =
          resolved !== null && typeof resolved.id === "string" && !resolved.id.startsWith("\0")
            ? toExistingCanonicalPath(resolved.id)
            : undefined;
        return {
          external: true,
          id:
            resolvedId === undefined
              ? source
              : toExternalModuleId(normalizeEsmImportSpecifier(resolvedId), options.kind),
        };
      }

      if (!isPackageImport(source)) {
        return undefined;
      }

      if (matchesExtensionSpecifier(input.extensionSpecifiers, source)) return undefined;
      if (isFrameworkRuntimeImport(source, importer)) {
        return {
          external: true,
          id: toExternalModuleId(resolveRuntimeLoaderFrameworkImport(source), options.kind),
        };
      }

      if (source.startsWith("#")) {
        const resolvedPackageImport = resolvePackageImport(source, importer, input.packageRoot);
        if (resolvedPackageImport !== undefined) {
          return isFrameworkPackagePath(resolvedPackageImport)
            ? {
                external: true,
                id: toExternalModuleId(
                  normalizeEsmImportSpecifier(resolvedPackageImport),
                  options.kind,
                ),
              }
            : { id: resolvedPackageImport };
        }
      }

      const externalModule = await resolveConfiguredExternalModule.call(this, {
        externalDependencies: input.externalDependencies,
        importer,
        kind: options.kind,
        packageRoot: input.packageRoot,
        source,
      });
      if (externalModule !== undefined) {
        const resolvedId =
          resolveExistingExternalFilePath(externalModule.resolvedId) ?? externalModule.resolvedId;
        const externalId = toExternalModuleId(
          normalizeEsmImportSpecifier(resolvedId),
          options.kind,
        );
        return await resolveExternalWithCommonJsInterop(
          externalId,
          resolvedId,
          options,
          commonJsByFilePath,
        );
      }

      if (importer === undefined || importer.startsWith("\0")) {
        return undefined;
      }

      const importerPath = resolve(importer);
      const resolved = await this.resolve(source, importer, {
        kind: options.kind,
        skipSelf: true,
      });

      if (isOwnedByPackageRoot(toCanonicalPath(importerPath), canonicalPackageRoot)) {
        if (resolved === null || typeof resolved.id !== "string") {
          throw new Error(
            `Cannot resolve package "${source}" imported from "${importerPath}". ` +
              `Install it with your package manager (e.g. \`pnpm install\`); ` +
              `a running \`eve dev\` retries on the next rebuild.`,
          );
        }

        if (isNativeNodeAddonPath(resolved.id)) {
          return {
            external: true,
            id: isNodeModulesPath(resolved.id)
              ? source
              : toExternalModuleId(
                  normalizeEsmImportSpecifier(toExistingCanonicalPath(resolved.id)),
                  options.kind,
                ),
          };
        }

        return isNodeModulesPath(resolved.id)
          ? await resolveExternalWithCommonJsInterop(
              source,
              resolved.id,
              options,
              commonJsByFilePath,
            )
          : undefined;
      }

      if (
        resolved === null ||
        resolved.external ||
        typeof resolved.id !== "string" ||
        resolved.id.startsWith("\0")
      ) {
        return undefined;
      }

      const canonicalResolvedId = toExistingCanonicalPath(resolved.id);
      if (isNativeNodeAddonPath(canonicalResolvedId)) {
        return {
          external: true,
          id: toExternalModuleId(normalizeEsmImportSpecifier(canonicalResolvedId), options.kind),
        };
      }

      if (
        isNodeModulesPath(canonicalResolvedId) &&
        !isFrameworkPackagePath(canonicalResolvedId) &&
        !canonicalOwnedPackageRoots.some((root) =>
          isOwnedByPackageRoot(canonicalResolvedId, root),
        ) &&
        isInstalledJavaScriptModule(canonicalResolvedId)
      ) {
        const externalId = toExternalModuleId(
          normalizeEsmImportSpecifier(canonicalResolvedId),
          options.kind,
        );
        return await resolveExternalWithCommonJsInterop(
          externalId,
          canonicalResolvedId,
          options,
          commonJsByFilePath,
        );
      }

      return undefined;
    },
    load: commonJsExternalProxyLoadHook,
  };
}

export function createDistributionPackageBoundaryPlugin(input: {
  readonly runtimeDependencies: readonly string[];
  readonly packageRoot: string;
}): Plugin {
  const declaredDependencies = new Set(input.runtimeDependencies);

  return {
    name: "eve-extension-distribution-package-boundary",
    async resolveId(source, importer, options) {
      if (!isPackageImport(source)) {
        return undefined;
      }

      if (source.startsWith("#")) {
        const resolved = await this.resolve(source, importer, {
          kind: options.kind,
          skipSelf: true,
        });
        if (
          resolved !== null &&
          typeof resolved.id === "string" &&
          !isPathInsideOrEqual(toCanonicalPath(resolved.id), toCanonicalPath(input.packageRoot))
        ) {
          const packageName = nearestPackageName(resolved.id);
          if (packageName !== undefined && !declaredDependencies.has(packageName)) {
            throw new Error(
              `Package import "${source}" resolves to undeclared package "${packageName}". ` +
                `Add "${packageName}" to dependencies, optionalDependencies, or peerDependencies.`,
            );
          }
        }
        return undefined;
      }

      if (isBuiltin(source)) {
        return { external: true, id: source };
      }

      const packageName = packageImportName(source);
      if (!declaredDependencies.has(packageName)) {
        throw new Error(
          `Package "${source}" is not declared by the extension. ` +
            `Add "${packageName}" to dependencies, optionalDependencies, or peerDependencies.`,
        );
      }

      let resolved = await this.resolve(source, importer, {
        kind: options.kind,
        skipSelf: true,
      });
      if (resolved === null) {
        resolved = await this.resolve(source, join(input.packageRoot, "package.json"), {
          kind: options.kind,
          skipSelf: true,
        });
      }
      if (resolved === null || typeof resolved.id !== "string") {
        throw new Error(
          `Cannot resolve declared package "${source}". Install the extension's dependencies before building.`,
        );
      }

      return { external: true, id: source };
    },
  };
}

async function resolveConfiguredExternalModule(
  this: PluginContext,
  input: {
    readonly externalDependencies: readonly string[];
    readonly importer: string | undefined;
    readonly kind: ImportKind;
    readonly packageRoot: string;
    readonly source: string;
  },
): Promise<ResolvedAuthoredExternalModule | undefined> {
  const packageName = resolveConfiguredExternalDependency(input.source, input.externalDependencies);
  if (packageName === undefined) {
    return undefined;
  }

  let resolved = await this.resolve(input.source, input.importer, {
    kind: input.kind,
    skipSelf: true,
  });
  if (resolved === null) {
    resolved = await this.resolve(input.source, join(input.packageRoot, "package.json"), {
      kind: input.kind,
      skipSelf: true,
    });
  }
  if (resolved === null || typeof resolved.id !== "string") {
    throw new Error(`Cannot resolve external package "${input.source}".`);
  }

  return { packageName, resolvedId: resolved.id };
}

export function normalizeExternalDependencies(
  externalDependencies: readonly string[] = [],
): string[] {
  return [...new Set(externalDependencies)].sort();
}

export function resolveConfiguredExternalDependency(
  source: string,
  externalDependencies: readonly string[],
): string | undefined {
  return externalDependencies.find(
    (dependencyName) => source === dependencyName || source.startsWith(`${dependencyName}/`),
  );
}

export function packageImportName(source: string): string {
  return source.startsWith("@") ? source.split("/", 2).join("/") : source.split("/", 1)[0]!;
}

function readPackageJson(packageRoot: string): { name?: unknown; type?: unknown } | undefined {
  try {
    return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      name?: unknown;
      type?: unknown;
    };
  } catch {
    return undefined;
  }
}

function nearestPackageName(filePath: string): string | undefined {
  const packageRoot = nearestPackageRoot(filePath);
  const name = packageRoot === undefined ? undefined : readPackageJson(packageRoot)?.name;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

function isHostBundleImportKind(kind: ImportKind): boolean {
  return kind === "import-statement" || kind === "dynamic-import";
}

function canHostBundleInstalledPackage(
  resolvedId: string,
  tracedDependencies: readonly string[],
  dependencyClosures: Map<string, readonly InstalledPackage[]>,
): boolean {
  const packageRoot = installedPackageRoot(resolvedId);
  if (packageRoot === undefined) return false;
  if (tracedDependencies.length === 0) return true;
  let closure = dependencyClosures.get(packageRoot);
  if (closure === undefined) {
    closure = installedDependencyClosure([packageRoot], { includeOptional: false });
    dependencyClosures.set(packageRoot, closure);
  }
  return closure.every(
    (installed) =>
      installed.name === undefined ||
      !matchesHostTracedDependency(installed.name, tracedDependencies),
  );
}

function nearestPackageRoot(filePath: string): string | undefined {
  if (!isAbsolute(filePath)) return undefined;
  let directory = dirname(toCanonicalPath(filePath));
  while (basename(directory) !== "node_modules") {
    if (existsSync(join(directory, "package.json"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

async function resolveExternalWithCommonJsInterop(
  externalId: string,
  resolvedFilePath: string,
  options: { readonly kind: ImportKind },
  commonJsByFilePath: Map<string, boolean>,
): Promise<{ readonly external: true; readonly id: string } | { readonly id: string }> {
  if (
    options.kind === "import-statement" &&
    (await isCommonJsModuleFile(resolvedFilePath, commonJsByFilePath))
  ) {
    return {
      id: `${VIRTUAL_CJS_EXTERNAL_PREFIX}${externalId}${VIRTUAL_CJS_EXTERNAL_SUFFIX}`,
    };
  }
  return { external: true, id: externalId };
}

async function isCommonJsModuleFile(
  filePath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cleanPath = stripPathQuery(filePath);
  const cached = cache.get(cleanPath);
  if (cached !== undefined) return cached;
  const result = await detectCommonJsModuleFile(cleanPath);
  cache.set(cleanPath, result);
  return result;
}

async function detectCommonJsModuleFile(cleanPath: string): Promise<boolean> {
  const extension = extname(cleanPath).toLowerCase();
  if (extension === ".cjs" || extension === ".cts") return true;
  if (
    extension === ".mjs" ||
    extension === ".mts" ||
    extension === ".json" ||
    extension === ".wasm" ||
    extension === ".node"
  ) {
    return false;
  }

  const packageType = nearestPackageType(cleanPath);
  if (packageType === "module") return false;
  if (packageType === "commonjs") return true;

  let source: string;
  try {
    source = readFileSync(cleanPath, "utf8");
  } catch {
    return false;
  }
  return !(await hasEsmModuleSyntaxWithRolldown(cleanPath, source));
}

function nearestPackageType(filePath: string): "commonjs" | "module" | undefined {
  const packageRoot = nearestPackageRoot(filePath);
  if (packageRoot === undefined) return undefined;
  const type = readPackageJson(packageRoot)?.type;
  return type === "module" || type === "commonjs" ? type : undefined;
}

function stripPathQuery(filePath: string): string {
  return existsSync(filePath) ? filePath : (filePath.split(/[?#]/u, 1)[0] ?? filePath);
}

function resolvePackageImport(
  source: string,
  importer: string | undefined,
  fallbackPackageRoot: string,
): string | undefined {
  const packageRoot =
    importer === undefined || importer.startsWith("\0")
      ? fallbackPackageRoot
      : (nearestPackageRoot(importer) ?? fallbackPackageRoot);
  try {
    const resolved = createRequire(join(packageRoot, "package.json")).resolve(source);
    return isPathInsideOrEqual(toCanonicalPath(resolved), toCanonicalPath(packageRoot))
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

let canonicalFrameworkPackageRoot: string | undefined;

function isFrameworkPackagePath(path: string): boolean {
  canonicalFrameworkPackageRoot ??= toCanonicalPath(resolvePackageRoot());
  return nearestPackageRoot(path) === canonicalFrameworkPackageRoot;
}

function isOwnedByPackageRoot(canonicalPath: string, canonicalPackageRoot: string): boolean {
  return (
    isAbsolute(canonicalPath) &&
    isPathInsideOrEqual(canonicalPath, canonicalPackageRoot) &&
    !isNodeModulesPath(`/${relative(canonicalPackageRoot, canonicalPath)}`)
  );
}

function isInstalledJavaScriptModule(filePath: string): boolean {
  const extension = extname(stripPathQuery(filePath)).toLowerCase();
  return extension === ".js" || extension === ".mjs" || extension === ".cjs";
}

export function isNativeNodeAddonPath(filePath: string): boolean {
  return extname(stripPathQuery(filePath)).toLowerCase() === ".node";
}

function toExternalModuleId(id: string, kind: string): string {
  return kind === "require-call" && id.startsWith("file:") ? fileURLToPath(id) : id;
}

function resolveExistingExternalFilePath(id: string): string | undefined {
  if (existsSync(id)) {
    return id;
  }

  for (const extension of RESOLVE_EXTENSIONS) {
    const candidate = `${id}${extension}`;

    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function isPackageImport(source: string): boolean {
  if (isPathImport(source)) {
    return false;
  }

  if (/^(?:node|data|file):/.test(source)) {
    return false;
  }

  return !source.startsWith("@/");
}

export function isPathImport(source: string): boolean {
  return source.startsWith(".") || source.startsWith("/") || /^[A-Za-z]:[\\/]/.test(source);
}

const SELF_MODIFICATION_MOUNT_SPECIFIERS = new Set([
  "eve/self-modification",
  "eve/extensions/self-modification/local",
  "eve/extensions/self-modification/remote",
]);

function isFrameworkRuntimeImport(source: string, importer: string | undefined): boolean {
  if (SELF_MODIFICATION_MOUNT_SPECIFIERS.has(source)) return false;
  if (source === "eve" || source.startsWith("eve/")) {
    return true;
  }

  if (source === "workflow" || source.startsWith("workflow/") || source.startsWith("@workflow/")) {
    return importer === undefined || !isNodeModulesPath(importer);
  }

  return false;
}

function assertPortableFrameworkImport(source: string): never {
  throw new Error(
    `Cannot compile a portable bundle: authored code imports the eve-internal specifier "${source}", which has no public package export.`,
  );
}

function resolveFrameworkRuntimeImport(source: string): string {
  if (source === "eve" || source.startsWith("eve/")) {
    return source;
  }
  return normalizeEsmImportSpecifier(resolveWorkflowModulePath(source));
}

function resolveRuntimeLoaderFrameworkImport(source: string): string {
  if (source === "eve" || source.startsWith("eve/")) {
    return normalizeEsmImportSpecifier(resolvePackageDependencyPath(source));
  }
  return resolveFrameworkRuntimeImport(source);
}

export function isNodeModulesPath(path: string): boolean {
  return path.replaceAll("\\", "/").includes("/node_modules/");
}

export function isAuthoredSourcePath(path: string): boolean {
  return isAbsolute(path) && !isNodeModulesPath(path);
}

export function resolveAuthoredPackageRoot(modulePath: string): string {
  const packageRoot = findAuthoredPackageRoot(dirname(modulePath));
  if (packageRoot === undefined) {
    throw new Error(`Failed to resolve the authored package root for "${modulePath}".`);
  }
  return packageRoot;
}

export function findAuthoredPackageRoot(directory: string): string | undefined {
  let currentDirectory = directory;

  while (true) {
    if (existsSync(join(currentDirectory, "package.json"))) {
      return realpathSync(currentDirectory);
    }

    const parentDirectory = dirname(currentDirectory);

    if (parentDirectory === currentDirectory) {
      return undefined;
    }

    currentDirectory = parentDirectory;
  }
}

function toExistingCanonicalPath(filePath: string): string {
  return isAbsolute(filePath) ? toCanonicalPath(filePath) : filePath;
}

function toCanonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}
