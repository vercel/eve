// Run-level framework metrics have no model dimension. Compare samples with the same
// probe, subject, subject digest, world, OS, and cold/warm state. An absent planned
// sample is a missing record, not a measured zero.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readBuildProfile } from "../build-profile-report.mjs";
import { isMainModule } from "../lib/cli.mjs";
import { cliArgs, optionalJson, recordInput, writeRecords } from "./artifacts.mjs";
import { legArtifactPath, readLegs } from "./records.mjs";

export const FRAMEWORK_RECORD_SCHEMA_VERSION = 1;
export const DEV_STARTUP_ARTIFACT_PATH = "raw/dev-startup";
export const PACKAGE_RESULTS_FILE = "package.jsonl";
export const INIT_RESULTS_FILE = "init.jsonl";

// Each scalar probe's catalog entry and JSONL source field are defined together.
// Build timings come from the phase tree; `*` stands for the phase name.
const fields = {
  "build.total_ms": ["ms"],
  "build.phase_ms.*": ["ms"],
  "build.without_sandbox_prewarm_ms": ["ms"],
  "start.ready_ms": ["ms"],
  "dev_startup.prompt_visible_ms": ["ms", "promptVisibleMs"],
  "dev_startup.ready_ms": ["ms", "wallMs"],
  "dev_startup.session_accepted_ms": ["ms", "sessionAcceptedMs"],
  "dev_startup.first_turn_ms": ["ms", "firstTurnMs"],
  "package.packed_bytes": ["bytes", "packedBytes"],
  "package.unpacked_bytes": ["bytes", "unpackedBytes"],
  "package.install_bytes": ["bytes", "installBytes"],
  "package.install_packages": ["count", "installPackages"],
  "package.install_ms": ["ms", "installMs"],
  "init.download_ms": ["ms", "downloadMs"],
  "init.install_ms": ["ms", "installMs"],
  "init.created_ms": ["ms", "createdMs"],
  "init.prompt_visible_ms": ["ms", "promptVisibleMs"],
  "init.ready_ms": ["ms", "readyMs"],
};
const missingReason = { bytes: "missing-size", count: "missing-count", ms: "missing-duration" };
const framework = (unit) => ({ unit, direction: "lower", scope: "framework", pooled: false });
export const FRAMEWORK_RECORD_METRICS = Object.freeze(
  Object.fromEntries(Object.entries(fields).map(([key, [unit]]) => [key, framework(unit)])),
);

function measure(value, unit = "ms") {
  return Number.isFinite(value) && value >= 0
    ? { status: "measured", value }
    : { status: "unavailable", reason: missingReason[unit] };
}

function measurements(probe, row) {
  const metrics = {};
  for (const [key, [unit, source]] of Object.entries(fields))
    if (key.startsWith(`${probe}.`)) metrics[key] = measure(row[source], unit);
  return metrics;
}

function buildMetrics(value) {
  let profile;
  try {
    profile = readBuildProfile(value, "build profile");
  } catch {
    const invalid = { status: "unavailable", reason: "invalid-build-profile" };
    return { "build.total_ms": invalid, "build.without_sandbox_prewarm_ms": invalid };
  }
  const prewarm = profile.phases.find((phase) => phase.name === "sandbox.prewarm");
  return {
    "build.total_ms": measure(profile.durationMs),
    "build.without_sandbox_prewarm_ms": measure(profile.durationMs - (prewarm?.durationMs ?? 0)),
    ...Object.fromEntries(
      profile.phases.map((phase) => [`build.phase_ms.${phase.name}`, measure(phase.durationMs)]),
    ),
  };
}

export function probedLegs(legs) {
  return legs.filter(({ leg }) => leg.kind === "mock" && leg.world !== "local" && !leg.hosted);
}

