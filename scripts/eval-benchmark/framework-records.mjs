// Derives framework-records.jsonl: run-level framework metrics that belong to
// a commit and a fixture, not to an eval attempt. Each record is one probe
// sample, keyed by (github_run_id, run_attempt, probe, subject, world,
// attempt), and comparable across runs when (probe, subject, subject_digest,
// world, runner_os, cold) match. Records carry no model fields.
//
// `subject_digest` identifies what was measured: the fixture digest for a
// fixture, or the startup script's blob id for an agent it generates. `cold`
// marks a sample from an empty project: every mock-leg probe (a fresh runner)
// and run 1 of each dev-startup agent. One-time setup, such as preparing
// sandbox images, lands there, so warm and cold samples never pool.
//
//   build        `eve build --profile` on mock legs with a production server
//                (leg probes/build-profile.json), and the dev-startup job's
//                builds of its benchmark agents
//   start        `eve start` → first `/eve/v1/health` 200 on the same legs
//                (leg probes/start.json: { readyMs }), and on the
//                dev-startup job's builds of its benchmark agents
//   dev-startup  `eve dev` ready, then a first turn accepted and completed, and
//                `eve dev` with its terminal UI to the first frame showing the
//                prompt (input is taken and queued before the agent is ready),
//                from packages/eve/scripts/benchmark-startup.mjs
//                (<dev-startup-dir>/<subject>.jsonl: its stdout)
//   package      eve's tarball and unpacked size, and a cold `npm install` of
//                it into an empty project: time, size, and package count,
//                from packages/eve/scripts/benchmark-package.mjs in the same
//                job (<dev-startup-dir>/package.jsonl: its stdout); subject
//                `eve`, every run cold (empty npm cache)
//   init         `npx eve init my-agent` (the getting-started command) on the
//                packed eve, in a pseudo-terminal from an empty directory,
//                npm cache, and home directory: to eve running (npx's download), the project's
//                dependency install, the project created, the terminal UI's
//                prompt, and the dev server ready, from
//                packages/eve/scripts/benchmark-init.mjs in the same job
//                (<dev-startup-dir>/init.jsonl: its stdout, with each run's
//                terminal output beside it as init-<run>.log); subject
//                `scaffold` (init's default project), every run cold
//   routes       a built app served by fresh server processes: cold start to
//                listening, first health and info, bytes of modules loaded; warm
//                p50 latency and disk `stat` calls per request on health, info
//                and a channel POST; and, where the package can serve a portable
//                bundle through `eve/internal/compiled-artifacts-override`, the
//                same through an override (cold unpack and load, warm requests
//                and `materialize` calls, resuming a session on a fresh instance,
//                memory growth over 10 served agents), from
//                packages/eve/scripts/benchmark-routes.mjs in the same job
//                (<dev-startup-dir>/routes.jsonl: its stdout); subject `server`,
//                every run starts fresh server processes. A package without the
//                override has the default metrics and `unavailable` override ones
//
// A planned probe without data is a `missing` record, as in records.jsonl.
//
// Usage: node scripts/eval-benchmark/framework-records.mjs <plan.json> <legs-dir> <dev-startup-dir> <framework-records.jsonl>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readBuildProfile } from "../build-profile-report.mjs";
import { legArtifactPath, readLegs } from "./records.mjs";

export const FRAMEWORK_RECORD_SCHEMA_VERSION = 1;
export const DEV_STARTUP_ARTIFACT_PATH = "raw/dev-startup";

const framework = (unit) => ({ unit, direction: "lower", scope: "framework", pooled: false });

