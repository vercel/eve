import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  checkExtensionVersionCompatibility,
  EXTENSION_COMPATIBILITY_MANIFEST_FILENAME,
  parseExtensionCompatibilityManifest,
  UnsupportedExtensionManifestVersionError,
} from "#compiler/extension-compatibility.js";
import { createDiscoverErrorDiagnostic, type DiscoverDiagnostic } from "#discover/diagnostics.js";
import { parseExtensionMountSpecifier } from "#discover/extension-specifier.js";
import { SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS } from "#discover/filesystem.js";
import type { ExtensionSourceRef } from "#discover/manifest.js";
import { type ProjectSource, readPackageJsonName } from "#discover/project-source.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { tryResolveExtensionExternalDependency } from "#internal/nitro/host/extension-external-dependencies.js";
import {
  parseBuiltInExtensionPackageRoots,
  parseExtensionPackageRoots,
} from "#shared/extension-package-contract.js";
import { isObject } from "#shared/guards.js";

const DISCOVER_EXTENSION_MOUNT_UNRESOLVED = "discover/extension-mount-unresolved";

const DISCOVER_EXTENSION_MOUNT_SUBPATH_UNSUPPORTED = "discover/extension-mount-subpath-unsupported";

export const DISCOVER_EXTENSION_MOUNT_AMBIGUOUS = "discover/extension-mount-ambiguous";

export const DISCOVER_EXTENSION_MOUNT_MISSING_DECLARATION =
  "discover/extension-mount-missing-declaration";

export const DISCOVER_EXTENSION_NESTED_MOUNT_UNSUPPORTED =
  "discover/extension-nested-mount-unsupported";

const DISCOVER_EXTENSION_PACKAGE_INVALID = "discover/extension-package-invalid";

export const DISCOVER_EXTENSION_COMPATIBILITY_INVALID = "discover/extension-compatibility-invalid";

export const DISCOVER_EXTENSION_VERSION_INCOMPATIBLE = "discover/extension-version-incompatible";

export const DISCOVER_EXTENSION_AGENT_CONFIG_UNSUPPORTED =
  "discover/extension-agent-config-unsupported";

export const DISCOVER_EXTENSION_SANDBOX_UNSUPPORTED = "discover/extension-sandbox-unsupported";
export const DISCOVER_EXTENSION_MEMORY_UNSUPPORTED = "discover/extension-memory-unsupported";

export const DISCOVER_EXTENSION_INSTRUMENTATION_UNSUPPORTED =
  "discover/extension-instrumentation-unsupported";

interface ExtensionMountLocation {
  readonly namespace: string;
  readonly specifier: string;
  readonly packageName: string;
  readonly packageRoot: string;
  readonly sourceRoot: string;
  readonly externalDependencies: readonly string[];
}

interface ExtensionMountPackageLocation {
  readonly namespace: string;
  readonly specifier: string;
  readonly packageName: string;
  readonly packageRoot: string;
  readonly authoredSourceRoot?: string;
  readonly distRoot: string;
  readonly builtIn: boolean;
  readonly optionalDependencies: ReadonlySet<string>;
}

export function mountNamespace(logicalPath: string): string {
  const base = logicalPath.slice(logicalPath.lastIndexOf("/") + 1);
  for (const extension of SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS) {
    if (base.toLowerCase().endsWith(extension)) {
      return base.slice(0, base.length - extension.length);
    }
  }
  return base;
}

export function mountRefNamespace(logicalPath: string): string {
  const remainder = logicalPath.replace(/^extensions\//, "");
  const slashIndex = remainder.indexOf("/");
  if (slashIndex !== -1) {
    return remainder.slice(0, slashIndex);
  }
  return mountNamespace(logicalPath);
}

export async function validateExtensionCompatibilityAtRoot(input: {
  readonly appRoot: string;
  readonly optionalDependencies?: ReadonlySet<string>;
  readonly packageName: string;
  readonly source: ProjectSource;
  readonly sourceRoot: string;
}): Promise<{
  readonly diagnostics: DiscoverDiagnostic[];
  readonly externalDependencies: readonly string[];
}> {
  const compatibilityPath = join(input.sourceRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME);
  let compatibility;
  try {
    compatibility = parseExtensionCompatibilityManifest(
      await input.source.readTextFile(compatibilityPath),
      compatibilityPath,
    );
  } catch (error) {
    if (error instanceof UnsupportedExtensionManifestVersionError) {
      return {
        diagnostics: [
          createDiscoverErrorDiagnostic({
            code: DISCOVER_EXTENSION_VERSION_INCOMPATIBLE,
            message: `Extension "${input.packageName}" uses an old epoch-based distribution manifest at "${compatibilityPath}". Rebuild the extension with this eve release or install a compatible extension release.`,
            sourcePath: compatibilityPath,
          }),
        ],
        externalDependencies: [],
      };
    }
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_COMPATIBILITY_INVALID,
          message: `Extension "${input.packageName}" has no valid compatibility manifest at "${compatibilityPath}". Rebuild or reinstall the extension. ${error instanceof Error ? error.message : String(error)}`,
          sourcePath: compatibilityPath,
        }),
      ],
      externalDependencies: [],
    };
  }

  const incompatible = checkExtensionVersionCompatibility(
    compatibility,
    resolveInstalledPackageInfo().version,
  );
  if (incompatible !== undefined) {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_VERSION_INCOMPATIBLE,
          message:
            incompatible.kind === "newer-eve"
              ? `Extension "${input.packageName}" was built with eve ${incompatible.minimumVersion}. Upgrade eve to ${incompatible.minimumVersion} or later, or install an extension built with your eve version.`
              : `Extension "${input.packageName}" requires distribution contract ${incompatible.contractMajor}, which this eve does not support. Rebuild the extension with this eve or install a compatible extension release.`,
          sourcePath: compatibilityPath,
        }),
      ],
      externalDependencies: [],
    };
  }

  const externalDependencies = await resolveActiveExtensionExternalDependencies(
    input.source,
    input.sourceRoot,
    input.appRoot,
    compatibility.build?.externalDependencies ?? [],
    input.optionalDependencies ?? new Set(),
  );

  return { diagnostics: [], externalDependencies };
}

