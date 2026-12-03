import { getDevelopmentWorkflowGeneration } from "#runtime/development-generation.js";
import type {
  RuntimeCompiledArtifactsSource,
  RuntimeMemoryCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { eveGlobal } from "#shared/eve-global.js";

interface DevelopmentCompiledArtifactsSelector {
  readonly kind: "development";
}

interface MemoryCompiledArtifactsSelector {
  readonly id: string;
  readonly kind: "memory-ref";
}

export type DurableCompiledArtifactsSource =
  | Exclude<RuntimeCompiledArtifactsSource, RuntimeMemoryCompiledArtifactsSource>
  | DevelopmentCompiledArtifactsSelector
  | MemoryCompiledArtifactsSelector;

const MAX_MEMORY_SOURCES = 1_000;
const memorySources = eveGlobal(
  "eve.runtime.memory-compiled-artifacts",
  () => new Map<string, RuntimeMemoryCompiledArtifactsSource>(),
);

export function serializeDurableCompiledArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): DurableCompiledArtifactsSource {
  if (source.kind === "disk" && source.durableReference === "development-generation") {
    return { kind: "development" };
  }
  if (source.kind === "memory") {
    if (!memorySources.has(source.id) && memorySources.size >= MAX_MEMORY_SOURCES) {
      const oldest = memorySources.keys().next().value;
      if (oldest !== undefined) memorySources.delete(oldest);
    }
    memorySources.set(source.id, source);
    return { id: source.id, kind: "memory-ref" };
  }
  return source;
}

export function resolveDurableCompiledArtifactsSource(
  source: DurableCompiledArtifactsSource,
): RuntimeCompiledArtifactsSource {
  if (source.kind === "memory-ref") {
    const resolved = memorySources.get(source.id);
    if (resolved === undefined) {
      throw new Error(
        `In-memory compiled artifacts source "${source.id}" is no longer registered in this process.`,
      );
    }
    return resolved;
  }
  if (source.kind !== "development") {
    return source;
  }
  const generation = getDevelopmentWorkflowGeneration();
  if (generation === undefined) {
    throw new Error(
      "A development Workflow generation selector was resumed outside a generation-bound delivery.",
    );
  }
  return generation.source;
}
