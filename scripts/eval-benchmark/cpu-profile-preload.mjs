// Preload module (`NODE_OPTIONS="--import file:///.../cpu-profile-preload.mjs"`)
// that records a V8 CPU profile of a mock-model production server (`eve start`)
// into `EVE_CPU_PROFILE_DIR` with cross-platform wall-clock alignment metadata.
//
// `eve start` spawns `.output/server/index.mjs` as a child Node process, so
// both processes inherit `NODE_OPTIONS`. This module stays dormant everywhere
// except the matching server entry (and strips `EVE_CPU_PROFILE_DIR` once
// armed, so grandchild processes never overwrite the profile).
//
// By default (`EVE_CPU_PROFILE_START=after-health`), profiling activates after
// the first 2xx `/eve/v1/health` response finishes (or immediately on any
// non-health HTTP request), keeping `node:inspector` and sampling off cold
// boot. `EVE_CPU_PROFILE_START=immediate` starts sampling on module load.
//
// Intended to run in a dedicated profiling pass decoupled from timed benchmark
// attempts, so timed regression metrics have zero observer overhead while CPU
// profiling runs at full 1,000 us (1,000 Hz) resolution.
//
// Writes two files atomically on shutdown (`SIGTERM`, `SIGINT`, `beforeExit`,
// `exit`), swallowing probe errors so profiling never crashes the server:
//   server.cpuprofile      standard V8 CPU profile JSON
//   cpu-profile-meta.json  wall-clock timestamps bracketing Profiler.start/stop
//                          so readers map V8 sample deltas via relative offsets
//                          `(sampleUs - profile.startTime) / 1000` on any OS
import { createRequire } from "node:module";

export const CPU_PROFILE_FILE = "server.cpuprofile";
export const CPU_PROFILE_META_FILE = "cpu-profile-meta.json";
export const CPU_PROFILE_META_SCHEMA_VERSION = 1;
export const DEFAULT_SAMPLING_INTERVAL_US = 1000;
export const DEFAULT_ENTRY_SUFFIX = "/.output/server/index.mjs";

const HEALTH_PATH = "/eve/v1/health";

/** True when `argv1` matches the target server entrypoint (`*` matches any). */
export function shouldProfileEntry(argv1, matchSuffix = DEFAULT_ENTRY_SUFFIX) {
  if (matchSuffix === "*") return true;
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  return argv1.replaceAll("\\", "/").endsWith(matchSuffix);
}

/** True when `url` is exact `/eve/v1/health` (with optional query string). */
export function isHealthPath(url) {
  if (typeof url !== "string") return false;
  const queryIndex = url.indexOf("?");
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
  return pathname === HEALTH_PATH;
}

/** Parse a positive integer sampling interval in microseconds, falling back to default. */
export function parseSamplingInterval(raw) {
  if (raw === undefined || raw === "") return DEFAULT_SAMPLING_INTERVAL_US;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SAMPLING_INTERVAL_US;
}

/**
 * Build sidecar metadata anchoring `profile.startTime` directly to wall-clock
 * epoch ms captured around `Profiler.start`, with `endWallMs` taken after
 * `Profiler.stop`. Downstream readers convert sample timestamps strictly via
 * relative deltas `startWallMs + (sampleUs - profile.startTime) / 1000`, avoiding
 * OS-specific monotonic clock epoch differences (such as macOS mach clocks).
 */
export function buildProfileMeta({
  profile,
  samplingIntervalUs,
  pid,
  startWallBeforeMs,
  startWallAfterMs,
  endWallMs,
  profileFile = CPU_PROFILE_FILE,
}) {
  return {
    schemaVersion: CPU_PROFILE_META_SCHEMA_VERSION,
    profileFile,
    samplingIntervalUs,
    pid,
    startTimeUs: profile.startTime,
    endTimeUs: profile.endTime,
    // V8 records profile.startTime at Profiler.start entry before LogCompiledFunctions().
    startWallMs: startWallBeforeMs,
    startWallBeforeMs,
    startWallAfterMs,
    endWallMs,
    sampleCount: Array.isArray(profile.samples) ? profile.samples.length : 0,
  };
}

