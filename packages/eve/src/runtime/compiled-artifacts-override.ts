import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";

/**
 * Lets one deployment serve several compiled agents. `resolve` picks the artifacts a request runs;
 * `materialize` writes the files behind a disk source on this instance, because a Workflow step that
 * resumes on a fresh instance finds the path it recorded empty.
 */
export interface CompiledArtifactsOverride {
  /** Returns the source for this request, or `undefined` to run the deployment's own build. */
  readonly resolve: (
    request: Request,
  ) =>
    | Promise<RuntimeCompiledArtifactsSource | undefined>
    | RuntimeCompiledArtifactsSource
    | undefined;
  /**
   * Makes `source.appRoot` readable on this instance. Called before every load of a source that has a `materializationRef`, so it must be idempotent and cheap when the files are present.
   * A session's recorded source can outlive the deployment that wrote it: return the source to load instead when this deployment serves that session's files from another path.
   */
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

/**
 * The source to load for `source`, with its files readable on this instance. A disk source that names a
 * materializer is loaded from the path the materializer returns, if it returns one. It always arms its
 * schedules under the deployment's own collections when the deployment has a build of its own, as
 * `resolveNitroChannelRuntimeBundle` does for a request: a source a session recorded before the
 * deployment did so would otherwise keep arming them under a queue nothing reads.
 */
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
