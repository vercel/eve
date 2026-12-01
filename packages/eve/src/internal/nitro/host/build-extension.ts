import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_COMPATIBILITY_MANIFEST_KIND,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
  writeExtensionCompatibilityManifest,
} from "#compiler/extension-compatibility.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { discoverFlatModuleSource, readSortedDirectoryEntries } from "#discover/grammar.js";
import { createDiskProjectSource } from "#discover/project-source.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  emitExtensionDistribution,
  ExtensionOutputRestoreError,
  replaceExtensionBuildOutput,
  toJsIdentifier,
} from "#internal/nitro/host/extension-distribution.js";
import { parseExtensionPackageRoots } from "#shared/extension-package-contract.js";

export interface ExtensionBuildConfig {
  readonly sourceRoot: string;
  readonly distRoot: string;
  readonly outDir: string;
  readonly packageName: string;
  readonly shortName: string;
  readonly runtimeDependencies: readonly string[];
  readonly externalDependencies: readonly string[];
}

export const EXTENSION_BUILD_STAGING_DIRECTORY_PREFIX = ".eve-extension-build-";

export async function tryReadExtensionBuildConfig(
  rootDir: string,
): Promise<ExtensionBuildConfig | null> {
  const appRoot = resolve(rootDir);
  let pkg: {
    name?: unknown;
    eve?: { extension?: unknown };
    dependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
    peerDependencies?: Record<string, unknown>;
  };
  try {
    pkg = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as typeof pkg;
  } catch {
    return null;
  }

  const extension = parseExtensionPackageRoots(pkg.eve?.extension);
  if (extension === null) {
    return null;
  }
  if (extension.source === undefined) {
    throw new Error(
      "`eve.extension.dist` is declared without `eve.extension.source`. Building an extension requires the authoring root; add `eve.extension.source` to package.json.",
    );
  }

  const sourceRoot = resolve(appRoot, extension.source);
  const distRoot = resolve(appRoot, extension.dist);
  const outDir = dirname(distRoot);
  assertManagedPackagePath(appRoot, sourceRoot, "eve.extension.source");
  assertManagedPackagePath(appRoot, distRoot, "eve.extension.dist");
  assertManagedPackagePath(appRoot, outDir, "eve.extension.dist output directory");
  if (sourceRoot === distRoot) {
    throw new Error("`eve.extension.source` and `eve.extension.dist` must be different paths.");
  }
  if (
    sourceRoot === outDir ||
    sourceRoot.startsWith(`${outDir}${sep}`) ||
    outDir.startsWith(`${sourceRoot}${sep}`)
  ) {
    throw new Error("`eve.extension.source` and the managed dist output cannot overlap.");
  }

  const packageName = typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : "extension";
  const runtimeDependencies = [
    ...new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]),
  ].sort();
  const externalDependencies = [...(extension.externalDependencies ?? [])].sort();
  const undeclaredExternalDependencies = externalDependencies.filter(
    (dependency) => !runtimeDependencies.includes(dependency),
  );
  if (undeclaredExternalDependencies.length > 0) {
    throw new Error(
      `\`eve.extension.externalDependencies\` must name packages declared in dependencies, optionalDependencies, or peerDependencies. Missing runtime declarations: ${undeclaredExternalDependencies.join(", ")}.`,
    );
  }
  return {
    sourceRoot,
    distRoot,
    outDir,
    packageName,
    shortName: toJsIdentifier(packageName.slice(packageName.lastIndexOf("/") + 1)),
    runtimeDependencies,
    externalDependencies,
  };
}

export async function buildExtensionPackage(
  rootDir: string,
  config: ExtensionBuildConfig,
): Promise<string> {
  const appRoot = resolve(rootDir);
  const source = createDiskProjectSource();
  const { diagnostics, manifest } = await discoverAgent({
    agentRoot: config.sourceRoot,
    appRoot,
    source,
    role: "extension",
  });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `Cannot build extension "${config.packageName}":\n${errors
        .map((diagnostic) => `  - ${diagnostic.message}`)
        .join("\n")}`,
    );
  }

  const declarationModule = discoverFlatModuleSource({
    rootEntries: await readSortedDirectoryEntries(source, config.sourceRoot),
    rootPath: config.sourceRoot,
    slotName: "extension",
  }).module;
  if (declarationModule === undefined) {
    throw new Error(
      `Cannot build extension "${config.packageName}": its source root "${config.sourceRoot}" is missing an "extension.<ext>" declaration. Add \`export default defineExtension(...)\` there (with or without config).`,
    );
  }

  const transactionRoot = await mkdtemp(join(appRoot, EXTENSION_BUILD_STAGING_DIRECTORY_PREFIX));
  const stagedOutDir = join(transactionRoot, "output");
  const stagedDistRoot = join(stagedOutDir, relative(config.outDir, config.distRoot));
  let preserveTransactionRoot = false;
  try {
    await mkdir(stagedDistRoot, { recursive: true });
    await emitExtensionDistribution({
      appRoot,
      declarationModule,
      declarationsRoot: join(transactionRoot, "declarations"),
      manifest,
      runtimeDependencies: config.runtimeDependencies,
      shortName: config.shortName,
      sourceRoot: config.sourceRoot,
      stagedDistRoot,
      stagedOutDir,
      transactionRoot,
    });
    await ensureExtensionExports(appRoot, config.outDir);
    await writeExtensionCompatibilityManifest(stagedDistRoot, {
      kind: EXTENSION_COMPATIBILITY_MANIFEST_KIND,
      formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
      builtWithEve: resolveInstalledPackageInfo().version,
      contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
      ...(config.externalDependencies.length === 0
        ? {}
        : { build: { externalDependencies: config.externalDependencies } }),
    });
    await replaceExtensionBuildOutput({ outDir: config.outDir, stagedOutDir, transactionRoot });
    return config.outDir;
  } catch (error) {
    preserveTransactionRoot = error instanceof ExtensionOutputRestoreError;
    throw error;
  } finally {
    if (!preserveTransactionRoot) {
      await rm(transactionRoot, { force: true, recursive: true });
    }
  }
}

async function ensureExtensionExports(appRoot: string, outDir: string): Promise<void> {
  const pkgPath = join(appRoot, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
  const outputPath = relative(appRoot, outDir).replaceAll("\\", "/");
  const prefix = outputPath.startsWith(".") ? outputPath : `./${outputPath}`;
  const managed = {
    ".": { types: `${prefix}/index.d.ts`, default: `${prefix}/index.mjs` },
    "./tools": {
      types: `${prefix}/tools/index.d.ts`,
      default: `${prefix}/tools/index.mjs`,
    },
  } as const;
  const exports =
    typeof pkg.exports === "object" && pkg.exports !== null && !Array.isArray(pkg.exports)
      ? (pkg.exports as Record<string, unknown>)
      : {};

  let changed = false;
  for (const [subpath, target] of Object.entries(managed)) {
    const current = exports[subpath];
    const matches =
      typeof current === "object" &&
      current !== null &&
      (current as { types?: unknown }).types === target.types &&
      (current as { default?: unknown }).default === target.default;
    if (!matches) {
      exports[subpath] = target;
      changed = true;
    }
  }
  if (changed) {
    pkg.exports = exports;
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }
}

function assertManagedPackagePath(appRoot: string, path: string, field: string): void {
  const rel = relative(appRoot, path);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`\`${field}\` must point to a directory inside the extension package.`);
  }
}
