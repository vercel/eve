import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";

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
  const { materializedSources } = getActiveRuntimeSession();
  const key = `${source.materializationRef}|${getRuntimeCompiledArtifactsCacheKey(source)}`;
  const existing = materializedSources.get(key);
  if (existing !== undefined) return existing;
  const pending = runMaterializer({ ...source, materializationRef: source.materializationRef });
  materializedSources.set(key, pending);
  pending.catch(() => {
    if (materializedSources.get(key) === pending) materializedSources.delete(key);
  });
  return pending;
}

async function runMaterializer(
  source: RuntimeDiskCompiledArtifactsSource & { readonly materializationRef: string },
): Promise<RuntimeCompiledArtifactsSource> {
  const override = readCompiledArtifactsOverride();
  if (override === undefined) {
    throw new Error(
      `Compiled artifacts "${source.materializationRef}" need a materializer, but none is installed.`,
    );
  }
  const returned = (await override.materialize(source)) ?? source;
  const sandboxScope = returned.sandboxScope ?? source.sandboxScope;
  const scheduleCollectionsSource =
    returned.scheduleCollectionsSource ?? source.scheduleCollectionsSource;
  const materialized: RuntimeDiskCompiledArtifactsSource = {
    ...returned,
    ...(sandboxScope !== undefined && { sandboxScope }),
    ...(scheduleCollectionsSource !== undefined && { scheduleCollectionsSource }),
    ...(source.agentId !== undefined && { agentId: source.agentId }),
  };
  if (materialized.scheduleCollectionsSource !== undefined) return materialized;
  if (readBundledCompiledArtifacts() === null) return materialized;
  return {
    ...materialized,
    scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(
      materialized.sandboxScope,
    ),
  };
}