/** Every run-level metric; `*` stands for a build phase name. */
export const FRAMEWORK_RECORD_METRICS = Object.freeze({
  "build.total_ms": framework("ms"),
  "build.phase_ms.*": framework("ms"),
  // Sandbox preparation depends mostly on the runner and network, and
  // dominates cold builds; this is the rest of the build.
  "build.without_sandbox_prewarm_ms": framework("ms"),
  "start.ready_ms": framework("ms"),
  "dev_startup.prompt_visible_ms": framework("ms"),
  "dev_startup.ready_ms": framework("ms"),
  "dev_startup.session_accepted_ms": framework("ms"),
  "dev_startup.first_turn_ms": framework("ms"),
  "package.packed_bytes": framework("bytes"),
  "package.unpacked_bytes": framework("bytes"),
  "package.install_bytes": framework("bytes"),
  "package.install_packages": framework("count"),
  "package.install_ms": framework("ms"),
  "init.download_ms": framework("ms"),
  "init.install_ms": framework("ms"),
  "init.created_ms": framework("ms"),
  "init.prompt_visible_ms": framework("ms"),
  "init.ready_ms": framework("ms"),
  "routes.cold_import_ms": framework("ms"),
  "routes.cold_health_ms": framework("ms"),
  "routes.cold_info_ms": framework("ms"),
  "routes.cold_loaded_bytes": framework("bytes"),
  "routes.warm_health_p50_ms": framework("ms"),
  "routes.warm_info_p50_ms": framework("ms"),
  "routes.warm_channel_p50_ms": framework("ms"),
  "routes.warm_default_stat_count": framework("count"),
  "routes.override_cold_total_ms": framework("ms"),
  "routes.override_cold_materialize_ms": framework("ms"),
  "routes.override_cold_load_ms": framework("ms"),
  "routes.override_cold_materialize_count": framework("count"),
  "routes.override_warm_info_p50_ms": framework("ms"),
  "routes.override_warm_channel_p50_ms": framework("ms"),
  "routes.override_warm_tool_p50_ms": framework("ms"),
  "routes.override_warm_materialize_count": framework("count"),
  "routes.override_warm_stat_count": framework("count"),
  "routes.override_resume_cold_ms": framework("ms"),
  "routes.override_resume_warm_ms": framework("ms"),
  "routes.override_multi_agent_rss_bytes": framework("bytes"),
});

/** The package probe's file in the dev-startup directory, and its subject. */
export const PACKAGE_RESULTS_FILE = "package.jsonl";
const PACKAGE_SUBJECT = "eve";
/** The init probe's file in the dev-startup directory, and its subject. */
export const INIT_RESULTS_FILE = "init.jsonl";
const INIT_SUBJECT = "scaffold";
/** The routes probe's file in the dev-startup directory, and its subject. */
export const ROUTES_RESULTS_FILE = "routes.jsonl";
const ROUTES_SUBJECT = "server";

/** The routes probe's result fields, by the metric each becomes. */
const ROUTES_FIELDS = Object.freeze({
  coldImportMs: "routes.cold_import_ms",
  coldHealthMs: "routes.cold_health_ms",
  coldInfoMs: "routes.cold_info_ms",
  coldLoadedBytes: "routes.cold_loaded_bytes",
  warmHealthP50Ms: "routes.warm_health_p50_ms",
  warmInfoP50Ms: "routes.warm_info_p50_ms",
  warmChannelP50Ms: "routes.warm_channel_p50_ms",
  warmDefaultStatCount: "routes.warm_default_stat_count",
  overrideColdTotalMs: "routes.override_cold_total_ms",
  overrideColdMaterializeMs: "routes.override_cold_materialize_ms",
  overrideColdLoadMs: "routes.override_cold_load_ms",
  overrideColdMaterializeCount: "routes.override_cold_materialize_count",
  overrideWarmInfoP50Ms: "routes.override_warm_info_p50_ms",
  overrideWarmChannelP50Ms: "routes.override_warm_channel_p50_ms",
  overrideWarmToolP50Ms: "routes.override_warm_tool_p50_ms",
  overrideWarmMaterializeCount: "routes.override_warm_materialize_count",
  overrideWarmStatCount: "routes.override_warm_stat_count",
  overrideResumeColdMs: "routes.override_resume_cold_ms",
  overrideResumeWarmMs: "routes.override_resume_warm_ms",
  overrideMultiAgentRssBytes: "routes.override_multi_agent_rss_bytes",
});

/** Legs that build and start a local production server, and so carry build and start probes. */
export function probedLegs(legs) {
  return legs.filter(({ leg }) => leg.kind === "mock" && leg.world !== "local" && !leg.hosted);
}

/**
 * @param {{
 *   plan: any,
 *   legs: ReturnType<typeof readLegs>,
 *   devStartupDir: string | undefined,
 *   githubRunId: string,
 *   runAttempt: number,
 * }} input
 */
