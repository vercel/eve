// Preload module (`NODE_OPTIONS="--import .../cpu-profile-preload.mjs"`) that
// records a V8 CPU profile of a mock-model production server (`eve start`) into
// `EVE_CPU_PROFILE_DIR` with wall-clock alignment metadata.
//
// `eve start` spawns `.output/server/index.mjs` as a child Node process, so
// both processes inherit `NODE_OPTIONS`. This module stays dormant everywhere
// except the matching server entry (and strips `EVE_CPU_PROFILE_DIR` once
// armed, so grandchild processes never overwrite the profile).
//
// By default (`EVE_CPU_PROFILE_START=after-health`), profiling activates after
// the first `/eve/v1/health` response finishes (or immediately on any non-health
// HTTP request), keeping `node:inspector` and sampling off the server cold-boot
// path measured by `start.ready_ms`. `EVE_CPU_PROFILE_START=immediate` starts
// sampling on module load instead.
//
// Writes two files atomically on shutdown (`SIGTERM`, `SIGINT`, `beforeExit`,
// `exit`):
//   server.cpuprofile      standard V8 CPU profile JSON
//   cpu-profile-meta.json  wall-clock / CLOCK_MONOTONIC anchors for aligning
//                          V8 sample timestamps with session event timestamps
import { createRequire } from "node:module";

export const CPU_PROFILE_FILE = "server.cpuprofile";
export const CPU_PROFILE_META_FILE = "cpu-profile-meta.json";
export const CPU_PROFILE_META_SCHEMA_VERSION = 1;
export const DEFAULT_SAMPLING_INTERVAL_US = 10_000;
export const DEFAULT_ENTRY_SUFFIX = "/.output/server/index.mjs";

const HEALTH_PATH_PREFIX = "/eve/v1/health";

/** True when `argv1` matches the target server entrypoint (`*` matches any). */
export function shouldProfileEntry(argv1, matchSuffix = DEFAULT_ENTRY_SUFFIX) {
  if (matchSuffix === "*") return true;
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  return argv1.replaceAll("\\", "/").endsWith(matchSuffix);
}

/** Parse a positive integer sampling interval in microseconds, falling back to default. */
export function parseSamplingInterval(raw) {
  if (raw === undefined || raw === "") return DEFAULT_SAMPLING_INTERVAL_US;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SAMPLING_INTERVAL_US;
}

/**
 * Pair `Date.now()` with `CLOCK_MONOTONIC` microseconds (`process.hrtime.bigint()`)
 * right on a millisecond tick edge so V8 profile timestamps map to epoch ms
 * within sub-millisecond accuracy.
 */
export function anchorClock() {
  const first = Date.now();
  let wallMs = first;
  const deadline = first + 5;
  while (wallMs === first && wallMs < deadline) wallMs = Date.now();
  const monoUs = Number(process.hrtime.bigint() / 1000n);
  return { wallMs, monoUs };
}

/** Build the sidecar metadata mapping V8 monotonic profile timestamps to epoch ms. */
export function buildProfileMeta({
  profile,
  samplingIntervalUs,
  pid,
  startAnchor,
  endAnchor,
  profileFile = CPU_PROFILE_FILE,
}) {
  return {
    schemaVersion: CPU_PROFILE_META_SCHEMA_VERSION,
    profileFile,
    samplingIntervalUs,
    pid,
    startAnchor,
    endAnchor,
    startTimeUs: profile.startTime,
    endTimeUs: profile.endTime,
    startWallMs: startAnchor.wallMs + (profile.startTime - startAnchor.monoUs) / 1000,
    endWallMs: endAnchor.wallMs + (profile.endTime - endAnchor.monoUs) / 1000,
    sampleCount: Array.isArray(profile.samples) ? profile.samples.length : 0,
  };
}

function armProfiler(outDir) {
  delete process.env.EVE_CPU_PROFILE_DIR;
  const samplingIntervalUs = parseSamplingInterval(process.env.EVE_CPU_PROFILE_INTERVAL_US);
  const startMode = process.env.EVE_CPU_PROFILE_START ?? "after-health";
  const require = createRequire(import.meta.url);

  let started = false;
  let flushed = false;
  let session;
  let startAnchor;
  let dc;

  const startProfiler = () => {
    if (started) return;
    started = true;
    if (dc !== undefined) {
      dc.unsubscribe("http.server.response.finish", onResponseFinish);
      dc.unsubscribe("http.server.request.start", onRequestStart);
    }
    const { Session } = require("node:inspector");
    session = new Session();
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.setSamplingInterval", { interval: samplingIntervalUs });
    startAnchor = anchorClock();
    session.post("Profiler.start");
  };

  const onResponseFinish = (message) => {
    const url = message?.request?.url ?? "";
    if (url.startsWith(HEALTH_PATH_PREFIX)) {
      setImmediate(startProfiler);
    }
  };

  const onRequestStart = (message) => {
    const url = message?.request?.url ?? "";
    if (!url.startsWith(HEALTH_PATH_PREFIX)) {
      startProfiler();
    }
  };

  const flush = () => {
    if (flushed || session === undefined || startAnchor === undefined) return;
    flushed = true;
    const endAnchor = anchorClock();
    let profile;
    try {
      session.post("Profiler.stop", (err, result) => {
        if (!err) profile = result?.profile;
      });
      session.disconnect();
    } catch {
      return;
    }
    if (!profile) return;

    const { mkdirSync, renameSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    mkdirSync(outDir, { recursive: true });

    const profilePath = join(outDir, CPU_PROFILE_FILE);
    const profileTmp = join(outDir, `${CPU_PROFILE_FILE}.tmp.${process.pid}`);
    writeFileSync(profileTmp, JSON.stringify(profile));
    renameSync(profileTmp, profilePath);

    const meta = buildProfileMeta({
      profile,
      samplingIntervalUs,
      pid: process.pid,
      startAnchor,
      endAnchor,
    });
    const metaPath = join(outDir, CPU_PROFILE_META_FILE);
    const metaTmp = join(outDir, `${CPU_PROFILE_META_FILE}.tmp.${process.pid}`);
    writeFileSync(metaTmp, `${JSON.stringify(meta, null, 2)}\n`);
    renameSync(metaTmp, metaPath);
  };

  if (startMode === "immediate") {
    startProfiler();
  } else {
    dc = require("node:diagnostics_channel");
    dc.subscribe("http.server.response.finish", onResponseFinish);
    dc.subscribe("http.server.request.start", onRequestStart);
  }

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      flush();
      if (process.listenerCount(signal) === 1) process.exit(0);
    });
  }
  process.on("beforeExit", flush);
  process.on("exit", flush);
}

const outDir = process.env.EVE_CPU_PROFILE_DIR;
const matchSuffix = process.env.EVE_CPU_PROFILE_MATCH || DEFAULT_ENTRY_SUFFIX;
if (outDir && shouldProfileEntry(process.argv[1], matchSuffix)) {
  armProfiler(outDir);
}
