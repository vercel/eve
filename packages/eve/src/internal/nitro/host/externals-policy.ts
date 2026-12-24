import { dirname, join } from "node:path";

import type { ExtensionMountMetadata, HostBuildMetadata } from "#shared/host-metadata.js";
import {
  canonicalizePath,
  collectExtensionBundleSpecifiers,
  EXTENSION_CHUNK_DIRECTORY,
  parseExtensionMountId,
} from "#internal/bundler/extension-mount-plugin.js";
import { escapeRegex } from "#internal/bundler/filters.js";
import {
  collectHostTracedDependencies,
  OPTIONAL_ENGINE_PACKAGES_BY_BACKEND_NAME,
} from "#internal/host-traced-dependencies.js";

const LOCAL_SANDBOX_BACKEND_NAMES = new Set([
  "docker",
  "host",
  ...Object.keys(OPTIONAL_ENGINE_PACKAGES_BY_BACKEND_NAME),
]);

export interface ExternalsPolicy {
  readonly traceDeps: readonly string[];
  readonly untracedExternals: readonly string[];
  readonly checkedExternals: readonly string[];
  readonly pruneSandboxProviders: boolean;
}

export function createExternalsPolicy(input: {
  readonly hostMetadata: Pick<
    HostBuildMetadata,
    "extensionMounts" | "externalDependencies" | "nodes"
  >;
  readonly preset: "vercel" | undefined;
}): ExternalsPolicy {
  const { hostMetadata } = input;
  const backendNames = new Set(
    Object.values(hostMetadata.nodes)
      .map((node) => node.sandboxProviderName)
      .filter((providerName): providerName is string => providerName !== undefined),
  );
  const untracedExternals = Object.entries(OPTIONAL_ENGINE_PACKAGES_BY_BACKEND_NAME)
    .filter(([backendName]) => !backendNames.has(backendName))
    .map(([, packageName]) => packageName);
  // A trailing `*` asks Nitro for a full package trace, so a configured external
  // keeps files no module imports (such as `.wasm` assets) in the hosted output.
  const configuredExternals = new Set(hostMetadata.externalDependencies);
  const traceDeps = collectHostTracedDependencies(hostMetadata).map((dependency) =>
    configuredExternals.has(dependency) ? `${dependency}*` : dependency,
  );

  return {
    checkedExternals: hostMetadata.externalDependencies,
    pruneSandboxProviders:
      input.preset === "vercel" &&
      ![...backendNames].some((backendName) => LOCAL_SANDBOX_BACKEND_NAMES.has(backendName)),
    traceDeps: [...new Set(traceDeps)],
    untracedExternals,
  };
}

function packageOrSubpathSpecifierRegex(specifier: string): RegExp {
  return new RegExp(`^${escapeRegex(specifier)}(?:[/?#]|$)`);
}

export function createHostNoExternals(
  stepTargets: readonly string[],
  extensionMounts: readonly ExtensionMountMetadata[] = [],
): (string | RegExp)[] {
  const specifierPatterns = [...collectExtensionBundleSpecifiers(extensionMounts)].map(
    packageOrSubpathSpecifierRegex,
  );
  const mountPaths = extensionMounts.flatMap((mount) => {
    const canonicalRoot = canonicalizePath(mount.sourceRoot);
    const entries = [
      `${mount.sourceRoot}/`,
      `${join(dirname(mount.sourceRoot), EXTENSION_CHUNK_DIRECTORY)}/`,
      `${canonicalRoot}/`,
      `${join(dirname(canonicalRoot), EXTENSION_CHUNK_DIRECTORY)}/`,
    ];
    if (mount.programmaticImport !== undefined) {
      entries.push(mount.programmaticImport.entryPath);
    }
    return entries;
  });
  return [
    ...new Set([
      ...stepTargets.map((target) => parseExtensionMountId(target).filePath),
      ...mountPaths,
    ]),
    ...specifierPatterns,
  ];
}
