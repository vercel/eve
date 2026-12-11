// Per-phase CPU and idle attribution from a leg's V8 `.cpuprofile` and
// wall-clock anchor metadata (`cpu-profile-meta.json`), plus top-N self-time
// frames aggregation per leg.
//
// Each V8 sample `i` covers the monotonic interval `[ts[i], ts[i + 1]]` (with
// the last sample ending at `profile.endTime`), mapped onto epoch milliseconds
// via `meta.startAnchor` (`wallMs` paired with `CLOCK_MONOTONIC` microseconds).
// Samples on V8's `(idle)` node count as idle time; all other samples (JS
// frames, `(program)`, `(garbage collector)`, `(root)`) count as CPU time.
//
// Clipping each sample interval against a phase's disjoint server-timeline
// windows attributes CPU and idle time without padding unprofiled gaps, so
// `(cpu_ms + idle_ms) / wall_ms` honestly measures profile coverage.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
} from "../eval-benchmark/cpu-profile-preload.mjs";
import { median } from "./framework.mjs";
import { notApplicable, selectEvents, unavailable } from "./measurements/events.mjs";
import { unionIntervals } from "./measurements/intervals.mjs";

export const CPU_TOP_FRAMES_FILE = "cpu-top-frames.json";
export const CPU_TOP_FRAMES_SCHEMA_VERSION = 1;
export const DEFAULT_TOP_FRAMES_LIMIT = 25;

const SLACK_ARRIVED_PATTERN = /slack-new-thread arrived=(\d+)/;

/** Every framework phase in `overhead.*` and `session.create_ms`. */
export const CPU_PHASES = Object.freeze([
  Object.freeze({
    name: "pre_model",
    source: "overhead.pre_model_ms",
    per: "turn",
    emptyReason: "no-model-steps",
  }),
  Object.freeze({
    name: "model_start",
    source: "overhead.model_start_ms",
    per: "step",
    emptyReason: "no-model-steps",
  }),
  Object.freeze({
    name: "tool_hop",
    source: "overhead.tool_hop_ms",
    per: "batch",
    emptyReason: "no-tool-hops",
  }),
  Object.freeze({
    name: "finalize",
    source: "overhead.finalize_ms",
    per: "turn",
    emptyReason: "no-finished-turns",
  }),
  Object.freeze({
    name: "agent_start",
    source: "overhead.agent_start_ms",
    per: "call",
    emptyReason: "no-agent-starts",
  }),
  Object.freeze({
    name: "first_output",
    source: "overhead.first_output_ms",
    per: "turn",
    emptyReason: "no-sent-turns",
  }),
  Object.freeze({
    name: "turn",
    source: "overhead.turn_ms",
    per: "turn",
    emptyReason: "no-sent-turns",
  }),
  Object.freeze({
    name: "tool_call",
    source: "overhead.tool_call_ms",
    per: "batch",
    emptyReason: "no-tool-hops",
  }),
  Object.freeze({
    name: "slack_new_thread",
    source: "overhead.slack_new_thread_ms",
    per: "session",
    emptyReason: "no-slack-new-thread",
  }),
  Object.freeze({
    name: "session_create",
    source: "session.create_ms",
    per: "session",
    emptyReason: "no-created-sessions",
  }),
]);

/** Catalog entries for `STANDARD_METRICS`: `cpu.<phase>_ms` and `idle.<phase>_share`. */
export const CPU_METRICS = Object.freeze(
  Object.fromEntries(
    CPU_PHASES.flatMap(({ name, per }) => [
      [`cpu.${name}_ms`, { unit: "ms", direction: "lower", scope: "framework", per, pooled: true }],
      [
        `idle.${name}_share`,
        { unit: "ratio", direction: "neutral", scope: "framework", per, pooled: true },
      ],
    ]),
  ),
);

const CPU_METRIC_KEYS = Object.freeze(Object.keys(CPU_METRICS));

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
 * Validate and index a V8 CPU profile with its wall-clock anchor metadata into
 * sorted epoch-ms sample intervals for fast window attribution.
 */
