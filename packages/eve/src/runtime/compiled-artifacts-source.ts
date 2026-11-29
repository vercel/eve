export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource;

export interface RuntimeBundledCompiledArtifactsSource {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly moduleMapLoaderPath?: string;
  readonly sandboxScope?: string;
  readonly sandboxAppRoot?: string;
  readonly durableReference?: "development-generation";
  /** Opaque, JSON-safe reference a materializer turns back into the files under `appRoot`. */
  readonly materializationRef?: string;
  /**
   * The deployment's own artifacts, whose schedule collections replace the same-named ones in this
   * bundle. A schedule's deliveries reach only the deployment that compiled it, so a bundle that
   * the deployment serves for another agent must arm its schedules under the deployment's own.
   */
  readonly scheduleCollectionsSource?: RuntimeCompiledArtifactsSource;
}

export function createBundledRuntimeCompiledArtifactsSource(
  sandboxScope?: string,
): RuntimeBundledCompiledArtifactsSource {
  return sandboxScope === undefined ? { kind: "bundled" } : { kind: "bundled", sandboxScope };
}

export function createDiskRuntimeCompiledArtifactsSource(
  appRoot: string,
  options: {
    readonly durableReference?: "development-generation";
    readonly moduleMapLoaderPath?: string;
    readonly sandboxAppRoot?: string;
    readonly sandboxScope?: string;
  } = {},
): RuntimeDiskCompiledArtifactsSource {
  if (
    options.moduleMapLoaderPath !== undefined ||
    options.sandboxAppRoot !== undefined ||
    options.sandboxScope !== undefined ||
    options.durableReference !== undefined
  ) {
    return {
      appRoot,
      durableReference: options.durableReference,
      kind: "disk",
      moduleMapLoaderPath: options.moduleMapLoaderPath,
      sandboxAppRoot: options.sandboxAppRoot,
      sandboxScope: options.sandboxScope,
    };
  }

  return {
    appRoot,
    kind: "disk",
  };
}

export function getRuntimeCompiledArtifactsSandboxAppRoot(
  source: RuntimeCompiledArtifactsSource,
): string | undefined {
  return source.kind === "disk" ? (source.sandboxAppRoot ?? source.appRoot) : undefined;
}

export function getRuntimeCompiledArtifactsCacheKey(
  source: RuntimeCompiledArtifactsSource,
): string {
  if (source.kind !== "disk") {
    return "bundled";
  }

  const base =
    source.moduleMapLoaderPath !== undefined
      ? `disk:${source.appRoot}:authored-source:${source.moduleMapLoaderPath}`
      : `disk:${source.appRoot}`;

  return source.scheduleCollectionsSource === undefined
    ? base
    : `${base}:schedules=${getRuntimeCompiledArtifactsCacheKey(source.scheduleCollectionsSource)}`;
}
