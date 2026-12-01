import type { Dirent } from "node:fs";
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

const isDisabled = (v: string | undefined): boolean => {
  const n = v?.trim().toLowerCase();
  return n === "off" || n === "false" || n === "0";
};

function readBound(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): RetentionBound {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = raw.trim().toLowerCase();
  if (n === "off" || n === "false") return false;
  const parsed = Number(n);
  if (!Number.isFinite(parsed) || parsed < 0) {
    log.warn("ignoring invalid local trace retention value", { fallback, name, value: raw });
    return fallback;
  }
  return parsed;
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
  } catch (e) {
    if (e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR"))
      return undefined;
    throw e;
  }
}

async function dirSize(path: string): Promise<number> {
  const entries = await readDir(path);
  if (entries === undefined) return 0;
  let total = 0;
  for (const e of entries) {
    const child = join(path, e.name);
    if (e.isDirectory()) total += await dirSize(child);
    else
      total += await stat(child).then(
        (s) => s.size,
        () => 0,
      );
  }
  return total;
}

export async function pruneLocalTraceStore(input: PruneLocalTraceStoreInput) {
  const now = input.now ?? Date.now();
  const maxAgeMs: RetentionBound =
    input.maxAgeMs === false ? false : Math.max(0, input.maxAgeMs ?? MAX_AGE_MS);
  const maxTotalBytes: RetentionBound =
    input.maxTotalBytes === false ? false : Math.max(0, input.maxTotalBytes ?? MAX_TOTAL_BYTES);
  const retainCount =
    input.retainCount === false ? 0 : Math.max(0, Math.trunc(input.retainCount ?? RETAIN_COUNT));

  const schemaDir = resolveLocalTraceSchemaDirectory(input.appRoot);
  const entries = (await readDir(schemaDir)) ?? [];
  const stored = (
    await Promise.all(
      entries
        .filter((e) => e.isDirectory())
        .map(async (e) => {
          const path = join(schemaDir, e.name);
          const segments = resolveLocalTraceSegmentsDirectory(input.appRoot, e.name);
          for (const f of (await readDir(segments)) ?? []) {
            if (!f.isFile() || !f.name.includes(".tmp-")) continue;
            const fp = join(segments, f.name);
            const mtime = await stat(fp).then(
              (s) => s.mtimeMs,
              () => undefined,
            );
            if (mtime !== undefined && now - mtime > QUIESCENCE_MS)
              await rm(fp, { force: true }).catch(() => {});
          }
          const modifiedAtMs =
            (await stat(segments).then(
              (s) => s.mtimeMs,
              () => undefined,
            )) ??
            (await stat(path).then(
              (s) => s.mtimeMs,
              () => undefined,
            ));
          return modifiedAtMs === undefined
            ? undefined
            : { byteSize: await dirSize(path), modifiedAtMs, path, traceId: e.name };
        }),
    )
  ).filter((t) => t !== undefined);

  const newestFirst = [...stored].sort((a, b) => b.modifiedAtMs - a.modifiedAtMs);
  const floor = new Set(newestFirst.slice(0, retainCount));
  const reasons = new Set<LocalTracePruneReason>();
  let totalBytes = stored.reduce((s, t) => s + t.byteSize, 0);
  let reclaimedBytes = 0;
  let removedTraces = 0;
  let retainedTraces = 0;

  for (const trace of newestFirst.toReversed()) {
    const idle = now - trace.modifiedAtMs;
    const reason: LocalTracePruneReason | undefined =
      input.activeTraceIds.has(trace.traceId) || floor.has(trace) || idle <= QUIESCENCE_MS
        ? undefined
        : maxAgeMs !== false && idle > maxAgeMs
          ? "maxAgeMs"
          : maxTotalBytes !== false && totalBytes > maxTotalBytes
            ? "maxTotalBytes"
            : undefined;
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
      const r = await pruneLocalTraceStore(pruneRequest.input);
      if (r.removedTraces > 0)
        log.info("pruned local traces", {
          reasons: r.reasons.join(","),
          reclaimedBytes: r.reclaimedBytes,
          removedTraces: r.removedTraces,
          retainedTraces: r.retainedTraces,
        });
    }
  })()
    .catch((e: unknown) => log.warn("local trace retention failed", { error: formatError(e) }))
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
