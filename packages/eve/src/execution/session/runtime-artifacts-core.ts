import {
  EMPTY_MODEL_METADATA,
  resolveRuntimeCompilerArtifactPaths,
  type RuntimeCompilerArtifactPaths,
} from "#agent-config/artifact-paths.js";
import type {
  ResolvedChannelDefinition,
  RuntimeAgentDefinition,
  StaticAgentEntry,
} from "#agent-config/types.js";
import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";
import type { ModelMetadata } from "#models/catalog.js";
import type { CompileMetadata } from "#shared/compile-artifact.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export {
  EMPTY_MODEL_METADATA,
  resolveRuntimeCompilerArtifactPaths,
  type RuntimeCompilerArtifactPaths,
  type StaticAgentEntry,
};

export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource
  | RuntimeMemoryCompiledArtifactsSource;

interface SourceIdentity {
  readonly agentId?: string;
}

export interface RuntimeMemoryCompiledArtifactsSource extends SourceIdentity {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly appRoot: string;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id: string;
  readonly kind: "memory";
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: ModelMetadata;
  readonly sandboxAppRoot?: string;
  sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
  readonly sandboxScope?: string;
}

export interface RuntimeBundledCompiledArtifactsSource extends SourceIdentity {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource extends SourceIdentity {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly materializationRef?: string;
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
  readonly scheduleCollectionsSource?: RuntimeCompiledArtifactsSource;
}

export interface BundledCompiledArtifacts {
  readonly agentConfig?: RuntimeAgentDefinition;
  readonly agentEntry?: StaticAgentEntry;
  readonly hostMetadata?: HostBuildMetadata;
  readonly loadAgentEntry?: () => Promise<StaticAgentEntry>;
  readonly loadRootChannels?: () => Promise<readonly ResolvedChannelDefinition[]>;
  readonly metadata?: CompileMetadata;
  readonly modelMetadata?: ModelMetadata;
  readonly sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
}

export interface WithBundledCompiledArtifactsInput extends BundledCompiledArtifacts {
  readonly sessionId?: string;
}

export const createBundledRuntimeCompiledArtifactsSource = (
  sandboxScope?: string,
  options: { readonly agentId?: string } = {},
): RuntimeBundledCompiledArtifactsSource => ({
  kind: "bundled",
  ...(options.agentId !== undefined && { agentId: options.agentId }),
  ...(sandboxScope !== undefined && { sandboxScope }),
});

export const createDiskRuntimeCompiledArtifactsSource = (
  appRoot: string,
  options: {
    readonly agentId?: string;
    readonly sandboxAppRoot?: string;
    readonly sandboxScope?: string;
  } = {},
): RuntimeDiskCompiledArtifactsSource => ({
  appRoot,
  kind: "disk",
  ...(options.agentId !== undefined && { agentId: options.agentId }),
  ...(options.sandboxAppRoot !== undefined && { sandboxAppRoot: options.sandboxAppRoot }),
  ...(options.sandboxScope !== undefined && { sandboxScope: options.sandboxScope }),
});

export const createMemoryRuntimeCompiledArtifactsSource = (
  input: Omit<RuntimeMemoryCompiledArtifactsSource, "kind">,
): RuntimeMemoryCompiledArtifactsSource => ({ ...input, kind: "memory" });

export const getRuntimeCompiledArtifactsSandboxAppRoot = (
  source: RuntimeCompiledArtifactsSource,
): string | undefined =>
  source.kind === "disk" || source.kind === "memory"
    ? (source.sandboxAppRoot ?? source.appRoot)
    : undefined;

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

export const readBundledCompiledArtifacts = (): BundledCompiledArtifacts | null =>
  getActiveRuntimeSession().compiledArtifacts;
