import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  UnsupportedCaptureError,
  captureSessions,
  eventKey,
  notApplicable,
  selectEvents,
  unavailable,
} from "./measurements/events.mjs";
import {
  STANDARD_METRICS,
  attribution,
  collectSamples,
  mapFields,
  measured,
  median,
  readScalars,
  slack,
} from "./schema.mjs";
import { clientOverheads, durability, readClock, serverOverheads } from "./framework.mjs";
import { coveredLengthBetween, pairIntervals } from "./measurements/intervals.mjs";
import { sessionMarks } from "./measurements/marks.mjs";
import { indexSession, sessionFailures } from "./measurements/session.mjs";

export { STANDARD_METRICS };

/** Bump whenever a definition below changes meaning. */
export const METRICS_VERSION = 4;

/** Pinned source of the conformance fixtures; deviations ship in each manifest. */
export const METRIC_DEFINITIONS = Object.freeze({
  repository: "vercel-labs/durable-harness",
  path: "packages/demo-ui/src/compare-glossary.ts",
  commit: "ea8aa4060cf4fb8cd39737ce8ab21c4e0f40c741",
  deviations: Object.freeze({
    "overhead.pre_model_ms": "compaction time excluded",
    "overhead.first_output_ms": "compaction time excluded",
    "overhead.turn_ms": "concurrent tool time counts once; compaction time excluded",
    "overhead.tool_hop_ms":
      "one sample per batch of calls a model step requested; compaction time excluded",
    "overhead.tool_call_ms":
      "one sample per batch of calls a model step requested; compaction time excluded",
  }),
});

/**
 * Attribute time and work to root sessions; count failures across all captured
 * sessions. Cost and token totals are the runner's rollup, including delegated work.
 * @param {object} evalArtifact parsed eval detail JSON
 * @param {{ world?: Map<string, { events: object[] }> }} [probes] the leg's
 *   world probe, by session id; absent when the leg exported none
 * @returns {{
 *   metrics_version: number,
 *   metrics: Record<string, import("./measurements/events.mjs").Measurement>,
 *   failures: { type: string, code: string, count: number }[],
 * }}
 */
export function deriveAttemptMetrics(evalArtifact, { world } = {}) {
  const logged = slackNewThread(evalArtifact?.result?.logs);
  const report = (metrics, failures = []) => ({
    metrics_version: METRICS_VERSION,
    metrics: { ...metrics, ...logged },
    failures,
  });
  const everyMetric = (measurement) => report(mapFields(STANDARD_METRICS, () => measurement));
  const sessions = Array.isArray(evalArtifact?.result?.sessions)
    ? evalArtifact.result.sessions.filter((session) => typeof session?.sessionId === "string")
    : undefined;
  let capture;
  try {
    capture = captureSessions(sessions);
  } catch (error) {
    return everyMetric(
      unavailable(
        error instanceof UnsupportedCaptureError ? error.reason : "invalid-session-capture",
      ),
    );
  }
  if (!capture) return everyMetric(unavailable("missing-session-capture"));
  if (!capture.bySession.size) return everyMetric(notApplicable("no-sessions"));

  const all = [...capture.bySession].map(([sessionId, events]) => ({
    sessionId,
    events,
    index: indexSession(events),
  }));
  const children = new Set(
    all.flatMap(({ index }) => index.children.map((child) => child.sessionId)),
  );
  const roots = all.filter(
    ({ sessionId, events }) =>
      !children.has(sessionId) &&
      !selectEvents(events, "session.started").some((e) => e.data?.parent !== undefined),
  );
  if (!roots.length) return everyMetric(unavailable("missing-root-session"));
  const clock = readClock(sessions);
  for (const root of roots) {
    const { index, events, sessionId } = root;
    const arrival = clock && ((event) => clock.arrivals.get(eventKey(sessionId, event)));
    root.marks = sessionMarks(events, { index, arrival });
    root.timeline = sessionTimeline(events, index, root.marks);
  }
  const failures = all.flatMap(({ events, index }) => sessionFailures(events, index));
  const metrics = {
    ...latencyAndAttribution(evalArtifact, roots),
    ...serverOverheads(roots, capture.bySession),
    ...clientOverheads(clock, roots),
    ...durability(roots, world),
    "latency.ttft_ms_p50": streaming(roots),
    ...readScalars({
      failures,
      usage: evalArtifact?.result?.derived?.usage,
      events: roots.flatMap((root) => root.events),
      calls: roots.flatMap(({ index }) => [...index.calls.values()]),
      steps: roots.flatMap(({ index }) => index.steps),
      allSteps: all.flatMap(({ index }) => index.steps),
    }),
  };
  return report(metrics, failureCodes(failures));
}

