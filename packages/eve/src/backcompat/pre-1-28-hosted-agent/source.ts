import type {
  BundledCompiledArtifacts,
  RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-core.js";

export function hydrateLegacyBundledSource(
  source: RuntimeCompiledArtifactsSource,
  bundled: Pick<BundledCompiledArtifacts, "hostedAgentId" | "hostedLegacyAgentNames"> | null,
): RuntimeCompiledArtifactsSource {
  if (
    source.kind !== "bundled" ||
    source.agentId !== undefined ||
    bundled?.hostedAgentId === undefined
  ) {
    return source;
  }
  return {
    ...source,
    agentId: bundled.hostedAgentId,
    ...(bundled.hostedLegacyAgentNames !== undefined &&
      source.legacyAgentNames === undefined && {
        legacyAgentNames: bundled.hostedLegacyAgentNames,
      }),
  };
}
