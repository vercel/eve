import type { HostBuildMetadata } from "#shared/host-metadata.js";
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
