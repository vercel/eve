import { resolve } from "node:path";
import { isMainModule } from "./lib/cli.mjs";
import { readJson, writeOutputFile } from "./lib/files.mjs";
import { renderMarkdownTable as markdownTable } from "./lib/format.mjs";
import { parseFlags } from "./lib/cli.mjs";
import { emitReport, enumValue } from "./lib/reports.mjs";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readDuration(value, label) {
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${label} must be a non-negative finite number.`);
  return value;
}

export function readBuildProfile(value, sourceLabel) {
  if (!isRecord(value)) throw new Error(`${sourceLabel} must be a JSON object.`);
  if (value.kind !== "eve-build-profile")
    throw new Error(`${sourceLabel} must have kind "eve-build-profile".`);
  if (value.schemaVersion !== 1) {
    throw new Error(
      `${sourceLabel} must use schema version 1, received ${String(value.schemaVersion)}.`,
    );
  }
  if (!["local", "vercel"].includes(value.target))
    throw new Error(`${sourceLabel} must have target "local" or "vercel".`);
  if (!Array.isArray(value.phases)) throw new Error(`${sourceLabel}.phases must be an array.`);

  const phaseNames = new Set();
  const phases = value.phases.map((phase, index) => {
    const path = `${sourceLabel}.phases[${index}]`;
    if (!isRecord(phase) || typeof phase.name !== "string" || !phase.name.length) {
      throw new Error(`${path}.name must be a non-empty string.`);
    }
    if (phaseNames.has(phase.name))
      throw new Error(`${sourceLabel}.phases must not contain duplicate phase names.`);
    phaseNames.add(phase.name);
    return { durationMs: readDuration(phase.durationMs, `${path}.durationMs`), name: phase.name };
  });
  return {
    durationMs: readDuration(value.durationMs, `${sourceLabel}.durationMs`),
    phases,
    target: value.target,
  };
}

function formatDuration(ms) {
  return ms < 1_000 ? `${ms.toFixed(1)} ms` : `${(ms / 1_000).toFixed(2)} s`;
}

function code(value) {
  return `\`${String(value).replaceAll("`", "\\`")}\``;
}

function compareProfiles(current, baseline) {
  const durations = (profile) =>
    new Map(profile.phases.map(({ name, durationMs }) => [name, durationMs]));
  const before = durations(baseline);
  const after = durations(current);
  const names = new Set([...after.keys(), ...before.keys()]);
  return {
    durationMs: {
      baseline: baseline.durationMs,
      current: current.durationMs,
      delta: current.durationMs - baseline.durationMs,
    },
    phases: Array.from(names, (name) => ({
      baselineDurationMs: before.get(name) ?? null,
      currentDurationMs: after.get(name) ?? null,
      deltaMs: before.has(name) && after.has(name) ? after.get(name) - before.get(name) : null,
      name,
    })),
  };
}

/** Creates a stable, CI-oriented view of one or two `eve build --profile` files. */
export function createBuildProfileReport(input) {
  const current = readBuildProfile(input.currentProfile, "Current build profile");
  const baseline =
    input.baselineProfile == null
      ? null
      : readBuildProfile(input.baselineProfile, "Baseline build profile");
  if (baseline && baseline.target !== current.target) {
    throw new Error(
      `Build profile targets must match: baseline is "${baseline.target}" and current is "${current.target}".`,
    );
  }
  const phaseNames = new Set(current.phases.map(({ name }) => name));
  for (const name of input.requiredCurrentPhases ?? []) {
    if (!phaseNames.has(name))
      throw new Error(`Current build profile is missing required phase "${name}".`);
  }
  const sandboxPrewarm = input.sandboxPrewarm ?? "included";
  if (!["included", "skipped"].includes(sandboxPrewarm))
    throw new Error('sandboxPrewarm must be "included" or "skipped".');
  return {
    appLabel: input.appLabel,
    baseline: baseline && { label: input.baselineLabel ?? "baseline", profile: baseline },
    comparison: baseline && compareProfiles(current, baseline),
    current: { label: input.currentLabel ?? "current", profile: current },
    kind: "eve-build-profile-report",
    sandboxPrewarm,
    schemaVersion: 1,
  };
}

