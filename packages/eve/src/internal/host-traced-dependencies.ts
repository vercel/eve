import type { HostBuildMetadata } from "#compiler/host-metadata.js";
import { EVE_PACKAGE_NAME } from "#internal/package-name.js";

export const OPTIONAL_ENGINE_PACKAGES_BY_BACKEND_NAME: Readonly<Record<string, string>> = {
  "just-bash": "just-bash",
};

export function collectHostTracedDependencies(
  hostMetadata: Pick<HostBuildMetadata, "extensionMounts" | "externalDependencies" | "nodes">,
): string[] {
  const backendNames = new Set(
    Object.values(hostMetadata.nodes).map((node) => node.sandboxProviderName),
  );
  const configuredEngines = Object.entries(OPTIONAL_ENGINE_PACKAGES_BY_BACKEND_NAME)
    .filter(([backendName]) => backendNames.has(backendName))
    .map(([, packageName]) => packageName);
  const extensionExternals = hostMetadata.extensionMounts
    .flatMap((mount) => mount.externalDependencies)
    .map((dependency) => `${dependency}*`);

  return [
    ...new Set([...configuredEngines, ...hostMetadata.externalDependencies, ...extensionExternals]),
  ].filter(
    (dependency) => dependency !== EVE_PACKAGE_NAME && dependency !== `${EVE_PACKAGE_NAME}*`,
  );
}

export function matchesHostTracedDependency(
  packageName: string,
  tracedDependencies: readonly string[],
): boolean {
  return tracedDependencies.some((dependency) =>
    dependency.endsWith("*")
      ? packageName.startsWith(dependency.slice(0, -1))
      : packageName === dependency,
  );
}