export function buildFrameworkRecords({ plan, legs, devStartupDir, githubRunId, runAttempt }) {
  const record = ({
    probe,
    subject,
    subjectDigest,
    world,
    attempt,
    cold,
    runnerOs,
    missing,
    metrics,
    path,
  }) => ({
    schema_version: FRAMEWORK_RECORD_SCHEMA_VERSION,
    github_run_id: String(githubRunId),
    run_attempt: runAttempt,
    probe,
    subject,
    subject_digest: subjectDigest ?? null,
    world,
    attempt,
    cold,
    sha: plan.sha,
    runner_os: runnerOs ?? null,
    missing: missing ?? null,
    metrics: metrics ?? {},
    artifact_path: path ?? null,
  });

  const digests = new Map(plan.registry.fixtures.map((fixture) => [fixture.name, fixture.digest]));
  const records = [];
  for (const { leg, dir, meta } of probedLegs(legs)) {
    const base = {
      subject: leg.fixture,
      subjectDigest: digests.get(leg.fixture),
      world: leg.world,
      attempt: leg.attempt,
      cold: true,
    };
    const runnerOs = meta?.runner_os;
    const path = dir === undefined ? undefined : legArtifactPath(leg);
    const read = (name) => {
      const file = dir === undefined ? undefined : join(dir, "probes", name);
      return file !== undefined && existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : undefined;
    };
    const missing = (probe) =>
      record({
        ...base,
        probe,
        runnerOs,
        missing: dir === undefined ? "job-missing" : "probe-missing",
      });

    const profile = read("build-profile.json");
    records.push(
      profile === undefined
        ? missing("build")
        : record({ ...base, probe: "build", runnerOs, path, metrics: buildMetrics(profile) }),
    );
    const start = read("start.json");
    records.push(
      start === undefined
        ? missing("start")
        : record({
            ...base,
            probe: "start",
            runnerOs,
            path,
            metrics: { "start.ready_ms": duration(start.readyMs) },
          }),
    );
  }

  const devStartup = plan.registry.dev_startup;
  const packageProbe = plan.registry.package;
  const initProbe = plan.registry.init;
  const routesProbe = plan.registry.routes;
  const meta =
    devStartup || packageProbe || initProbe || routesProbe
      ? readOptionalJson(devStartupDir && join(devStartupDir, "meta.json"))
      : undefined;
  if (meta !== undefined && meta.sha !== plan.sha)
    throw new Error(`dev-startup ran at ${meta.sha}, but the plan is for ${plan.sha}.`);
  if (devStartup) {
    for (const { name, digest } of devStartup.subjects) {
      const lines = readJsonLines(devStartupDir && join(devStartupDir, `${name}.jsonl`));
      for (let run = 1; run <= devStartup.runs; run += 1) {
        const base = {
          subject: name,
          subjectDigest: digest,
          world: "local",
          attempt: run,
          cold: run === 1,
          runnerOs: meta?.runner_os,
        };
        const missingReason =
          meta === undefined
            ? "job-missing"
            : lines === undefined
              ? "probe-missing"
              : "run-missing";
        const dev = lines?.find((line) => line.mode === "dev" && line.run === run);
        // A separate `eve dev` process with the TUI; runs before its release
        // (or without a terminal) have none, so the metric is unavailable.
        const devTui = lines?.find((line) => line.mode === "dev-tui" && line.run === run);
        records.push(
          dev === undefined
            ? record({ ...base, probe: "dev-startup", missing: missingReason })
            : record({
                ...base,
                probe: "dev-startup",
                path: DEV_STARTUP_ARTIFACT_PATH,
                metrics: {
                  "dev_startup.prompt_visible_ms": duration(devTui?.promptVisibleMs),
                  "dev_startup.ready_ms": duration(dev.wallMs),
                  "dev_startup.session_accepted_ms": duration(dev.sessionAcceptedMs),
                  "dev_startup.first_turn_ms": duration(dev.firstTurnMs),
                },
              }),
        );
        const build = lines?.find((line) => line.mode === "build" && line.run === run);
        records.push(
          build === undefined
            ? record({ ...base, probe: "build", missing: missingReason })
            : record({
                ...base,
                probe: "build",
                path: DEV_STARTUP_ARTIFACT_PATH,
                metrics: buildMetrics(build.profile),
              }),
        );
        // `eve start` on the build above, to /eve/v1/health (same metric as
        // the mock legs' start probe, on a fixed agent instead of a fixture).
        const start = lines?.find((line) => line.mode === "start" && line.run === run);
        records.push(
          start === undefined
            ? record({ ...base, probe: "start", missing: missingReason })
            : record({
                ...base,
                probe: "start",
                path: DEV_STARTUP_ARTIFACT_PATH,
                metrics: { "start.ready_ms": duration(start.wallMs) },
              }),
        );
      }
    }
  }

  if (packageProbe) {
    const lines = readJsonLines(devStartupDir && join(devStartupDir, PACKAGE_RESULTS_FILE));
    for (let run = 1; run <= packageProbe.runs; run += 1) {
      const base = {
        probe: "package",
        subject: PACKAGE_SUBJECT,
        subjectDigest: packageProbe.digest,
        world: "local",
        attempt: run,
        cold: true,
        runnerOs: meta?.runner_os,
      };
      const line = lines?.find((entry) => entry.mode === "package" && entry.run === run);
      records.push(
        line === undefined
          ? record({
              ...base,
              missing:
                meta === undefined
                  ? "job-missing"
                  : lines === undefined
                    ? "probe-missing"
                    : "run-missing",
            })
          : record({
              ...base,
              path: DEV_STARTUP_ARTIFACT_PATH,
              metrics: {
                "package.packed_bytes": amount(line.packedBytes, "missing-size"),
                "package.unpacked_bytes": amount(line.unpackedBytes, "missing-size"),
                "package.install_bytes": amount(line.installBytes, "missing-size"),
                "package.install_packages": amount(line.installPackages, "missing-count"),
                "package.install_ms": duration(line.installMs),
              },
            }),
      );
    }
  }
  if (initProbe) {
    const lines = readJsonLines(devStartupDir && join(devStartupDir, INIT_RESULTS_FILE));
    for (let run = 1; run <= initProbe.runs; run += 1) {
      const base = {
        probe: "init",
        subject: INIT_SUBJECT,
        subjectDigest: initProbe.digest,
        world: "local",
        attempt: run,
        cold: true,
        runnerOs: meta?.runner_os,
      };
      const line = lines?.find((entry) => entry.mode === "init" && entry.run === run);
      records.push(
        line === undefined
          ? record({
              ...base,
              missing:
                meta === undefined
                  ? "job-missing"
                  : lines === undefined
                    ? "probe-missing"
                    : "run-missing",
            })
          : record({
              ...base,
              path: DEV_STARTUP_ARTIFACT_PATH,
              metrics: {
                "init.download_ms": duration(line.downloadMs),
                "init.install_ms": duration(line.installMs),
                "init.created_ms": duration(line.createdMs),
                "init.prompt_visible_ms": duration(line.promptVisibleMs),
                "init.ready_ms": duration(line.readyMs),
              },
            }),
      );
    }
  }
  if (routesProbe) {
    const lines = readJsonLines(devStartupDir && join(devStartupDir, ROUTES_RESULTS_FILE));
    for (let run = 1; run <= routesProbe.runs; run += 1) {
      const base = {
        probe: "routes",
        subject: ROUTES_SUBJECT,
        subjectDigest: routesProbe.digest,
        world: "local",
        attempt: run,
        cold: true,
        runnerOs: meta?.runner_os,
      };
      const line = lines?.find((entry) => entry.mode === "routes" && entry.run === run);
      records.push(
        line === undefined
          ? record({
              ...base,
              missing:
                meta === undefined
                  ? "job-missing"
                  : lines === undefined
                    ? "probe-missing"
                    : "run-missing",
            })
          : record({
              ...base,
              path: DEV_STARTUP_ARTIFACT_PATH,
              metrics: Object.fromEntries(
                Object.entries(ROUTES_FIELDS).map(([field, metric]) => [
                  metric,
                  // null is a package without the override, not a failed measurement
                  line[field] === null
                    ? { status: "unavailable", reason: "not-supported" }
                    : amount(line[field], "missing-value"),
                ]),
              ),
            }),
      );
    }
  }
  return records;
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
    "build.total_ms": duration(profile.durationMs),
    "build.without_sandbox_prewarm_ms": duration(profile.durationMs - (prewarm?.durationMs ?? 0)),
    ...Object.fromEntries(
      profile.phases.map((phase) => [`build.phase_ms.${phase.name}`, duration(phase.durationMs)]),
    ),
  };
}

