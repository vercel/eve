import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
} from "../eval-benchmark/cpu-profile-preload.mjs";
import {
  CPU_METRICS,
  CPU_PHASES,
  CPU_TOP_FRAMES_SCHEMA_VERSION,
  attributeWindows,
  deriveLegCpuTopFrames,
  indexCpuProfile,
  normalizeFrameUrl,
  readCpuProfileProbe,
} from "./cpu-profile.mjs";
import {
  METRICS_VERSION,
  STANDARD_METRICS,
  collectAttemptPhaseOccurrences,
  deriveAttemptMetrics,
} from "./standard.mjs";

const BASE_MS = Date.UTC(2026, 0, 1);
const at = (ms) => new Date(BASE_MS + ms).toISOString();
const fact = (type, ms, data = {}) => ({ type, data, meta: { at: at(ms) } });

/**
 * Build a deterministic V8 CPU profile covering `[BASE_MS + startMs, BASE_MS + endMs]`
 * from `[startMs, endMs, nodeId]` segments in 1 ms steps.
 */
function buildSyntheticProfile(segments, nodes) {
  const startOffsetUs = 1_000_000;
  const startTime = startOffsetUs + segments[0][0] * 1000;
  const endTime = startOffsetUs + segments.at(-1)[1] * 1000;
  const samples = [];
  const timeDeltas = [];
  let prevUs = startTime;
  for (const [s, e, nodeId] of segments) {
    for (let ms = s; ms < e; ms += 1) {
      const sampleUs = startOffsetUs + ms * 1000;
      samples.push(nodeId);
      timeDeltas.push(sampleUs - prevUs);
      prevUs = sampleUs;
    }
  }
  const profile = { nodes, startTime, endTime, samples, timeDeltas };
  const meta = {
    schemaVersion: CPU_PROFILE_META_SCHEMA_VERSION,
    profileFile: CPU_PROFILE_FILE,
    samplingIntervalUs: 1000,
    pid: 1,
    startAnchor: { wallMs: BASE_MS, monoUs: startOffsetUs },
    endAnchor: { wallMs: BASE_MS + segments.at(-1)[1], monoUs: endTime },
    startTimeUs: startTime,
    endTimeUs: endTime,
    startWallMs: BASE_MS + segments[0][0],
    endWallMs: BASE_MS + segments.at(-1)[1],
    sampleCount: samples.length,
  };
  return { profile, meta, indexed: indexCpuProfile(profile, meta) };
}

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
      functionName: "hotWork",
      scriptId: "1",
      url: "file:///workspace/eve/e2e/fixtures/app/.output/server/_chunks/fold.mjs",
      lineNumber: 42,
      columnNumber: 7,
    },
  },
  {
    id: 4,
    callFrame: {
      functionName: "coldWork",
      scriptId: "2",
      url: "node:vm",
      lineNumber: 225,
      columnNumber: 1,
    },
  },
  {
    id: 5,
    callFrame: {
      functionName: "(garbage collector)",
      scriptId: "0",
      url: "",
      lineNumber: -1,
      columnNumber: -1,
    },
  },
];

function wrapSession(sessionId, events, { primary = false, clock } = {}) {
  return {
    sessionId,
    primary,
    events: events.map((e, line) => ({ ...e, meta: { ...e.meta, position: { line, index: 0 } } })),
    ...(clock === undefined ? {} : { clock }),
  };
}

test("covers every overhead.* metric and session.create_ms in STANDARD_METRICS", () => {
  const expectedSources = Object.keys(STANDARD_METRICS)
    .filter((key) => key.startsWith("overhead.") || key === "session.create_ms")
    .sort();
  assert.deepEqual(CPU_PHASES.map((phase) => phase.source).sort(), expectedSources);
  for (const { name } of CPU_PHASES) {
    assert.equal(STANDARD_METRICS[`cpu.${name}_ms`].unit, "ms");
    assert.equal(STANDARD_METRICS[`cpu.${name}_ms`].scope, "framework");
    assert.equal(STANDARD_METRICS[`idle.${name}_share`].unit, "ratio");
    assert.equal(STANDARD_METRICS[`idle.${name}_share`].scope, "framework");
  }
  assert.equal(METRICS_VERSION, 4);
});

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