export function indexCpuProfile(profile, meta) {
  if (
    !profile ||
    !Array.isArray(profile.nodes) ||
    !Array.isArray(profile.samples) ||
    !Array.isArray(profile.timeDeltas) ||
    profile.samples.length !== profile.timeDeltas.length ||
    !Number.isFinite(profile.startTime) ||
    !Number.isFinite(profile.endTime)
  ) {
    return unavailable("invalid-cpu-profile");
  }
  if (
    !meta ||
    meta.schemaVersion !== CPU_PROFILE_META_SCHEMA_VERSION ||
    !Number.isFinite(meta.startAnchor?.wallMs) ||
    !Number.isFinite(meta.startAnchor?.monoUs)
  ) {
    return unavailable("invalid-cpu-profile-meta");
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
      id: node.id,
      isIdle: functionName === "(idle)",
      key: `${functionName}\0${url}\0${lineNumber}\0${columnNumber}`,
      function_name: functionName,
      url,
      line_number: lineNumber,
      column_number: columnNumber,
    });
  }

  const offsetMs = meta.startAnchor.wallMs - meta.startAnchor.monoUs / 1000;
  const count = profile.samples.length;
  const sampleStarts = new Float64Array(count);
  const sampleEnds = new Float64Array(count);
  const sampleIsIdle = new Uint8Array(count);
  const sampleNodeIds = new Int32Array(count);

  let curUs = profile.startTime;
  for (let i = 0; i < count; i += 1) {
    const delta = profile.timeDeltas[i];
    if (!Number.isFinite(delta)) return unavailable("invalid-cpu-profile");
    curUs += delta;
    sampleStarts[i] = offsetMs + curUs / 1000;
    const nodeId = profile.samples[i];
    sampleNodeIds[i] = nodeId;
    sampleIsIdle[i] = nodeById.get(nodeId)?.isIdle ? 1 : 0;
  }

  const profileEndMs = offsetMs + profile.endTime / 1000;
  let totalCpuMs = 0;
  let totalIdleMs = 0;
  const overallFrames = new Map();
  for (let i = 0; i < count; i += 1) {
    const nextStart = i + 1 < count ? sampleStarts[i + 1] : profileEndMs;
    const end = nextStart >= sampleStarts[i] ? nextStart : sampleStarts[i];
    sampleEnds[i] = end;
    const dur = end - sampleStarts[i];
    if (sampleIsIdle[i]) {
      totalIdleMs += dur;
    } else {
      totalCpuMs += dur;
      recordFrame(overallFrames, nodeById.get(sampleNodeIds[i]), dur);
    }
  }

  return {
    status: "ready",
    samplingIntervalUs: Number.isFinite(meta.samplingIntervalUs) ? meta.samplingIntervalUs : null,
    sampleCount: count,
    profileStartMs: count > 0 ? sampleStarts[0] : offsetMs + profile.startTime / 1000,
    profileEndMs,
    profileDurationMs: Math.max(0, (profile.endTime - profile.startTime) / 1000),
    totalCpuMs,
    totalIdleMs,
    sampleStarts,
    sampleEnds,
    sampleIsIdle,
    sampleNodeIds,
    nodeById,
    overallFrames,
  };
}

/**
 * Load and index a leg's `probes/server.cpuprofile` + `probes/cpu-profile-meta.json`.
 * Returns `undefined` when neither file exists (legs that do not capture CPU profiles),
 * or an `unavailable` descriptor when a profile exists partially or fails validation.
 */
export function readCpuProfileProbe(probesDir) {
  if (probesDir === undefined || !existsSync(probesDir)) return undefined;
  const profilePath = join(probesDir, CPU_PROFILE_FILE);
  const metaPath = join(probesDir, CPU_PROFILE_META_FILE);
  const hasProfile = existsSync(profilePath);
  const hasMeta = existsSync(metaPath);
  if (!hasProfile && !hasMeta) return undefined;
  if (!hasProfile || !hasMeta) return unavailable("incomplete-cpu-profile-probe");
  try {
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    return indexCpuProfile(profile, meta);
  } catch {
    return unavailable("invalid-cpu-profile");
  }
}

/**
 * Attribute disjoint `[startAt, endAt]` windows against an indexed CPU profile.
 * Optionally accumulates non-idle per-frame self time into `frameAccum`.
 */
export function attributeWindows(indexed, windows, frameAccum) {
  let cpuMs = 0;
  let idleMs = 0;
  let wallMs = 0;
  const { sampleStarts, sampleEnds, sampleIsIdle, sampleNodeIds, nodeById } = indexed;
  const count = sampleStarts.length;

  for (const { startAt, endAt } of windows) {
    if (!(endAt > startAt)) continue;
    wallMs += endAt - startAt;
    if (count === 0) continue;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sampleEnds[mid] <= startAt) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < count && sampleStarts[i] < endAt; i += 1) {
      const overlap = Math.min(sampleEnds[i], endAt) - Math.max(sampleStarts[i], startAt);
      if (!(overlap > 0)) continue;
      if (sampleIsIdle[i]) {
        idleMs += overlap;
      } else {
        cpuMs += overlap;
        if (frameAccum !== undefined)
          recordFrame(frameAccum, nodeById.get(sampleNodeIds[i]), overlap);
      }
    }
  }
  return { cpuMs, idleMs, wallMs };
}