function duration(value) {
  return amount(value, "missing-duration");
}

function amount(value, reason) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { status: "measured", value }
    : { status: "unavailable", reason };
}

function readOptionalJson(path) {
  return path !== undefined && existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : undefined;
}

/** benchmark-startup.mjs prints one JSON object per line; only result lines carry `run`. */
function readJsonLines(path) {
  if (path === undefined || !existsSync(path)) return undefined;
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((line) => Number.isInteger(line.run));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [planPath, legsDir, devStartupDir, outPath] = process.argv.slice(2);
  if (outPath === undefined) {
    console.error(
      "Usage: node scripts/eval-benchmark/framework-records.mjs <plan.json> <legs-dir> <dev-startup-dir> <framework-records.jsonl>",
    );
    process.exit(1);
  }
  const githubRunId = process.env.GITHUB_RUN_ID;
  if (githubRunId === undefined)
    throw new Error("GITHUB_RUN_ID is required to key benchmark records.");
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const records = buildFrameworkRecords({
    plan,
    legs: readLegs(plan, legsDir),
    devStartupDir,
    githubRunId,
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? "1"),
  });
  writeFileSync(outPath, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  const missing = records.filter((record) => record.missing !== null).length;
  console.error(`Wrote ${records.length} framework records (${missing} missing) to ${outPath}.`);
}