test("rejects malformed or incomplete CPU profile probes honestly", (t) => {
  assert.deepEqual(indexCpuProfile(null, null), {
    status: "unavailable",
    reason: "invalid-cpu-profile",
  });
  assert.deepEqual(
    indexCpuProfile(
      { nodes: [], samples: [1], timeDeltas: [], startTime: 0, endTime: 10 },
      { schemaVersion: 1, startAnchor: { wallMs: 0, monoUs: 0 } },
    ),
    { status: "unavailable", reason: "invalid-cpu-profile" },
  );
  assert.deepEqual(
    indexCpuProfile(
      { nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 10 },
      { schemaVersion: 99, startAnchor: { wallMs: 0, monoUs: 0 } },
    ),
    { status: "unavailable", reason: "invalid-cpu-profile-meta" },
  );

  const dir = mkdtempSync(join(tmpdir(), "eve-cpu-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readCpuProfileProbe(dir), undefined);
  writeFileSync(join(dir, CPU_PROFILE_FILE), "{}");
  assert.deepEqual(readCpuProfileProbe(dir), {
    status: "unavailable",
    reason: "incomplete-cpu-profile-probe",
  });
  writeFileSync(join(dir, CPU_PROFILE_META_FILE), "{bad json");
  assert.deepEqual(readCpuProfileProbe(dir), {
    status: "unavailable",
    reason: "invalid-cpu-profile",
  });
});

test("attributes CPU and idle shares across server, client, agent_start, and slack_new_thread phases", () => {
  // Timeline (ms relative to BASE_MS):
  // [0..20]   session_create (create send: 0..20 -> 15ms CPU, 5ms idle)
  // [20..30]  pre_model (turn.started=20 -> model.started=30: 20..26 model_requested at 26, model_start=26..30)
  //           20..26 = 6ms hotWork, 26..30 = 2ms hotWork + 2ms idle
  // [30..40]  model step 1 (30..40, ends at call.requested=40)
  // [40..60]  tool call (40..60) + agent_start (call at 40 -> child turn.started at 50: 40..46 CPU, 46..50 idle)
  // [60..70]  tool_hop (60..70 -> 7ms hotWork, 3ms idle)
  // [70..80]  model step 2 (model.requested=70, model.started=70 -> 0ms model_start, delta at 75, settled at 80)
  // [80..100] finalize (80..100 -> 5ms hotWork, 15ms idle)
  // Client arrivals lag by 2 ms (offset = 2):
  //   turn.idle arrives at 102 -> turn window [0..102] excluding models [30..40], [70..75] and tool [40..60]
  const { indexed } = buildSyntheticProfile(
    [
      [0, 15, 3], // 15ms hotWork
      [15, 20, 2], // 5ms idle
      [20, 28, 3], // 8ms hotWork
      [28, 30, 2], // 2ms idle
      [30, 40, 2], // 10ms idle (model 1)
      [40, 46, 4], // 6ms coldWork (agent_start)
      [46, 60, 2], // 14ms idle
      [60, 67, 3], // 7ms hotWork (tool_hop)
      [67, 70, 2], // 3ms idle
      [70, 80, 2], // 10ms idle (model 2)
      [80, 85, 3], // 5ms hotWork (finalize)
      [85, 110, 2], // 25ms idle
    ],
    NODES,
  );

  const rootEvents = [
    fact("turn.started", 20, { turnId: "t1", cause: { deliveryId: "d1" } }),
    fact("delivery.consumed", 21, {
      deliveryId: "d1",
      turnId: "t1",
      parts: [{ kind: "text", text: "slack-new-thread arrived=" + String(BASE_MS + 10) }],
    }),
    fact("model.requested", 26, { runId: "r1", owner: { turnId: "t1" } }),
    fact("model.started", 30, { runId: "r1", modelId: "m", attempt: 0 }),
    fact("call.requested", 40, {
      callId: "c1",
      owner: { runId: "r1" },
      capability: { kind: "agent", name: "helper" },
    }),
    fact("child.opened", 42, { sessionId: "child1", owner: { callId: "c1" } }),
    fact("model.settled", 41, { runId: "r1", outcome: "completed" }),
    fact("call.settled", 60, { callId: "c1", outcome: "completed" }),
    fact("model.requested", 70, { runId: "r2", owner: { turnId: "t1" } }),
    fact("model.started", 70, { runId: "r2", modelId: "m", attempt: 0 }),
    fact("content.delta", 70, { partId: "r2.0", kind: "text", delta: "hi" }),
    fact("content.completed", 75, { runId: "r2", partId: "r2.0", kind: "text", phase: "reply" }),
    fact("model.settled", 80, { runId: "r2", outcome: "completed" }),
    fact("turn.settled", 100, { turnId: "t1", outcome: "completed" }),
  ];
  const childEvents = [
    fact("session.started", 48, { parent: { sessionId: "root1" } }),
    fact("turn.started", 50, { turnId: "ct1", cause: { deliveryId: "cd1" } }),
    fact("turn.settled", 58, { turnId: "ct1", outcome: "completed" }),
  ];

  const lag = 2;
  const receivedAt = rootEvents.map((e) =>
    e.type === "content.delta" ? BASE_MS + 75 + lag : Date.parse(e.meta.at) + lag,
  );
  const artifact = {
    id: "full-phase-check",
    verdict: "passed",
    startedAt: at(0),
    completedAt: at(110),
    result: {
      sessionId: "root1",
      status: "completed",
      logs: [
        `EVE_SLACK_NEW_THREAD_METRIC=${JSON.stringify({
          schemaVersion: 1,
          slackApiLatencyMs: 15,
          trials: 1,
          samples: [{ trial: 1, modelCallMs: 20 }],
        })}`,
      ],
      sessions: [
        wrapSession("root1", rootEvents, {
          primary: true,
          clock: {
            receivedAt,
            sends: [
              { kind: "create", startedAt: BASE_MS, acceptedAt: BASE_MS + 20, notReadyMs: 0 },
            ],
          },
        }),
        wrapSession("child1", childEvents),
      ],
    },
  };

  // Without a profile: all 20 CPU/idle metrics are unavailable, existing metrics unaffected.
  const withoutProfile = deriveAttemptMetrics(artifact);
  for (const key of Object.keys(CPU_METRICS)) {
    assert.deepEqual(withoutProfile.metrics[key], {
      status: "unavailable",
      reason: "missing-cpu-profile",
    });
  }

  // With the profile: every existing metric is identical, and all 10 phases are measured!
  const withProfile = deriveAttemptMetrics(artifact, { cpuProfile: indexed });
  for (const key of Object.keys(STANDARD_METRICS)) {
    if (key in CPU_METRICS) continue;
    assert.deepEqual(
      withProfile.metrics[key],
      withoutProfile.metrics[key],
      `existing ${key} changed`,
    );
  }

  const m = withProfile.metrics;
  assert.equal(m["cpu.session_create_ms"].value, 15);
  assert.equal(m["idle.session_create_share"].value, 0.25);

  // pre_model: [20..30] = 8ms CPU + 2ms idle
  assert.equal(m["cpu.pre_model_ms"].value, 8);
  assert.equal(m["idle.pre_model_share"].value, 0.2);

  // model_start: r1=[26..30] (2ms CPU, 2ms idle), r2=[70..70] (0ms CPU, omitted from idle_share)
  assert.deepEqual(m["cpu.model_start_ms"].samples, [2, 0]);
  assert.deepEqual(m["idle.model_start_share"].samples, [0.5]);

  // tool_hop: [40..70] minus [40..60] = [60..70] (7ms CPU, 3ms idle)
  assert.equal(m["cpu.tool_hop_ms"].value, 7);
  assert.equal(m["idle.tool_hop_share"].value, 0.3);

  // agent_start: [40..50] = 6ms coldWork + 4ms idle
  assert.equal(m["cpu.agent_start_ms"].value, 6);
  assert.equal(m["idle.agent_start_share"].value, 0.4);

  // finalize: [75..100] = 5ms idle (75..80) + 5ms hotWork (80..85) + 15ms idle (85..100) = 5ms CPU, 20ms idle
  assert.equal(m["cpu.finalize_ms"].value, 5);
  assert.equal(m["idle.finalize_share"].value, 0.8);

  // slack_new_thread: [10..30] = [10..15] CPU (5) + [15..20] idle (5) + [20..28] CPU (8) + [28..30] idle (2) = 13ms CPU, 7ms idle
  assert.equal(m["cpu.slack_new_thread_ms"].value, 13);
  assert.equal(m["idle.slack_new_thread_share"].value, 0.35);

  // first_output, turn, tool_call all measured with 100% coverage!
  for (const phase of ["first_output", "turn", "tool_call"]) {
    assert.equal(m[`cpu.${phase}_ms`].status, "measured", phase);
    assert.equal(m[`idle.${phase}_share`].status, "measured", phase);
    const wall = m[`overhead.${phase}_ms`].value;
    const explained = m[`cpu.${phase}_ms`].value + m[`idle.${phase}_share`].value * wall;
    assert(Math.abs(explained - wall) < 0.01, `${phase}: ${explained} vs ${wall}`);
  }

  // Leg-level top-N summary has all 10 phases with 100% coverage
  const phaseMap = collectAttemptPhaseOccurrences(artifact);
  const summary = deriveLegCpuTopFrames({
    cpuProfile: indexed,
    leg: { leg_id: "mock__app__mock__postgres__1", fixture: "app", world: "postgres", attempt: 1 },
    sha: "a".repeat(40),
    phaseOccurrencesByPhase: phaseMap,
    topN: 2,
  });
  assert.equal(summary.schema_version, CPU_TOP_FRAMES_SCHEMA_VERSION);
  assert.equal(Object.keys(summary.phases).length, 10);
  assert.equal(summary.overall.length, 2);
  assert.equal(summary.overall[0].function_name, "hotWork");
  assert.equal(summary.overall[0].url, ".output/server/_chunks/fold.mjs");
  assert.equal(summary.phases.agent_start.top_frames[0].function_name, "coldWork");
  assert.equal(summary.phases.agent_start.median_coverage, 1);
});

test("reports honest partial coverage and deduplicates overlapping windows in leg top frames", () => {
  // Profile covers only [0..50], while phase windows span [0..100] -> 50% coverage!
  const { indexed } = buildSyntheticProfile(
    [
      [0, 30, 3],
      [30, 50, 2],
    ],
    NODES,
  );
  const res = attributeWindows(indexed, [{ startAt: BASE_MS, endAt: BASE_MS + 100 }]);
  assert.equal(res.cpuMs, 30);
  assert.equal(res.idleMs, 20);
  assert.equal(res.wallMs, 100);

  // Two overlapping concurrent turns covering the same [0..40] window should not double-count CPU in top_frames
  const phaseMap = new Map([
    [
      "turn",
      [
        { wallMs: 40, windows: [{ startAt: BASE_MS, endAt: BASE_MS + 40 }] },
        { wallMs: 40, windows: [{ startAt: BASE_MS, endAt: BASE_MS + 40 }] },
      ],
    ],
  ]);
  const summary = deriveLegCpuTopFrames({
    cpuProfile: indexed,
    leg: { leg_id: "leg1", fixture: "f", world: "postgres", attempt: 1 },
    sha: "b".repeat(40),
    phaseOccurrencesByPhase: phaseMap,
  });
  assert.equal(summary.phases.turn.occurrences, 2);
  assert.equal(summary.phases.turn.wall_ms, 40);
  assert.equal(summary.phases.turn.cpu_ms, 30);
  assert.equal(summary.phases.turn.idle_ms, 10);
  assert.equal(summary.phases.turn.top_frames[0].self_ms, 30);
});

test("handles zero-duration phases without dividing by zero", () => {
  const { indexed } = buildSyntheticProfile([[0, 20, 3]], NODES);
  const artifact = {
    id: "zero-ms",
    verdict: "passed",
    startedAt: at(0),
    completedAt: at(20),
    result: {
      sessionId: "s",
      status: "completed",
      sessions: [
        wrapSession("s", [
          fact("turn.started", 5, { turnId: "t", cause: { deliveryId: "d" } }),
          fact("model.requested", 5, { runId: "r", owner: { turnId: "t" } }),
          fact("model.started", 5, { runId: "r", modelId: "m", attempt: 0 }),
          fact("model.settled", 10, { runId: "r", outcome: "completed" }),
          fact("turn.settled", 10, { turnId: "t", outcome: "completed" }),
        ]),
      ],
    },
  };
  const { metrics } = deriveAttemptMetrics(artifact, { cpuProfile: indexed });
  assert.equal(metrics["cpu.model_start_ms"].value, 0);
  assert.deepEqual(metrics["idle.model_start_share"], {
    status: "not-applicable",
    reason: "zero-duration-phase",
  });
  assert.equal(metrics["cpu.finalize_ms"].value, 0);
  assert.deepEqual(metrics["idle.finalize_share"], {
    status: "not-applicable",
    reason: "zero-duration-phase",
  });
});
