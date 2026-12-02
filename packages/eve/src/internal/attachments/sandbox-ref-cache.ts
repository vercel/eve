import type { SandboxRef } from "#internal/attachments/sandbox-refs.js";

const CACHED_REF_BYTES_LIMIT = 64 * 1024 * 1024;

interface CachedRefEntry {
  readonly bytes: Buffer;
  readonly path: string;
  readonly scope: string;
}

const cachedRefBytes = new Map<string, CachedRefEntry>();
let cachedRefBytesTotal = 0;
let cacheMutationVersion = 0;

function cacheKey(scope: string, generation: string | null, ref: SandboxRef): string {
  return JSON.stringify([scope, generation, ref.path, ref.size, ref.mediaType]);
}

function deleteEntry(key: string, entry: CachedRefEntry): void {
  cachedRefBytes.delete(key);
  cachedRefBytesTotal -= entry.bytes.byteLength;
}

function normalizeTargetPath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

export function readRefCacheVersion(): number {
  return cacheMutationVersion;
}

export function readCachedRefBytes(
  scope: string,
  generation: string | null,
  ref: SandboxRef,
): Buffer | undefined {
  const key = cacheKey(scope, generation, ref);
  const entry = cachedRefBytes.get(key);
  if (entry !== undefined) {
    cachedRefBytes.delete(key);
    cachedRefBytes.set(key, entry);
  }
  return entry?.bytes;
}

export function cacheRefBytes(
  scope: string,
  generation: string | null,
  ref: SandboxRef,
  bytes: Uint8Array,
  expectedVersion?: number,
): void {
  if (expectedVersion !== undefined && expectedVersion !== cacheMutationVersion) return;
  if (bytes.byteLength > CACHED_REF_BYTES_LIMIT) return;
  const key = cacheKey(scope, generation, ref);
  if (cachedRefBytes.has(key)) return;
  cachedRefBytes.set(key, {
    bytes: Buffer.from(bytes),
    path: ref.path,
    scope,
  });
  cachedRefBytesTotal += bytes.byteLength;
  for (const [oldestKey, oldest] of cachedRefBytes) {
    if (cachedRefBytesTotal <= CACHED_REF_BYTES_LIMIT) break;
    deleteEntry(oldestKey, oldest);
  }
}

export function evictCachedRefPath(scope: string, resolvedPath: string): void {
  cacheMutationVersion += 1;
  const target = normalizeTargetPath(resolvedPath);
  const prefix = target === "/" ? "/" : `${target}/`;
  for (const [key, entry] of cachedRefBytes) {
    if (entry.scope !== scope) continue;
    if (entry.path === target || entry.path.startsWith(prefix)) {
      deleteEntry(key, entry);
    }
  }
}

export function evictCachedRefPaths(scope: string, resolvedPaths: readonly string[]): void {
  cacheMutationVersion += 1;
  if (resolvedPaths.length === 0 || cachedRefBytes.size === 0) return;
  const targets = new Set(resolvedPaths.map(normalizeTargetPath));
  for (const [key, entry] of cachedRefBytes) {
    if (entry.scope === scope && targets.has(entry.path)) {
      deleteEntry(key, entry);
    }
  }
}

export function evictCachedRefsForScope(scope: string): void {
  cacheMutationVersion += 1;
  for (const [key, entry] of cachedRefBytes) {
    if (entry.scope === scope) {
      deleteEntry(key, entry);
    }
  }
}