// The Slack eval times webhook arrival to the first model call on the server,
// using a fixed 15 ms stub. Logs of other versions or latencies cannot be pooled.
function slackNewThread(logs) {
  const prefix = "EVE_SLACK_NEW_THREAD_METRIC=";
  return collectSamples(slack, (bins) => {
    const line =
      Array.isArray(logs) &&
      logs.findLast((log) => typeof log === "string" && log.includes(prefix));
    if (!line) return;
    let logged;
    try {
      logged = JSON.parse(line.slice(line.indexOf(prefix) + prefix.length));
    } catch {
      return unavailable("invalid-slack-new-thread-log");
    }
    if (logged?.schemaVersion !== 1 || logged?.slackApiLatencyMs !== 15)
      return unavailable("unsupported-slack-new-thread-log");
    bins["overhead.slack_new_thread_ms"] = (Array.isArray(logged.samples) ? logged.samples : [])
      .map((sample) => sample?.modelCallMs)
      .filter(Number.isFinite);
    if (!bins["overhead.slack_new_thread_ms"].length)
      return unavailable("no-slack-new-thread-samples");
  });
}

function sessionTimeline(events, index, marks) {
  const select = (type, data) => selectEvents(events, type, data);
  let terminals;
  const closeOpen = (start) => terminals?.get(index.turnOf(start));
  const pair = (subject, field, starts, ends, repeatedStarts) => {
    const keys = (event) => [event.data?.[field]];
    return pairIntervals(starts, ends, {
      subject,
      startKeys: keys,
      endKeys: keys,
      repeatedStarts,
      closeOpen,
    });
  };
  const starts = select("turn.started");
  const turns = starts.length
    ? pair("turn", "turnId", starts, select("turn.settled"))
    : unavailable("missing-turn");
  terminals = new Map(turns.intervals?.map((turn) => [turn.key, turn.end]));
  const calls = [...index.calls.values()];
  const tasked = calls.filter((call) => call.taskStarted !== undefined);
  const pick = (records, key) => records.map((record) => record[key]).filter(Boolean);
  const steps = pair("step", "runId", pick(index.steps, "started"), pick(index.steps, "settled"));
  const orphanEnds = select("call.settled").filter((e) => !index.calls.has(e.data?.callId));
  const ends = [...pick(calls, "end"), ...orphanEnds];
  const context = (type) => select(`context.${type}`, { kind: "compaction" });
  const answers = select("interaction.settled").filter((e) => e.data?.outcome !== "invalid");
  return {
    turns,
    human: pair("interaction", "interactionId", select("interaction.opened"), answers, "earliest"),
    actions: pair("action", "callId", select("call.requested"), ends, "earliest"),
    tasks: pair("task", "callId", pick(tasked, "taskStarted"), pick(tasked, "settled")),
    compactions: pair("compaction", "changeId", context("started"), context("settled")),
    steps: endStepsAtModelDone(steps, marks),
  };
}

function endStepsAtModelDone(steps, marks) {
  if (steps.status !== "ready") return steps;
  if (marks.status !== "ready") return marks;
  const done = new Map(
    [...marks.turns.values()].flatMap((turn) => turn.steps.map((step) => [step.key, step.done])),
  );
  for (const interval of steps.intervals) {
    const end = done.get(interval.key)?.t;
    if (end >= interval.startAt && end <= interval.endAt) interval.endAt = end;
  }
  return steps;
}