/**
 * Extract `[arrivedAt, arrivedAt + modelCallMs]` phase occurrences for
 * `overhead.slack_new_thread_ms` from root sessions' `delivery.consumed`
 * guidance lines paired with the logged `samples`.
 */
export function slackNewThreadOccurrences(roots, slackMetric) {
  if (slackMetric === undefined || slackMetric.status !== "measured") {
    return {
      status: "passthrough",
      measurement: slackMetric ?? notApplicable("no-slack-new-thread"),
    };
  }
  const arrivals = [];
  for (const { events } of roots) {
    for (const event of selectEvents(events, "delivery.consumed")) {
      const parts = Array.isArray(event.data?.parts) ? event.data.parts : [];
      for (const part of parts) {
        const match = typeof part?.text === "string" ? SLACK_ARRIVED_PATTERN.exec(part.text) : null;
        if (match !== null) {
          arrivals.push(Number(match[1]));
          break;
        }
      }
    }
  }
  arrivals.sort((a, b) => a - b);
  const samples = Array.isArray(slackMetric.samples) ? slackMetric.samples : [];
  if (arrivals.length !== samples.length) {
    return { status: "broken", measurement: unavailable("missing-slack-new-thread-timestamps") };
  }
  return {
    status: "ready",
    occurrences: samples.map((wallMs, index) => {
      const startAt = arrivals[index];
      const endAt = startAt + wallMs;
      return { wallMs, windows: endAt > startAt ? [{ startAt, endAt }] : [] };
    }),
  };
}

/**
 * Derive all 20 `cpu.<phase>_ms` and `idle.<phase>_share` metrics for one eval
 * attempt from its collected phase occurrences and the leg's indexed CPU profile.
 */
export function cpuAttributionMetrics({
  cpuProfile,
  serverPhases,
  clientPhases,
  slackMetric,
  roots,
}) {
  if (cpuProfile === undefined) return everyCpuMetric(unavailable("missing-cpu-profile"));
  if (cpuProfile.status !== "ready") return everyCpuMetric(cpuProfile);

  const metrics = {};
  const setPair = (name, cpuMeasurement, idleMeasurement) => {
    metrics[`cpu.${name}_ms`] = cpuMeasurement;
    metrics[`idle.${name}_share`] = idleMeasurement;
  };
  const setSame = (name, measurement) => setPair(name, measurement, measurement);

  const emitOccurrences = (name, occurrences, emptyReason) => {
    if (occurrences.length === 0) {
      setSame(name, notApplicable(emptyReason));
      return;
    }
    const cpuSamples = [];
    const idleSamples = [];
    for (const { wallMs, windows } of occurrences) {
      const { cpuMs, idleMs } = attributeWindows(cpuProfile, windows);
      cpuSamples.push(roundMs(cpuMs));
      if (wallMs > 0) idleSamples.push(roundShare(idleMs / wallMs));
    }
    setPair(
      name,
      perOccurrence(cpuSamples, emptyReason, roundMs),
      idleSamples.length === 0
        ? notApplicable("zero-duration-phase")
        : perOccurrence(idleSamples, emptyReason, roundShare),
    );
  };

  if (serverPhases.status !== "ready") {
    for (const name of ["pre_model", "model_start", "tool_hop", "finalize", "agent_start"]) {
      setSame(name, serverPhases.measurement);
    }
  } else {
    emitOccurrences("pre_model", serverPhases.phases.pre_model, "no-model-steps");
    if (serverPhases.predatesModelStart) {
      setSame("model_start", unavailable("predates-model-start"));
    } else {
      emitOccurrences("model_start", serverPhases.phases.model_start, "no-model-steps");
    }
    emitOccurrences("tool_hop", serverPhases.phases.tool_hop, "no-tool-hops");
    emitOccurrences("finalize", serverPhases.phases.finalize, "no-finished-turns");
    if (serverPhases.phases.agent_start.length === 0 && serverPhases.missingChild) {
      setSame("agent_start", unavailable("missing-child-session"));
    } else {
      emitOccurrences("agent_start", serverPhases.phases.agent_start, "no-agent-starts");
    }
  }

  if (clientPhases.status !== "ready") {
    for (const name of ["first_output", "turn", "tool_call", "session_create"]) {
      setSame(name, clientPhases.measurement);
    }
  } else {
    emitOccurrences("first_output", clientPhases.phases.first_output, "no-sent-turns");
    emitOccurrences("turn", clientPhases.phases.turn, "no-sent-turns");
    emitOccurrences("tool_call", clientPhases.phases.tool_call, "no-tool-hops");
    emitOccurrences("session_create", clientPhases.phases.session_create, "no-created-sessions");
  }

  const slack = slackNewThreadOccurrences(roots, slackMetric);
  if (slack.status !== "ready") {
    setSame("slack_new_thread", slack.measurement);
  } else {
    emitOccurrences("slack_new_thread", slack.occurrences, "no-slack-new-thread");
  }

  return metrics;
}

