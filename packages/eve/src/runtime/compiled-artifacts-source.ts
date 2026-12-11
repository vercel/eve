import type { CompileMetadata } from "#shared/compile-artifact.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource
  | RuntimeMemoryCompiledArtifactsSource;

export type MemoryModelMetadataSource = ModelMetadata | (() => Promise<ModelMetadata>);

export interface RuntimeMemoryCompiledArtifactsSource {
  readonly appRoot: string;
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly id: string;
  readonly kind: "memory";
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: MemoryModelMetadataSource;
  readonly sandboxAppRoot?: string;
  sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
  readonly sandboxScope?: string;
}

export interface RuntimeBundledCompiledArtifactsSource {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
}

export function createBundledRuntimeCompiledArtifactsSource(
  sandboxScope?: string,
): RuntimeBundledCompiledArtifactsSource {
  return sandboxScope === undefined ? { kind: "bundled" } : { kind: "bundled", sandboxScope };
}

export function createDiskRuntimeCompiledArtifactsSource(
  appRoot: string,
  options: {
    readonly sandboxAppRoot?: string;
    readonly sandboxScope?: string;
  } = {},
): RuntimeDiskCompiledArtifactsSource {
  if (options.sandboxAppRoot !== undefined || options.sandboxScope !== undefined) {
    return {
      appRoot,
      kind: "disk",
      sandboxAppRoot: options.sandboxAppRoot,
      sandboxScope: options.sandboxScope,
    };
  }
  return { appRoot, kind: "disk" };
}

export function createMemoryRuntimeCompiledArtifactsSource(input: {
  readonly appRoot: string;
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly id: string;
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: MemoryModelMetadataSource;
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
}): RuntimeMemoryCompiledArtifactsSource {
  return {
    ...input,
    kind: "memory",
  };
}

export function getRuntimeCompiledArtifactsSandboxAppRoot(
  source: RuntimeCompiledArtifactsSource,
): string | undefined {
  return source.kind === "disk" || source.kind === "memory"
    ? (source.sandboxAppRoot ?? source.appRoot)
    : undefined;
}

export function getRuntimeCompiledArtifactsCacheKey(
  source: RuntimeCompiledArtifactsSource,
): string {
  if (source.kind === "memory") return `memory:${source.id}`;
  if (source.kind !== "disk") return "bundled";
  return `disk:${source.appRoot}`;
}
