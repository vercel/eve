import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";

export type DurableCompiledArtifactsSource = RuntimeCompiledArtifactsSource;

export function serializeDurableCompiledArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): DurableCompiledArtifactsSource {
  return source;
}

export function resolveDurableCompiledArtifactsSource(
  source: DurableCompiledArtifactsSource,
): RuntimeCompiledArtifactsSource {
  return source;
}