/** Renders one compact timing report for a GitHub job summary or pull request comment. */
export function renderBuildProfileReportMarkdown(report) {
  const current = report.current.profile;
  const lines = [
    `## Build Timing: ${code(report.appLabel)}`,
    "",
    "This is an informational timing measurement inside `eve build`, from preflight through publication. Output-size measurement and profile writing are excluded.",
    "",
    report.sandboxPrewarm === "skipped"
      ? "**Benchmark mode:** Vercel bundling with sandbox template prewarm skipped. It is intentionally reproducible for Bundle Analysis, but not the full wall-clock time of a deployable Vercel build."
      : "**Build mode:** deployable Vercel build with sandbox template prewarm included.",
    "",
  ];
  let title = "Detailed phase timings";
  let table;
  if (report.comparison === null || report.baseline === null) {
    lines.push(
      `- Current build pipeline: **${formatDuration(current.durationMs)}** (target: \`${current.target}\`).`,
      "- No baseline build profile was supplied, so this report shows the current phases only.",
    );
    table = markdownTable(
      ["Phase", "Duration"],
      current.phases.map(({ name, durationMs }) => [code(name), formatDuration(durationMs)]),
      1,
    );
  } else {
    const { durationMs, phases } = report.comparison;
    const signed = (ms) => `${ms === 0 ? "" : ms > 0 ? "+" : "-"}${formatDuration(Math.abs(ms))}`;
    const label = code(report.baseline.label);
    lines.push(
      `- Build pipeline: ${formatDuration(durationMs.baseline)} -> **${formatDuration(durationMs.current)}** (${signed(durationMs.delta)}) vs ${label}.`,
      "- Timing is informational: shared GitHub runners are too variable for a hard timing budget.",
    );
    title += ` vs ${label}`;
    table = markdownTable(
      ["Phase", "Baseline", "Current", "Delta"],
      phases.map(({ name, baselineDurationMs, currentDurationMs, deltaMs }) => [
        code(name),
        baselineDurationMs === null ? "—" : formatDuration(baselineDurationMs),
        currentDurationMs === null ? "—" : formatDuration(currentDurationMs),
        deltaMs === null ? "—" : signed(deltaMs),
      ]),
      1,
    );
  }
  return [
    ...lines,
    "",
    "<details>",
    `<summary>${title}</summary>`,
    "",
    ...table,
    "",
    "</details>",
  ].join("\n");
}

/** Renders one deployable-build duration for an E2E job log. */
export function renderBuildProfileTimingLog(report) {
  const mode = report.sandboxPrewarm === "skipped" ? "skipped" : "included";
  return `eve build (${report.appLabel}): ${formatDuration(report.current.profile.durationMs)} (sandbox template prewarm ${mode}).`;
}

if (isMainModule(import.meta.url)) {
  const args = parseFlags(
    "build-profile-report.mjs --profile <path> [options]",
    [
      ["--profile <path>", "Current eve build profile JSON"],
      ["--app-label <label>", "Application label shown in the report"],
      ["--baseline-profile <path>", "Optional baseline eve build profile JSON"],
      ["--baseline-label <label>", "Display label for the baseline profile"],
      ["--current-label <label>", "Display label for the current profile"],
      [
        "--sandbox-prewarm <mode>",
        "Whether prewarm was included or skipped (default: included)",
        enumValue("included", "skipped"),
      ],
      [
        "--output-format <format>",
        "Render markdown or a one-line build-time log (default: markdown)",
        enumValue("build-time", "markdown"),
      ],
      [
        "--require-phase <name>",
        "Require a phase in the current profile; repeatable",
        (value, _flag, phases = []) => {
          phases.push(value);
          return phases;
        },
      ],
      ["--output-json <path>", "Write the JSON report to this file"],
      ["--output-markdown <path>", "Write the Markdown report to this file"],
    ],
    ["--profile"],
  );
  const report = createBuildProfileReport({
    ...args,
    appLabel: args.appLabel ?? "eve application",
    requiredCurrentPhases: args.requirePhase,
    currentProfile: await readJson(resolve(args.profile)),
    baselineProfile:
      args.baselineProfile === undefined ? null : await readJson(resolve(args.baselineProfile)),
  });
  const render =
    args.outputFormat === "build-time"
      ? renderBuildProfileTimingLog
      : renderBuildProfileReportMarkdown;
  await emitReport(report, `${render(report)}\n`, args, { write: writeOutputFile });
}
