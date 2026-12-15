import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createBuildProfileReport } from "../../scripts/build-profile-report.mjs";
import { createNitroBundleReportComparison } from "../../scripts/nitro-bundle-report-compare.mjs";

const APP_LABEL = "apps/fixtures/weather-agent";
const PKG_NAME = "eve";
const PREWARM_PHASE = "sandbox.prewarm";
const BUILD_TIME_MIN_MS = 1_000;
const BUILD_TIME_MIN_PCT = 10;
const SIZE_TRIPWIRES = [
  ["`eve` `packedSizeBytes`", 512, (b) => b.publishedPackage.packedSizeBytes],
  ["`eve` `unpackedSizeBytes`", 2_048, (b) => b.publishedPackage.unpackedSizeBytes],
  ["`eve` `installedSizeBytes`", 2_048, (b) => b.publishedPackage.installedSizeBytes],
  ["`weather-agent` `uniqueFunctionBytes`", 2_048, (b) => b.uniqueFunctionBytes],
];

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const signed = (value, unit, decimals = 0) =>
  `${value > 0 ? "+" : ""}${value.toFixed(decimals)}${unit}`;

function validateBundle(raw, label, reasons) {
  if (raw === undefined) {
    reasons.push(`Missing ${label} bundle report JSON.`);
    return false;
  }
  const pkg = raw?.publishedPackage;
  // The comparison helper substitutes zero for missing byte counts. Validate before comparing.
  const valid =
    raw?.appLabel === APP_LABEL &&
    raw.nitroMetadata?.preset === "vercel" &&
    positiveInteger(raw.uniqueFunctionCount) &&
    pkg?.packageName === PKG_NAME &&
    SIZE_TRIPWIRES.every(([, , read]) => positiveInteger(read(raw))) &&
    Array.isArray(pkg.runtimeDependencies) &&
    pkg.runtimeDependencies.every(
      (dep) =>
        typeof dep?.name === "string" &&
        dep.name.trim() &&
        typeof dep.range === "string" &&
        dep.range.trim(),
    );
  if (!valid) reasons.push(`Invalid or incomparable ${label} bundle report JSON.`);
  return valid;
}

function evaluateTiming(headProfile, baseProfile, reasons) {
  if (headProfile === undefined) reasons.push("Missing head build profile JSON.");
  if (baseProfile === undefined) reasons.push("Missing baseline build profile JSON.");
  if (headProfile === undefined || baseProfile === undefined) return null;
  let report;
  try {
    report = createBuildProfileReport({
      appLabel: "e2e/fixtures/agent-tools-sandbox",
      baselineProfile: baseProfile,
      currentProfile: headProfile,
      requiredCurrentPhases: [PREWARM_PHASE],
    });
  } catch {
    reasons.push("Invalid or incomparable head/baseline build profile JSON.");
    return null;
  }
  const head = report.current.profile;
  const base = report.baseline?.profile;
  if (
    head.target !== "vercel" ||
    !base?.phases.some((phase) => phase.name === PREWARM_PHASE) ||
    !positiveInteger(base.durationMs * 10) ||
    !positiveInteger(head.durationMs * 10)
  ) {
    reasons.push("Missing or incomparable build timings.");
    return null;
  }
  // Profiles record tenths of a millisecond. Subtracting floats can miss exactly +1,000 ms.
  const deltaMs = (head.durationMs * 10 - base.durationMs * 10) / 10;
  const pct = (deltaMs / base.durationMs) * 100;
  const line = `${base.durationMs.toFixed(1)} ms -> ${head.durationMs.toFixed(1)} ms (${signed(deltaMs, " ms", 1)}, ${signed(pct, "%", 1)}; screen >= ${BUILD_TIME_MIN_PCT}% and >= ${BUILD_TIME_MIN_MS} ms)`;
  if (deltaMs >= BUILD_TIME_MIN_MS && pct >= BUILD_TIME_MIN_PCT) {
    reasons.push(`Build timing screen triggered: ${line}.`);
  }
  return line;
}

export function evaluateReviewEvidence({ headBundle, baseBundle, headProfile, baseProfile }) {
  const reasons = [];
  const deltaLines = [];
  const smallPositiveDeltas = [];
  const headOk = validateBundle(headBundle, "head", reasons);
  const baseOk = validateBundle(baseBundle, "baseline", reasons);

  if (headOk && baseOk) {
    const comparison = createNitroBundleReportComparison(headBundle, baseBundle);
    for (const [label, threshold, read] of SIZE_TRIPWIRES) {
      const [baseline, current] = [read(baseBundle), read(headBundle)];
      const delta = current - baseline;
      const spec = `${baseline} B -> ${current} B (${signed(delta, " B")}, tripwire >= ${threshold} B)`;
      deltaLines.push(`  - ${label}: ${spec}`);
      if (delta >= threshold) reasons.push(`${label} grew: ${spec}.`);
      else if (delta > 0) smallPositiveDeltas.push({ delta, label });
    }
    if (comparison.package.runtimeDependenciesAdded.length > 0) {
      reasons.push("The published eve package adds a new runtime dependency.");
    }
    if (comparison.sizeBudget.failed) {
      reasons.push("Existing bundle size-budget policy failed, regardless of acknowledgement.");
    }
  }

  const timingLine = evaluateTiming(headProfile, baseProfile, reasons);
  const eligible = reasons.length === 0;
  const lines = [
    "## Automated Review Evidence",
    "",
    eligible
      ? "- Status: **Eligible** (positive evidence job will run if `analyze` succeeds)."
      : "- Status: **Not eligible** (positive evidence job will be skipped; human-reviewed CI is unchanged).",
  ];
  if (!eligible) lines.push("- Reasons:", ...reasons.map((r) => `  - ${r}`));
  if (deltaLines.length)
    lines.push("- Size deltas (exact unrounded bytes, independent tripwires):", ...deltaLines);
  if (smallPositiveDeltas.length) {
    lines.push(
      "- Small positive deltas recorded for reviewers (below tripwire; not an automatic approval):",
      ...smallPositiveDeltas.map((d) => `  - ${d.label}: +${d.delta} B`),
    );
  }
  if (timingLine) {
    lines.push(
      `- Build timing screen (\`${PREWARM_PHASE}\` included; noisy-runner screen, not a runtime benchmark): ${timingLine}.`,
    );
  }
  return { eligible, reasons, smallPositiveDeltas, summary: `${lines.join("\n")}\n` };
}

async function loadJson(filePath) {
  if (!filePath) return undefined;
  try {
    return JSON.parse(await readFile(resolve(filePath), "utf8"));
  } catch (error) {
    return error?.code === "ENOENT" ? undefined : null;
  }
}

async function runFromEnv(env = process.env) {
  const keys = [
    "HEAD_REPORT_JSON",
    "BASELINE_REPORT_JSON",
    "BUILD_PROFILE",
    "BASELINE_BUILD_PROFILE",
  ];
  const [headBundle, baseBundle, headProfile, baseProfile] = await Promise.all(
    keys.map((k) => loadJson(env[k])),
  );
  const result = evaluateReviewEvidence({ baseBundle, baseProfile, headBundle, headProfile });
  if (env.GITHUB_OUTPUT)
    await appendFile(env.GITHUB_OUTPUT, `eligible=${result.eligible}\n`, "utf8");
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, `\n${result.summary}`, "utf8");
  else process.stdout.write(result.summary);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await runFromEnv();
}