function latencyAndAttribution(evalArtifact, roots) {
  const parts = Object.fromEntries(Object.values(attribution).map((name) => [name, 0]));
  const humanIntervals = [];
  let turnMs = 0;
  let failure;
  for (const { timeline } of roots) {
    // Timeline declaration order is failure priority; time precedence is distinct.
    failure = Object.values(timeline).find((family) => family.status !== "ready");
    if (failure) break;
    const within = timeline.turns.intervals;
    const total = coveredLengthBetween(within);
    let excluding = [];
    for (const name of ["human", "tasks", "actions", "compactions", "steps"]) {
      const intervals = timeline[name].intervals;
      const duration = coveredLengthBetween(intervals, { within, excluding });
      parts[name] += duration;
      if (name === "human") turnMs += total - duration;
      excluding = excluding.concat(intervals);
    }
    parts.framework += total - coveredLengthBetween(excluding, { within });
    humanIntervals.push(...timeline.human.intervals);
  }
  return {
    "latency.eval_wall_ms": failure ?? evalWall(evalArtifact, humanIntervals),
    "latency.turn_ms": failure ?? measured(turnMs),
    ...mapFields(attribution, (name) => failure ?? measured(parts[name])),
  };
}

function evalWall(evalArtifact, humanIntervals) {
  const startAt = Date.parse(evalArtifact?.startedAt ?? "");
  const endAt = Date.parse(evalArtifact?.completedAt ?? "");
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt))
    return unavailable("missing-eval-timing");
  if (endAt < startAt) return unavailable("negative-duration");
  const human = coveredLengthBetween(humanIntervals, { within: [{ startAt, endAt }] });
  return measured(endAt - startAt - human);
}

/** Median time to first token over model steps, from their marks. */
function streaming(roots) {
  const broken = roots.find(({ marks }) => marks.status !== "ready");
  if (broken) return broken.marks;
  const steps = roots.flatMap(({ marks }) =>
    [...marks.turns.values()].flatMap((turn) => turn.steps),
  );
  if (steps.some((step) => step.untimed)) return unavailable("untimed-first-token");
  const ttfts = steps
    .filter((step) => step.firstToken !== undefined)
    .map((step) => step.firstToken.t - step.request.t);
  return ttfts.length ? measured(median(ttfts)) : notApplicable("no-streamed-steps");
}

function failureCodes(failures) {
  const counts = new Map();
  for (const { type, error } of failures) {
    const key = `${type}\0${typeof error.code === "string" ? error.code : "UNKNOWN"}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .map(([key, count]) => {
      const [type, code] = key.split("\0");
      return { type, code, count };
    })
    .sort((a, b) => a.type.localeCompare(b.type) || a.code.localeCompare(b.code));
}

/**
 * Every eval detail artifact under one `.eve/evals/<timestamp>` tree, sorted.
 * The record builder and this file's CLI share it, so they agree on which
 * artifacts exist.
 */
export function listEvalArtifacts(runDirectory) {
  const evalsDirectory = join(runDirectory, "evals");
  if (!existsSync(evalsDirectory)) return [];
  return readdirSync(evalsDirectory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

// `node scripts/eval-metrics/standard.mjs <.eve/evals/<timestamp>>` prints each
// eval's outcome and metrics, then per-metric coverage across the run.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runDirectory = process.argv[2];
  if (runDirectory === undefined) {
    console.error("Usage: node scripts/eval-metrics/standard.mjs <.eve/evals/<timestamp>>");
    process.exit(1);
  }
  const { classifyOutcome } = await import("./gaps.mjs");
  const coverage = new Map(Object.keys(STANDARD_METRICS).map((key) => [key, 0]));
  const artifacts = listEvalArtifacts(runDirectory);
  for (const path of artifacts) {
    const artifact = JSON.parse(readFileSync(path, "utf8"));
    const { metrics } = deriveAttemptMetrics(artifact);
    console.log(`${artifact.id}: ${JSON.stringify(classifyOutcome(artifact))}`);
    for (const [key, m] of Object.entries(metrics)) {
      if (m.status === "measured") coverage.set(key, coverage.get(key) + 1);
      console.log(`  ${key} ${m.status === "measured" ? m.value : `${m.status} (${m.reason})`}`);
    }
  }
  console.log(`\nCoverage over ${artifacts.length} evals:`);
  for (const [key, count] of coverage) console.log(`  ${key} ${count}/${artifacts.length}`);
}
