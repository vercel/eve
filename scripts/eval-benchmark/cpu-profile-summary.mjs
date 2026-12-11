// Derives a compact leg-level top-N self-time frames summary (`cpu-top-frames.json`)
// from a leg's V8 CPU profile (`probes/server.cpuprofile`) and wall-clock metadata
// (`probes/cpu-profile-meta.json`).
//
// In V8's `.cpuprofile` format, `timeDeltas[i]` is the elapsed microseconds
// leading up to `samples[i]`. For `i === 0`, `timeDeltas[0]` includes V8's
// one-time `Profiler.start` (`LogCompiledFunctions`) setup delay before the
// first sample fires, so sample 0 is capped at `samplingIntervalUs` when known.
//
// Usage: node scripts/eval-benchmark/cpu-profile-summary.mjs <probes-dir> [top-n]
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
} from "./cpu-profile-preload.mjs";

export const CPU_TOP_FRAMES_FILE = "cpu-top-frames.json";
export const CPU_TOP_FRAMES_SCHEMA_VERSION = 1;
export const DEFAULT_TOP_FRAMES_LIMIT = 25;

/**
 * Strip machine-specific checkout prefixes so frame URLs stay comparable
 * across runners while keeping built chunks, packages, and `node:` intact.
 */
export function normalizeFrameUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return "";
  let url = rawUrl.replaceAll("\\", "/");
  if (url.startsWith("file://")) url = url.slice("file://".length);
  for (const marker of ["/.output/", "/packages/", "/e2e/", "/scripts/", "/node_modules/"]) {
    const idx = url.indexOf(marker);
    if (idx !== -1) return url.slice(idx + 1);
  }
  return url;
}

/**
 * Summarize a V8 CPU profile and its sidecar metadata into a leg-level CPU/idle
 * breakdown and top-N non-idle self-time frames. Returns `undefined` if either
 * input is malformed.
 */
export function summarizeCpuProfile(
  profile,
  meta,
  { leg, sha, topN = DEFAULT_TOP_FRAMES_LIMIT } = {},
) {
  if (
    !profile ||
    !Array.isArray(profile.nodes) ||
    !Array.isArray(profile.samples) ||
    !Array.isArray(profile.timeDeltas) ||
    profile.samples.length !== profile.timeDeltas.length ||
    !Number.isFinite(profile.startTime) ||
    !Number.isFinite(profile.endTime)
  ) {
    return undefined;
  }
  if (
    !meta ||
    meta.schemaVersion !== CPU_PROFILE_META_SCHEMA_VERSION ||
    !Number.isFinite(meta.startWallMs)
  ) {
    return undefined;
  }

  const nodeById = new Map();
  for (const node of profile.nodes) {
    if (!Number.isInteger(node?.id)) continue;
    const cf = node.callFrame ?? {};
    const functionName =
      typeof cf.functionName === "string" && cf.functionName.length > 0
        ? cf.functionName
        : "(anonymous)";
    const url = normalizeFrameUrl(cf.url);
    const lineNumber = Number.isInteger(cf.lineNumber) ? cf.lineNumber : -1;
    const columnNumber = Number.isInteger(cf.columnNumber) ? cf.columnNumber : -1;
    nodeById.set(node.id, {
      key: `${functionName}\0${url}\0${lineNumber}\0${columnNumber}`,
      function_name: functionName,
      url,
      line_number: lineNumber,
      column_number: columnNumber,
    });
  }

  const samplingIntervalUs =
    Number.isFinite(meta.samplingIntervalUs) && meta.samplingIntervalUs > 0
      ? meta.samplingIntervalUs
      : null;

  let totalCpuMs = 0;
  let totalIdleMs = 0;
  let gcMs = 0;
  let programMs = 0;
  const frames = new Map();

  for (let i = 0; i < profile.samples.length; i += 1) {
    const rawDeltaUs = profile.timeDeltas[i];
    if (!Number.isFinite(rawDeltaUs)) return undefined;
    const clampedUs =
      i === 0 && samplingIntervalUs !== null
        ? Math.min(Math.max(0, rawDeltaUs), samplingIntervalUs)
        : Math.max(0, rawDeltaUs);
    const durMs = clampedUs / 1000;
    const node = nodeById.get(profile.samples[i]);
    if (node === undefined) continue;

    if (node.function_name === "(idle)") {
      totalIdleMs += durMs;
      continue;
    }
    totalCpuMs += durMs;
    if (node.function_name === "(garbage collector)") gcMs += durMs;
    else if (node.function_name === "(program)") programMs += durMs;

    let entry = frames.get(node.key);
    if (entry === undefined) {
      entry = {
        function_name: node.function_name,
        url: node.url,
        line_number: node.line_number,
        column_number: node.column_number,
        selfMs: 0,
        hitCount: 0,
      };
      frames.set(node.key, entry);
    }
    entry.selfMs += durMs;
    entry.hitCount += 1;
  }

  const totalSampledMs = totalCpuMs + totalIdleMs;
  const topFrames = [...frames.values()]
    .sort(
      (a, b) =>
        b.selfMs - a.selfMs ||
        a.url.localeCompare(b.url) ||
        a.function_name.localeCompare(b.function_name) ||
        a.line_number - b.line_number ||
        a.column_number - b.column_number,
    )
    .slice(0, topN)
    .map((entry) => ({
      function_name: entry.function_name,
      url: entry.url,
      line_number: entry.line_number,
      column_number: entry.column_number,
      self_ms: roundMs(entry.selfMs),
      self_share_of_cpu: totalCpuMs > 0 ? roundShare(entry.selfMs / totalCpuMs) : 0,
      hit_count: entry.hitCount,
    }));

  return {
    schema_version: CPU_TOP_FRAMES_SCHEMA_VERSION,
    leg_id: leg?.leg_id ?? null,
    fixture: leg?.fixture ?? null,
    world: leg?.world ?? null,
    attempt: leg?.attempt ?? null,
    sha: sha ?? null,
    profile_file: `probes/${CPU_PROFILE_FILE}`,
    sampling_interval_us: samplingIntervalUs,
    sample_count: profile.samples.length,
    start_wall_ms: meta.startWallMs,
    end_wall_ms: Number.isFinite(meta.endWallMs) ? meta.endWallMs : null,
    profile_duration_ms: roundMs(Math.max(0, (profile.endTime - profile.startTime) / 1000)),
    total_cpu_ms: roundMs(totalCpuMs),
    total_idle_ms: roundMs(totalIdleMs),
    idle_share: totalSampledMs > 0 ? roundShare(totalIdleMs / totalSampledMs) : null,
    gc_ms: roundMs(gcMs),
    program_ms: roundMs(programMs),
    top_n: topN,
    top_frames: topFrames,
  };
}