/**
 * Derive one leg's top-N self-time frames JSON: overall top-N frames across
 * the profile plus per-phase coverage and top-N frames across every eval in
 * the leg. Overlapping concurrent windows are unioned before frame attribution
 * so concurrent turns do not double-count server CPU time.
 */
export function deriveLegCpuTopFrames({
  cpuProfile,
  leg,
  sha,
  phaseOccurrencesByPhase,
  topN = DEFAULT_TOP_FRAMES_LIMIT,
}) {
  if (cpuProfile?.status !== "ready") return undefined;

  const phases = {};
  for (const { name, source } of CPU_PHASES) {
    const occurrences = phaseOccurrencesByPhase.get(name) ?? [];
    if (occurrences.length === 0) continue;

    const wallSamples = [];
    const cpuSamples = [];
    const idleShareSamples = [];
    const coverageSamples = [];
    const allWindows = [];

    for (const { wallMs, windows } of occurrences) {
      const { cpuMs, idleMs } = attributeWindows(cpuProfile, windows);
      wallSamples.push(roundMs(wallMs));
      cpuSamples.push(roundMs(cpuMs));
      if (wallMs > 0) {
        idleShareSamples.push(roundShare(idleMs / wallMs));
        coverageSamples.push(roundShare((cpuMs + idleMs) / wallMs));
      }
      for (const window of windows) allWindows.push(window);
    }

    const unioned = unionIntervals(allWindows);
    const frameAccum = new Map();
    const totals = attributeWindows(cpuProfile, unioned, frameAccum);
    phases[name] = {
      source_metric: source,
      occurrences: occurrences.length,
      median_wall_ms: roundMs(median(wallSamples)),
      median_cpu_ms: roundMs(median(cpuSamples)),
      median_idle_share:
        idleShareSamples.length === 0 ? null : roundShare(median(idleShareSamples)),
      median_coverage: coverageSamples.length === 0 ? null : roundShare(median(coverageSamples)),
      wall_ms: roundMs(totals.wallMs),
      cpu_ms: roundMs(totals.cpuMs),
      idle_ms: roundMs(totals.idleMs),
      coverage:
        totals.wallMs > 0 ? roundShare((totals.cpuMs + totals.idleMs) / totals.wallMs) : null,
      top_frames: formatTopFrames(frameAccum, totals.cpuMs, totals.wallMs, topN),
    };
  }

  return {
    schema_version: CPU_TOP_FRAMES_SCHEMA_VERSION,
    leg_id: leg?.leg_id ?? null,
    fixture: leg?.fixture ?? null,
    world: leg?.world ?? null,
    attempt: leg?.attempt ?? null,
    sha: sha ?? null,
    top_n: topN,
    profile_file: `probes/${CPU_PROFILE_FILE}`,
    sampling_interval_us: cpuProfile.samplingIntervalUs,
    sample_count: cpuProfile.sampleCount,
    profile_duration_ms: roundMs(cpuProfile.profileDurationMs),
    total_cpu_ms: roundMs(cpuProfile.totalCpuMs),
    total_idle_ms: roundMs(cpuProfile.totalIdleMs),
    overall: formatTopFrames(
      cpuProfile.overallFrames,
      cpuProfile.totalCpuMs,
      cpuProfile.profileDurationMs,
      topN,
    ),
    phases,
  };
}

function recordFrame(accum, node, durationMs) {
  if (node === undefined) return;
  let entry = accum.get(node.key);
  if (entry === undefined) {
    entry = {
      function_name: node.function_name,
      url: node.url,
      line_number: node.line_number,
      column_number: node.column_number,
      selfMs: 0,
      hitCount: 0,
    };
    accum.set(node.key, entry);
  }
  entry.selfMs += durationMs;
  entry.hitCount += 1;
}

function formatTopFrames(accum, totalCpuMs, totalWallMs, topN) {
  return [...accum.values()]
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
      self_share_of_wall: totalWallMs > 0 ? roundShare(entry.selfMs / totalWallMs) : 0,
      hit_count: entry.hitCount,
    }));
}

function everyCpuMetric(measurement) {
  return Object.fromEntries(CPU_METRIC_KEYS.map((key) => [key, measurement]));
}

function perOccurrence(samples, reason, round) {
  if (samples.length === 0) return notApplicable(reason);
  return { status: "measured", value: round(median(samples)), count: samples.length, samples };
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function roundShare(value) {
  return Math.round(value * 1e6) / 1e6;
}
