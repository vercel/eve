import type { Dirent, Stats } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { createLogger, formatError } from "#internal/logging.js";
import {
  resolveLocalTraceSchemaDirectory,
  resolveLocalTraceSegmentsDirectory,
} from "#tracing/local/trace-span-processor.js";

const log = createLogger("harness.local-trace-retention");
const QUIESCENCE_MS = 5 * 60 * 1_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const RETAIN_COUNT = 20;

type RetentionBound = number | false;
type LocalTracePruneReason = "maxAgeMs" | "maxTotalBytes";

interface PruneLocalTraceStoreInput {
  readonly appRoot: string;
  readonly activeTraceIds: ReadonlySet<string>;
  readonly maxAgeMs?: RetentionBound;
  readonly maxTotalBytes?: RetentionBound;
  readonly now?: number;
  readonly retainCount?: RetentionBound;
}

interface StoredTrace {
  readonly byteSize: number;
  readonly modifiedAtMs: number;
  readonly path: string;
  readonly traceId: string;
}

const isDisabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "off" || normalized === "false" || normalized === "0";
};

function readBound(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): RetentionBound {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "false") return false;
  const parsed = Number(normalized);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  log.warn("ignoring invalid local trace retention value", { fallback, name, value: raw });
  return fallback;
}

export function resolveLocalTraceRetentionSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return {
    enabled: !isDisabled(env.EVE_TRACES),
    maxAgeMs: readBound(env, "EVE_TRACES_MAX_AGE_MS", MAX_AGE_MS),
    maxTotalBytes: readBound(env, "EVE_TRACES_MAX_TOTAL_BYTES", MAX_TOTAL_BYTES),
    retainCount: readBound(env, "EVE_TRACES_RETAIN_COUNT", RETAIN_COUNT),
  };
}

async function readDir(path: string): Promise<Dirent<string>[] | undefined> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return undefined;
    throw error;
  }
}

const pathStats = (path: string): Promise<Stats | undefined> =>
  stat(path).then(
    (stats) => stats,
    () => undefined,
  );

async function dirSize(path: string): Promise<number> {
  let total = 0;
  for (const entry of (await readDir(path)) ?? []) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? await dirSize(child) : ((await pathStats(child))?.size ?? 0);
  }
  return total;
}

async function reapAbandonedWrites(segments: string, now: number): Promise<void> {
  for (const entry of (await readDir(segments)) ?? []) {
    if (!entry.isFile() || !entry.name.includes(".tmp-")) continue;
    const path = join(segments, entry.name);
    const lastWrite = (await pathStats(path))?.mtimeMs;
    if (lastWrite !== undefined && now - lastWrite > QUIESCENCE_MS)
      await rm(path, { force: true }).catch(() => undefined);
  }
}

async function readStoredTrace(
  appRoot: string,
  schemaDirectory: string,
  traceId: string,
  now: number,
): Promise<StoredTrace | undefined> {
  const path = join(schemaDirectory, traceId);
  const segments = resolveLocalTraceSegmentsDirectory(appRoot, traceId);
  await reapAbandonedWrites(segments, now);
  const modifiedAtMs = (await pathStats(segments))?.mtimeMs ?? (await pathStats(path))?.mtimeMs;
  if (modifiedAtMs === undefined) return undefined;
  return { byteSize: await dirSize(path), modifiedAtMs, path, traceId };
}

export async function pruneLocalTraceStore(input: PruneLocalTraceStoreInput) {
  const now = input.now ?? Date.now();
  const maxAgeMs: RetentionBound =
    input.maxAgeMs === false ? false : Math.max(0, input.maxAgeMs ?? MAX_AGE_MS);
  const maxTotalBytes: RetentionBound =
    input.maxTotalBytes === false ? false : Math.max(0, input.maxTotalBytes ?? MAX_TOTAL_BYTES);
  const retainCount =
    input.retainCount === false ? 0 : Math.max(0, Math.trunc(input.retainCount ?? RETAIN_COUNT));

  const schemaDirectory = resolveLocalTraceSchemaDirectory(input.appRoot);
  const stored = (
    await Promise.all(
      ((await readDir(schemaDirectory)) ?? [])
        .filter((entry) => entry.isDirectory())
        .map((entry) => readStoredTrace(input.appRoot, schemaDirectory, entry.name, now)),
    )
  ).filter((trace): trace is StoredTrace => trace !== undefined);

  const newestFirst = [...stored].sort((left, right) => right.modifiedAtMs - left.modifiedAtMs);
  const retained = new Set(newestFirst.slice(0, retainCount));
  const overAge = (idleMs: number): boolean => maxAgeMs !== false && idleMs > maxAgeMs;
  const overBytes = (totalBytes: number): boolean =>
    maxTotalBytes !== false && totalBytes > maxTotalBytes;
  const reasons = new Set<LocalTracePruneReason>();
  let totalBytes = stored.reduce((sum, trace) => sum + trace.byteSize, 0);
  let reclaimedBytes = 0;
  let removedTraces = 0;
  let retainedTraces = 0;

  for (const trace of newestFirst.toReversed()) {
    const idleMs = now - trace.modifiedAtMs;
    const protectedTrace =
      input.activeTraceIds.has(trace.traceId) || retained.has(trace) || idleMs <= QUIESCENCE_MS;
    const bounds = [
      ["maxAgeMs", overAge(idleMs)],
      ["maxTotalBytes", overBytes(totalBytes)],
    ] as const;
    const reason = protectedTrace ? undefined : bounds.find(([, exceeded]) => exceeded)?.[0];
    if (reason === undefined) {
      retainedTraces += 1;
      continue;
    }
    await rm(trace.path, { force: true, recursive: true });
    totalBytes -= trace.byteSize;
    reclaimedBytes += trace.byteSize;
    removedTraces += 1;
    reasons.add(reason);
  }

  return { reasons: [...reasons], reclaimedBytes, removedTraces, retainedTraces };
}

const pruneRequest: {
  input: PruneLocalTraceStoreInput;
  requested: boolean;
  running?: Promise<void>;
} = { input: { activeTraceIds: new Set(), appRoot: "" }, requested: false };

function startPruning(): void {
  pruneRequest.running = (async () => {
    while (pruneRequest.requested) {
      pruneRequest.requested = false;
      const result = await pruneLocalTraceStore(pruneRequest.input);
      if (result.removedTraces > 0)
        log.info("pruned local traces", {
          reasons: result.reasons.join(","),
          reclaimedBytes: result.reclaimedBytes,
          removedTraces: result.removedTraces,
          retainedTraces: result.retainedTraces,
        });
    }
  })()
    .catch((error: unknown) =>
      log.warn("local trace retention failed", { error: formatError(error) }),
    )
    .finally(() => {
      pruneRequest.running = undefined;
      if (pruneRequest.requested) startPruning();
    });
}

export function requestLocalTraceStorePrune(input: PruneLocalTraceStoreInput): void {
  pruneRequest.input = input;
  pruneRequest.requested = true;
  if (pruneRequest.running === undefined) startPruning();
}