function writeAtomic(dir, filename, content, fsMods) {
  const { join, mkdirSync, renameSync, unlinkSync, writeFileSync } = fsMods;
  const target = join(dir, filename);
  const tmp = join(dir, `${filename}.tmp.${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, content);
    renameSync(tmp, target);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors on failed temp writes.
    }
    return false;
  }
}

function armProfiler(outDir) {
  try {
    delete process.env.EVE_CPU_PROFILE_DIR;
    const samplingIntervalUs = parseSamplingInterval(process.env.EVE_CPU_PROFILE_INTERVAL_US);
    const startMode = process.env.EVE_CPU_PROFILE_START ?? "after-health";
    const require = createRequire(import.meta.url);

    let started = false;
    let flushed = false;
    let session;
    let startWallBeforeMs;
    let startWallAfterMs;
    let dc;

    const startProfiler = () => {
      if (started) return;
      started = true;
      if (dc !== undefined) {
        dc.unsubscribe("http.server.response.finish", onResponseFinish);
        dc.unsubscribe("http.server.request.start", onRequestStart);
      }
      try {
        const { Session } = require("node:inspector");
        const nextSession = new Session();
        nextSession.connect();
        nextSession.post("Profiler.enable");
        nextSession.post("Profiler.setSamplingInterval", { interval: samplingIntervalUs });
        const beforeMs = Date.now();
        nextSession.post("Profiler.start");
        const afterMs = Date.now();
        session = nextSession;
        startWallBeforeMs = beforeMs;
        startWallAfterMs = afterMs;
      } catch {
        session = undefined;
        startWallBeforeMs = undefined;
        startWallAfterMs = undefined;
      }
    };

    const onResponseFinish = (message) => {
      const statusCode = message?.response?.statusCode;
      if (
        isHealthPath(message?.request?.url) &&
        typeof statusCode === "number" &&
        statusCode >= 200 &&
        statusCode < 300
      ) {
        setImmediate(startProfiler);
      }
    };

    const onRequestStart = (message) => {
      if (!isHealthPath(message?.request?.url)) {
        startProfiler();
      }
    };

    const flush = () => {
      if (flushed || session === undefined || startWallBeforeMs === undefined) return;
      flushed = true;
      let profile;
      try {
        session.post("Profiler.stop", (err, result) => {
          if (!err) profile = result?.profile;
        });
        session.disconnect();
      } catch {
        return;
      }
      const endWallMs = Date.now();
      if (!profile) return;

      try {
        const fs = require("node:fs");
        const { join } = require("node:path");
        const fsMods = {
          join,
          mkdirSync: fs.mkdirSync,
          renameSync: fs.renameSync,
          unlinkSync: fs.unlinkSync,
          writeFileSync: fs.writeFileSync,
        };
        if (!writeAtomic(outDir, CPU_PROFILE_FILE, JSON.stringify(profile), fsMods)) return;
        const meta = buildProfileMeta({
          profile,
          samplingIntervalUs,
          pid: process.pid,
          startWallBeforeMs,
          startWallAfterMs,
          endWallMs,
        });
        writeAtomic(outDir, CPU_PROFILE_META_FILE, `${JSON.stringify(meta, null, 2)}\n`, fsMods);
      } catch {
        // Never crash server shutdown on probe I/O errors.
      }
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
  } catch {
    // Keep server startup unaffected if preload setup fails.
  }
}

const outDir = process.env.EVE_CPU_PROFILE_DIR;
const matchSuffix = process.env.EVE_CPU_PROFILE_MATCH || DEFAULT_ENTRY_SUFFIX;
if (outDir && shouldProfileEntry(process.argv[1], matchSuffix)) {
  armProfiler(outDir);
}
