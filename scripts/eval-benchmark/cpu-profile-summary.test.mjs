import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
} from "./cpu-profile-preload.mjs";
import {
  CPU_TOP_FRAMES_FILE,
  CPU_TOP_FRAMES_SCHEMA_VERSION,
  normalizeFrameUrl,
  readCpuProfileSummary,
  summarizeCpuProfile,
  writeCpuProfileSummary,
} from "./cpu-profile-summary.mjs";

const NODES = [
  {
    id: 1,
    callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 },
  },
  {
    id: 2,
    callFrame: { functionName: "(idle)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 },
  },
  {
    id: 3,
    callFrame: {
      functionName: "deserialize",
      scriptId: "1",
      url: "file:///home/runner/work/eve/eve/app/.output/server/_chunks/serialization.mjs",
      lineNumber: 4767,
      columnNumber: 12,
    },
  },
  {
    id: 4,
    callFrame: {
      functionName: "(garbage collector)",
      scriptId: "0",
      url: "",
      lineNumber: -1,
      columnNumber: -1,
    },
  },
  {
    id: 5,
    callFrame: {
      functionName: "(program)",
      scriptId: "0",
      url: "",
      lineNumber: -1,
      columnNumber: -1,
    },
  },
  {
    id: 6,
    callFrame: {
      functionName: "createContext",
      scriptId: "2",
      url: "node:vm",
      lineNumber: 225,
      columnNumber: 1,
    },
  },
];

test("normalizes frame URLs across checkout paths and runtimes", () => {
  assert.equal(
    normalizeFrameUrl("file:///home/runner/work/eve/eve/app/.output/server/_chunks/fold.mjs"),
    ".output/server/_chunks/fold.mjs",
  );
  assert.equal(
    normalizeFrameUrl("/workspace/eve/packages/eve/src/kernel/decide.ts"),
    "packages/eve/src/kernel/decide.ts",
  );
  assert.equal(normalizeFrameUrl("node:vm"), "node:vm");
  assert.equal(normalizeFrameUrl(""), "");
});

test("attributes V8 timeDeltas[i] to sample i and caps Profiler.start delay on sample 0", () => {
  // Sample 0 arrives after 250ms of Profiler.start LogCompiledFunctions() overhead;
  // capping sample 0 at samplingIntervalUs (1000us = 1ms) prevents inflating createContext.
  const profile = {
    nodes: NODES,
    startTime: 200_000_000_000,
    endTime: 200_000_260_000,
    samples: [6, 3, 3, 4, 5, 2],
    timeDeltas: [250_000, 2_000, 3_000, 1_500, 500, 3_000],
  };
  const meta = {
    schemaVersion: CPU_PROFILE_META_SCHEMA_VERSION,
    profileFile: CPU_PROFILE_FILE,
    samplingIntervalUs: 1000,
    pid: 42,
    startTimeUs: profile.startTime,
    endTimeUs: profile.endTime,
    startWallMs: 1_700_000_000_000,
    endWallMs: 1_700_000_000_265,
    sampleCount: profile.samples.length,
  };

  const summary = summarizeCpuProfile(profile, meta, {
    leg: { leg_id: "mock__app__mock__postgres__1", fixture: "app", world: "postgres", attempt: 1 },
    sha: "a".repeat(40),
    topN: 3,
  });

  assert.equal(summary.schema_version, CPU_TOP_FRAMES_SCHEMA_VERSION);
  assert.equal(summary.leg_id, "mock__app__mock__postgres__1");
  assert.equal(summary.profile_duration_ms, 260);
  // CPU: createContext(1ms capped) + deserialize(2+3=5ms) + gc(1.5ms) + program(0.5ms) = 8ms
  // Idle: 3ms -> total 11ms
  assert.equal(summary.total_cpu_ms, 8);
  assert.equal(summary.total_idle_ms, 3);
  assert.equal(summary.idle_share, 0.272727);
  assert.equal(summary.gc_ms, 1.5);
  assert.equal(summary.program_ms, 0.5);
  assert.equal(summary.top_frames.length, 3);
  assert.deepEqual(summary.top_frames[0], {
    function_name: "deserialize",
    url: ".output/server/_chunks/serialization.mjs",
    line_number: 4767,
    column_number: 12,
    self_ms: 5,
    self_share_of_cpu: 0.625,
    hit_count: 2,
  });
  assert.equal(summary.top_frames[1].function_name, "(garbage collector)");
  assert.equal(summary.top_frames[1].self_ms, 1.5);
  assert.equal(summary.top_frames[2].function_name, "createContext");
  assert.equal(summary.top_frames[2].self_ms, 1);
});

test("returns undefined on missing or malformed profiles and writes atomically when valid", (t) => {
  assert.equal(summarizeCpuProfile(null, null), undefined);
  assert.equal(
    summarizeCpuProfile(
      { nodes: [], samples: [1], timeDeltas: [], startTime: 0, endTime: 10 },
      { schemaVersion: 1, startWallMs: 1000 },
    ),
    undefined,
  );
  assert.equal(
    summarizeCpuProfile(
      { nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 10 },
      { schemaVersion: 99, startWallMs: 1000 },
    ),
    undefined,
  );

  const dir = mkdtempSync(join(tmpdir(), "eve-cpu-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readCpuProfileSummary(dir), undefined);

  writeFileSync(
    join(dir, CPU_PROFILE_FILE),
    JSON.stringify({
      nodes: NODES,
      startTime: 10_000,
      endTime: 15_000,
      samples: [3, 2],
      timeDeltas: [1000, 4000],
    }),
  );
  writeFileSync(
    join(dir, CPU_PROFILE_META_FILE),
    JSON.stringify({
      schemaVersion: CPU_PROFILE_META_SCHEMA_VERSION,
      profileFile: CPU_PROFILE_FILE,
      samplingIntervalUs: 1000,
      pid: 7,
      startTimeUs: 10_000,
      endTimeUs: 15_000,
      startWallMs: 1_700_000_000_000,
      endWallMs: 1_700_000_000_005,
      sampleCount: 2,
    }),
  );

  const written = writeCpuProfileSummary(dir, {
    leg: { leg_id: "leg1", fixture: "f", world: "postgres", attempt: 1 },
    sha: "b".repeat(40),
  });
  assert.equal(written.total_cpu_ms, 1);
  assert.equal(written.total_idle_ms, 4);
  assert.deepEqual(readdirSync(dir).sort(), [
    CPU_PROFILE_META_FILE,
    CPU_TOP_FRAMES_FILE,
    CPU_PROFILE_FILE,
  ]);
  const disk = JSON.parse(readFileSync(join(dir, CPU_TOP_FRAMES_FILE), "utf8"));
  assert.deepEqual(disk, written);
});