export async function locateExtensionMount(input: {
  readonly source: ProjectSource;
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly mount: ExtensionSourceRef;
  readonly namespace: string;
}): Promise<{ location?: ExtensionMountLocation; diagnostics: DiscoverDiagnostic[] }> {
  const locatedPackage = await locateExtensionMountPackage(input);
  if (locatedPackage.location === undefined) {
    return { diagnostics: locatedPackage.diagnostics };
  }

  const { location } = locatedPackage;
  if (location.builtIn) {
    return {
      location: {
        namespace: location.namespace,
        specifier: location.specifier,
        packageName: location.packageName,
        packageRoot: location.packageRoot,
        sourceRoot: location.distRoot,
        externalDependencies: [],
      },
      diagnostics: [],
    };
  }

  const validated = await validateExtensionCompatibilityAtRoot({
    appRoot: input.appRoot,
    optionalDependencies: location.optionalDependencies,
    packageName: location.packageName,
    source: input.source,
    sourceRoot: location.distRoot,
  });
  if (validated.diagnostics.length > 0) {
    return { diagnostics: validated.diagnostics };
  }

  return {
    location: {
      namespace: location.namespace,
      specifier: location.specifier,
      packageName: location.packageName,
      packageRoot: location.packageRoot,
      sourceRoot: location.distRoot,
      externalDependencies: validated.externalDependencies,
    },
    diagnostics: [],
  };
}

export async function locateExtensionMountPackage(input: {
  readonly source: ProjectSource;
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly mount: ExtensionSourceRef;
  readonly namespace: string;
}): Promise<{
  location?: ExtensionMountPackageLocation;
  diagnostics: DiscoverDiagnostic[];
}> {
  const mountPath = join(input.agentRoot, input.mount.logicalPath);
  const { namespace } = input;

  let text: string;
  try {
    text = await input.source.readTextFile(mountPath);
  } catch {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_MOUNT_UNRESOLVED,
          message: `Could not read extension mount "${input.mount.logicalPath}".`,
          sourcePath: mountPath,
        }),
      ],
    };
  }

  const specifier = parseExtensionMountSpecifier(text);
  if (specifier === null) {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_MOUNT_UNRESOLVED,
          message:
            `Extension mount "${input.mount.logicalPath}" must default-export a mounted extension, ` +
            `e.g. \`export default crm({ ... })\` or \`export { default } from "@acme/crm"\`.`,
          sourcePath: mountPath,
        }),
      ],
    };
  }

  const resolvedPackage = await resolvePackageRoot({
    source: input.source,
    appRoot: input.appRoot,
    mountDirectory: dirname(mountPath),
    specifier,
  });
  if (resolvedPackage === null) {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_MOUNT_UNRESOLVED,
          message: `Could not resolve extension package "${specifier}" mounted by "${input.mount.logicalPath}".`,
          sourcePath: mountPath,
        }),
      ],
    };
  }

  const { packageRoot, subpath } = resolvedPackage;
  const manifestPath = join(packageRoot, "package.json");
  let pkg: {
    name?: unknown;
    dependencies?: unknown;
    optionalDependencies?: unknown;
    peerDependencies?: unknown;
    peerDependenciesMeta?: unknown;
    eve?: { extension?: unknown; builtInExtensions?: unknown };
  };
  try {
    pkg = JSON.parse(await input.source.readTextFile(manifestPath)) as typeof pkg;
  } catch {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_PACKAGE_INVALID,
          message: `Extension package "${specifier}" has no readable package.json at "${manifestPath}".`,
          sourcePath: manifestPath,
        }),
      ],
    };
  }

  const builtInExtension = parseBuiltInExtensionPackageRoots(pkg.eve?.builtInExtensions, subpath);
  const extension = builtInExtension ?? parseExtensionPackageRoots(pkg.eve?.extension);
  if (extension === null) {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_PACKAGE_INVALID,
          message: `Package "${specifier}" is not an eve extension: its package.json must declare \`eve.extension.dist\`.`,
          sourcePath: manifestPath,
        }),
      ],
    };
  }

  const packageName =
    typeof pkg.name === "string" && pkg.name.length > 0
      ? pkg.name
      : (resolvedPackage.packageName ?? specifier);

  if (builtInExtension === null && subpath !== ".") {
    return {
      diagnostics: [
        createDiscoverErrorDiagnostic({
          code: DISCOVER_EXTENSION_MOUNT_SUBPATH_UNSUPPORTED,
          message:
            `Extension mount "${input.mount.logicalPath}" cannot mount subpath "${specifier}" from package "${packageName}". ` +
            `Import the extension from its package root and pass any configuration in this mount file, ` +
            `e.g. \`import ext from "<extension-package>"; export default ext({ ... })\`.`,
          sourcePath: mountPath,
        }),
      ],
    };
  }

  const baseLocation = {
    namespace,
    specifier,
    packageName,
    packageRoot,
    builtIn: builtInExtension !== null,
    distRoot: resolve(packageRoot, extension.dist),
    optionalDependencies: collectOptionalPackageDependencies(pkg),
  };
  const location =
    extension.source === undefined
      ? baseLocation
      : { ...baseLocation, authoredSourceRoot: resolve(packageRoot, extension.source) };

  return {
    location,
    diagnostics: [],
  };
}