/**
 * Read `server.cpuprofile` and `cpu-profile-meta.json` from `probesDir` and
 * return the derived summary, or `undefined` when absent or malformed.
 */
export function readCpuProfileSummary(probesDir, options = {}) {
  if (probesDir === undefined || !existsSync(probesDir)) return undefined;
  const profilePath = join(probesDir, CPU_PROFILE_FILE);
  const metaPath = join(probesDir, CPU_PROFILE_META_FILE);
  if (!existsSync(profilePath) || !existsSync(metaPath)) return undefined;
  try {
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    return summarizeCpuProfile(profile, meta, options);
  } catch {
    return undefined;
  }
}

/**
 * Derive and atomically write `cpu-top-frames.json` inside `probesDir` when a
 * valid CPU profile probe is present. Returns the summary or `undefined`.
 */
export function writeCpuProfileSummary(probesDir, options = {}) {
  const summary = readCpuProfileSummary(probesDir, options);
  if (summary === undefined) return undefined;
  const target = join(probesDir, CPU_TOP_FRAMES_FILE);
  const tmp = join(probesDir, `${CPU_TOP_FRAMES_FILE}.tmp.${process.pid}`);
  try {
    mkdirSync(probesDir, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`);
    renameSync(tmp, target);
    return summary;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors on failed temp writes.
    }
    return undefined;
  }
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function roundShare(value) {
  return Math.round(value * 1e6) / 1e6;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [probesDir, rawTopN] = process.argv.slice(2);
  if (probesDir === undefined) {
    console.error(
      "Usage: node scripts/eval-benchmark/cpu-profile-summary.mjs <probes-dir> [top-n]",
    );
    process.exit(1);
  }
  const parsedTopN = rawTopN === undefined ? DEFAULT_TOP_FRAMES_LIMIT : Number(rawTopN);
  const topN =
    Number.isInteger(parsedTopN) && parsedTopN > 0 ? parsedTopN : DEFAULT_TOP_FRAMES_LIMIT;
  const summary = writeCpuProfileSummary(probesDir, { topN });
  if (summary === undefined) {
    console.error(`No valid CPU profile found in ${probesDir}.`);
    process.exit(1);
  }
  console.log(JSON.stringify(summary, null, 2));
}
