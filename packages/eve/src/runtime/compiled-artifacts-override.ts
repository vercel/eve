import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";

export interface CompiledArtifactsOverride {
  readonly resolve: (
    request: Request,
  ) =>
    | Promise<RuntimeCompiledArtifactsSource | undefined>
    | RuntimeCompiledArtifactsSource
    | undefined;
  readonly materialize: (
    source: RuntimeDiskCompiledArtifactsSource & { readonly materializationRef: string },
  ) => Promise<RuntimeDiskCompiledArtifactsSource | void>;
}

const OVERRIDE_KEY = Symbol.for("eve.compiledArtifactsOverride");

type Holder = { [OVERRIDE_KEY]?: CompiledArtifactsOverride };

export function installCompiledArtifactsOverride(override: CompiledArtifactsOverride): void {
  (globalThis as Holder)[OVERRIDE_KEY] = override;
}

export function readCompiledArtifactsOverride(): CompiledArtifactsOverride | undefined {
  return (globalThis as Holder)[OVERRIDE_KEY];
}

export async function materializeCompiledArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): Promise<RuntimeCompiledArtifactsSource> {
  if (source.kind !== "disk" || source.materializationRef === undefined) return source;
  const override = readCompiledArtifactsOverride();
  if (override === undefined) {
    throw new Error(
      `Compiled artifacts "${source.materializationRef}" need a materializer, but none is installed.`,
    );
  }
  const materialized =
    (await override.materialize({ ...source, materializationRef: source.materializationRef })) ??
    source;
  if (materialized.scheduleCollectionsSource !== undefined) return materialized;
  if (readBundledCompiledArtifacts() === null) return materialized;
  return {
    ...materialized,
    scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(
      materialized.sandboxScope,
    ),
  };
}