async function resolvePackageRoot(input: {
  readonly source: ProjectSource;
  readonly appRoot: string;
  readonly mountDirectory: string;
  readonly specifier: string;
}): Promise<{
  readonly packageRoot: string;
  readonly subpath: string;
  readonly packageName?: string;
} | null> {
  if (input.specifier.startsWith(".") || isAbsolute(input.specifier)) {
    const target = resolve(input.mountDirectory, input.specifier);
    return (await hasPackageJson(input.source, target))
      ? { packageRoot: target, subpath: "." }
      : null;
  }

  const packageName = bareSpecifierPackagePath(input.specifier);
  const subpath = packageSpecifierSubpath(input.specifier, packageName);
  if ((await readPackageJsonName(input.source, input.appRoot)) === packageName) {
    return { packageRoot: resolve(input.appRoot), subpath, packageName };
  }
  const packageRoot = await findInstalledPackageInAncestors(
    input.source,
    input.appRoot,
    packageName,
  );
  return packageRoot === null ? null : { packageRoot, subpath, packageName };
}

async function resolveActiveExtensionExternalDependencies(
  source: ProjectSource,
  distRoot: string,
  appRoot: string,
  externalDependencies: readonly string[],
  optionalDependencies: ReadonlySet<string>,
): Promise<readonly string[]> {
  const active: string[] = [];
  for (const dependency of externalDependencies) {
    if (!optionalDependencies.has(dependency)) {
      active.push(dependency);
      continue;
    }
    const installed =
      source.kind === "disk"
        ? tryResolveExtensionExternalDependency(dependency, [distRoot, appRoot]) !== undefined
        : (await findInstalledPackageInAncestors(source, distRoot, dependency)) !== null ||
          (await findInstalledPackageInAncestors(source, appRoot, dependency)) !== null;
    if (installed) {
      active.push(dependency);
    }
  }
  return active;
}

async function findInstalledPackageInAncestors(
  source: ProjectSource,
  startDir: string,
  packageName: string,
): Promise<string | null> {
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", packageName);
    if (await hasPackageJson(source, candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function collectOptionalPackageDependencies(pkg: {
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly peerDependenciesMeta?: unknown;
}): ReadonlySet<string> {
  const optional = new Set(
    isObject(pkg.optionalDependencies) ? Object.keys(pkg.optionalDependencies) : [],
  );
  const dependencies = isObject(pkg.dependencies) ? pkg.dependencies : undefined;
  const peerMeta = isObject(pkg.peerDependenciesMeta) ? pkg.peerDependenciesMeta : undefined;
  if (isObject(pkg.peerDependencies)) {
    for (const name of Object.keys(pkg.peerDependencies)) {
      const entry =
        peerMeta !== undefined && Object.hasOwn(peerMeta, name) ? peerMeta[name] : undefined;
      if (isObject(entry) && entry.optional === true) {
        if (dependencies === undefined || !Object.hasOwn(dependencies, name)) {
          optional.add(name);
        }
      } else {
        optional.delete(name);
      }
    }
  }
  return optional;
}

function packageSpecifierSubpath(specifier: string, packageName: string): string {
  const subpath = specifier.slice(packageName.length);
  return subpath.length === 0 ? "." : `.${subpath}`;
}

function bareSpecifierPackagePath(specifier: string): string {
  const segments = specifier.split("/");
  if (specifier.startsWith("@")) {
    return segments.slice(0, 2).join("/");
  }
  return segments[0] ?? specifier;
}

async function hasPackageJson(source: ProjectSource, packageRoot: string): Promise<boolean> {
  return (await source.stat(join(packageRoot, "package.json"))) === "file";
}
