import { posix } from "node:path";

import { onSandboxLifecycle } from "#execution/sandbox/lifecycle.js";
import type { SandboxRef } from "#internal/attachments/sandbox-refs.js";

const CACHED_REF_BYTES_LIMIT = 64 * 1024 * 1024;

interface CachedRefEntry {
  readonly bytes: Buffer;
  readonly path: string;
  readonly scope: string;
}

interface ActiveRefRead {
  readonly path: string;
  stale: boolean;
}

const cachedRefBytes = new Map<string, CachedRefEntry>();
const activeRefReads = new Map<string, Set<ActiveRefRead>>();
let cachedRefBytesTotal = 0;

function cacheKey(scope: string, generation: string | undefined, ref: SandboxRef): string {
  return JSON.stringify([scope, generation ?? null, ref.path, ref.size, ref.mediaType]);
}

function deleteEntry(key: string, entry: CachedRefEntry): void {
  cachedRefBytes.delete(key);
  cachedRefBytesTotal -= entry.bytes.byteLength;
}

function normalizePath(path: string): string {
  const normalized = posix.normalize(path);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function matchesPaths(path: string, targets: readonly string[]): boolean {
  return targets.some(
    (target) => path === target || path.startsWith(target === "/" ? "/" : `${target}/`),
  );
}

export function readCachedRefBytes(
  scope: string,
  generation: string | null | undefined,
  ref: SandboxRef,
): Buffer | undefined {
  if (generation === null) return undefined;
  const key = cacheKey(scope, generation, ref);
  const entry = cachedRefBytes.get(key);
  if (entry !== undefined) {
    cachedRefBytes.delete(key);
    cachedRefBytes.set(key, entry);
  }
  return entry?.bytes;
}

export async function readThroughRefCache(
  scope: string,
  ref: SandboxRef,
  read: () => Promise<Uint8Array | null>,
  resolveGeneration: () => string | null | undefined,
): Promise<Uint8Array | null> {
  const active: ActiveRefRead = { path: normalizePath(ref.path), stale: false };
  let reads = activeRefReads.get(scope);
  if (reads === undefined) {
    reads = new Set();
    activeRefReads.set(scope, reads);
  }
  reads.add(active);
  try {
    const bytes = await read();
    if (bytes !== null && !active.stale) {
      cacheRefBytes(scope, resolveGeneration(), ref, bytes);
    }
    return bytes;
  } finally {
    reads.delete(active);
    if (reads.size === 0) activeRefReads.delete(scope);
  }
}

export function cacheRefBytes(
  scope: string,
  generation: string | null | undefined,
  ref: SandboxRef,
  bytes: Uint8Array,
): void {
  if (generation === null || bytes.byteLength > CACHED_REF_BYTES_LIMIT) return;
  const key = cacheKey(scope, generation, ref);
  if (cachedRefBytes.has(key)) return;
  cachedRefBytes.set(key, {
    bytes: Buffer.from(bytes),
    path: normalizePath(ref.path),
    scope,
  });
  cachedRefBytesTotal += bytes.byteLength;
  for (const [oldestKey, oldest] of cachedRefBytes) {
    if (cachedRefBytesTotal <= CACHED_REF_BYTES_LIMIT) break;
    deleteEntry(oldestKey, oldest);
  }
}

export function evictCachedRefs(scope: string, paths?: readonly string[]): void {
  if (paths !== undefined && paths.length === 0) return;
  const targets = paths?.map(normalizePath);
  const reads = activeRefReads.get(scope);
  if (reads !== undefined) {
    for (const read of reads) {
      if (targets === undefined || matchesPaths(read.path, targets)) {
        read.stale = true;
      }
    }
  }
  if (cachedRefBytes.size === 0) return;
  for (const [key, entry] of cachedRefBytes) {
    if (entry.scope !== scope) continue;
    if (targets === undefined || matchesPaths(entry.path, targets)) {
      deleteEntry(key, entry);
    }
  }
}

onSandboxLifecycle((event) => {
  if (event.kind === "mutated") {
    evictCachedRefs(event.sessionId, event.paths);
  } else {
    evictCachedRefs(event.sessionId);
  }
});
