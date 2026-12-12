import { dirname, join } from "node:path";

import type { ExtensionMountMetadata, HostBuildMetadata } from "#shared/host-metadata.js";
import {
  canonicalizePath,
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
  readonly pruneVercelCliOidcRefresh?: boolean;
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

  return {
    checkedExternals: hostMetadata.externalDependencies,
    pruneSandboxProviders:
      input.preset === "vercel" &&
      ![...backendNames].some((backendName) => LOCAL_SANDBOX_BACKEND_NAMES.has(backendName)),
    pruneVercelCliOidcRefresh: input.preset === "vercel",
    traceDeps: collectHostTracedDependencies(hostMetadata),
    untracedExternals,
  };
}

function exactPackageSpecifierRegex(specifier: string): RegExp {
  return new RegExp(`^${escapeRegex(specifier)}(?:[?#]|$)`);
}

export function createHostNoExternals(
  stepTargets: readonly string[],
  extensionMounts: readonly ExtensionMountMetadata[] = [],
): (string | RegExp)[] {
  const seenSpecifiers = new Set<string>();
  const specifierPatterns: RegExp[] = [];
  const addSpecifier = (specifier: string) => {
    if (seenSpecifiers.has(specifier)) return;
    seenSpecifiers.add(specifier);
    specifierPatterns.push(exactPackageSpecifierRegex(specifier));
  };
  const mountPaths = extensionMounts.flatMap((mount) => {
    addSpecifier(mount.specifier);
    const canonicalRoot = canonicalizePath(mount.sourceRoot);
    const entries = [
      `${mount.sourceRoot}/`,
      `${join(dirname(mount.sourceRoot), EXTENSION_CHUNK_DIRECTORY)}/`,
      `${canonicalRoot}/`,
      `${join(dirname(canonicalRoot), EXTENSION_CHUNK_DIRECTORY)}/`,
    ];
    if (mount.programmaticImport !== undefined) {
      addSpecifier(mount.programmaticImport.specifier);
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
