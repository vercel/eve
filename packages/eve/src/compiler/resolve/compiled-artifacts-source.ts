import type { CompileMetadata } from "#shared/compile-artifact.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource
  | RuntimeMemoryCompiledArtifactsSource;

interface RuntimeCompiledArtifactsSourceIdentity {
  /**
   * Names the agent this source runs when the deployment serves it for another agent. Sessions and
   * channel threads started under it belong to this name, so it must stay the same when the agent's
   * files are republished under a new `materializationRef`. Defaults to a name derived from the
   * source's location.
   */
  readonly agentId?: string;
}

export interface RuntimeMemoryCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly appRoot: string;
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly id: string;
  readonly kind: "memory";
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: ModelMetadata;
  readonly sandboxAppRoot?: string;
  sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
  readonly sandboxScope?: string;
}

export interface RuntimeBundledCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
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
  readonly modelMetadata: ModelMetadata;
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
  const agent = source.agentId === undefined ? "" : `:agent=${encodeURIComponent(source.agentId)}`;
  if (source.kind === "memory") return `memory:${source.id}${agent}`;
  if (source.kind !== "disk") return `bundled${agent}`;

  const base = `disk:${source.appRoot}${agent}`;
  return source.scheduleCollectionsSource === undefined
    ? base
    : `${base}:schedules=${getRuntimeCompiledArtifactsCacheKey(source.scheduleCollectionsSource)}`;
}