export function buildFrameworkRecords({ plan, legs, devStartupDir, githubRunId, runAttempt }) {
  const records = [];
  // One writer per sample context. Missing probes never point to raw artifacts.
  const sample =
    ({ subject, digest, world, attempt, cold, meta, missing, path }) =>
    (probe, metrics) => {
      records.push({
        schema_version: FRAMEWORK_RECORD_SCHEMA_VERSION,
        github_run_id: String(githubRunId),
        run_attempt: runAttempt,
        probe,
        subject,
        subject_digest: digest ?? null,
        world,
        attempt,
        cold,
        sha: plan.sha,
        runner_os: meta?.runner_os ?? null,
        missing: metrics === undefined ? missing : null,
        metrics: metrics ?? {},
        artifact_path: metrics === undefined ? null : path,
      });
    };
  const digests = new Map(plan.registry.fixtures.map(({ name, digest }) => [name, digest]));
  for (const { leg, dir, meta } of probedLegs(legs)) {
    const add = sample({
      subject: leg.fixture,
      digest: digests.get(leg.fixture),
      world: leg.world,
      attempt: leg.attempt,
      cold: true,
      meta,
      missing: dir === undefined ? "job-missing" : "probe-missing",
      path: dir === undefined ? undefined : legArtifactPath(leg),
    });
    const read = (file) => optionalJson(dir === undefined ? undefined : join(dir, "probes", file));
    const build = read("build-profile.json");
    add("build", build === undefined ? undefined : buildMetrics(build));
    const start = read("start.json");
    add("start", start === undefined ? undefined : { "start.ready_ms": measure(start.readyMs) });
  }

  const { dev_startup, package: pkg, init } = plan.registry;
  if (!dev_startup && !pkg && !init) return records;
  const meta = optionalJson(devStartupDir && join(devStartupDir, "meta.json"));
  if (meta !== undefined && meta.sha !== plan.sha)
    throw new Error(`dev-startup ran at ${meta.sha}, but the plan is for ${plan.sha}.`);

  function localRuns(probe, subject, digest, runs, file) {
    const path = devStartupDir && join(devStartupDir, file);
    const lines =
      path !== undefined && existsSync(path)
        ? readFileSync(path, "utf8")
            .split("\n")
            .filter((line) => line.trim().startsWith("{"))
            .map((line) => JSON.parse(line))
            .filter((line) => Number.isInteger(line.run))
        : undefined;
    const missing =
      meta === undefined ? "job-missing" : lines === undefined ? "probe-missing" : "run-missing";
    for (let attempt = 1; attempt <= runs; attempt++) {
      const add = sample({
        subject,
        digest,
        world: "local",
        attempt,
        cold: probe !== "dev-startup" || attempt === 1,
        meta,
        missing,
        path: DEV_STARTUP_ARTIFACT_PATH,
      });
      const row = (mode) => lines?.find((entry) => entry.mode === mode && entry.run === attempt);
      if (probe === "dev-startup") {
        const dev = row("dev");
        const promptVisibleMs = row("dev-tui")?.promptVisibleMs;
        add(probe, dev && measurements("dev_startup", { ...dev, promptVisibleMs }));
        const build = row("build");
        add("build", build && buildMetrics(build.profile));
        const start = row("start");
        add("start", start && { "start.ready_ms": measure(start.wallMs) });
      } else {
        const result = row(probe);
        add(probe, result && measurements(probe, result));
      }
    }
  }
  if (dev_startup)
    for (const { name, digest } of dev_startup.subjects)
      localRuns("dev-startup", name, digest, dev_startup.runs, `${name}.jsonl`);
  if (pkg) localRuns("package", "eve", pkg.digest, pkg.runs, PACKAGE_RESULTS_FILE);
  if (init) localRuns("init", "scaffold", init.digest, init.runs, INIT_RESULTS_FILE);
  return records;
}

if (isMainModule(import.meta.url)) {
  const [planPath, legsDir, devStartupDir, out] = cliArgs(
    "framework-records",
    "<plan.json> <legs-dir> <dev-startup-dir> <framework-records.jsonl>",
  );
  const records = buildFrameworkRecords({
    ...recordInput(planPath, legsDir, readLegs),
    devStartupDir,
  });
  writeRecords(out, records, "framework records");
}
