import { IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { resolveRuntimeCompilerArtifactPaths } from "#runtime/loaders/bundled-artifacts.js";
import {
  type BundledCompiledArtifacts,
  readBundledCompiledArtifacts,
} from "#runtime/loaders/bundled-artifacts.js";
import {
  CompileMetadataVersionMismatchError,
  loadCompileMetadata,
} from "#runtime/loaders/compile-metadata.js";

const bundledKeys = new WeakMap<BundledCompiledArtifacts, string>();
const diskKeys = new Map<string, { readonly key: string; readonly mtimeMs: number }>();

export async function resolveRuntimeCompiledArtifactsVersionedCacheKey(
  source: RuntimeCompiledArtifactsSource,
): Promise<string> {
  const own = await resolveOwnVersionedCacheKey(source);
  if (source.kind !== "disk" || source.scheduleCollectionsSource === undefined) return own;
  const host = await resolveRuntimeCompiledArtifactsVersionedCacheKey(
    source.scheduleCollectionsSource,
  );
  return `${own}:host-version=${host}`;
}

async function resolveOwnVersionedCacheKey(
  source: RuntimeCompiledArtifactsSource,
): Promise<string> {
  const baseKey = getRuntimeCompiledArtifactsCacheKey(source);

  if (source.kind !== "disk") {
    const artifacts = readBundledCompiledArtifacts();
    if (artifacts === null) return baseKey;
    const knownSuffix = bundledKeys.get(artifacts);
    if (knownSuffix !== undefined) return `${baseKey}${knownSuffix}`;
    const { key } = await resolveVersionedKey(source, baseKey, undefined);
    bundledKeys.set(artifacts, key.slice(baseKey.length));
    return key;
  }

  const mtimeMs = await resolveCompileMetadataMtimeMs(source);
  if (mtimeMs === undefined) return (await resolveVersionedKey(source, baseKey, undefined)).key;
  const known = diskKeys.get(baseKey);
  if (known?.mtimeMs === mtimeMs) return known.key;
  const { key, loaded } = await resolveVersionedKey(source, baseKey, mtimeMs);
  if (loaded) diskKeys.set(baseKey, { key, mtimeMs });
  return key;
}

async function resolveVersionedKey(
  source: RuntimeCompiledArtifactsSource,
  baseKey: string,
  compileMetadataMtimeMs: number | undefined,
): Promise<{ readonly key: string; readonly loaded: boolean }> {
  const mtimeSuffix =
    compileMetadataMtimeMs === undefined
      ? ""
      : `:mtime-${formatMtimeMsForCacheKey(compileMetadataMtimeMs)}`;

  try {
    const metadata = await loadCompileMetadata({
      compiledArtifactsSource: source,
    });
    const sourceGraphHash = metadata?.discovery.sourceGraphHash;

    return {
      key:
        sourceGraphHash === undefined || sourceGraphHash.length === 0
          ? `${baseKey}${mtimeSuffix}`
          : `${baseKey}:${sourceGraphHash}${mtimeSuffix}`,
      loaded: true,
    };
  } catch (error) {
    if (
      error instanceof CompileMetadataVersionMismatchError ||
      error instanceof IncompatibleBundleFormatError
    )
      throw error;
    return { key: `${baseKey}${mtimeSuffix}`, loaded: false };
  }
}

async function resolveCompileMetadataMtimeMs(
  source: RuntimeCompiledArtifactsSource,
): Promise<number | undefined> {
  if (source.kind !== "disk") {
    return undefined;
  }

  const { stat } = await import("node:fs/promises");
  const { compileMetadataPath } = resolveRuntimeCompilerArtifactPaths(source.appRoot);

  try {
    return (await stat(compileMetadataPath)).mtimeMs;
  } catch {
    return undefined;
  }
}

function formatMtimeMsForCacheKey(value: number): string {
  return Math.floor(value).toString(36);
}
