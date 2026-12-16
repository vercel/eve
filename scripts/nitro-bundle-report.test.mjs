import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  collectNitroBundleReport,
  compareNitroBundleReports,
  renderNitroBundleReportMarkdown,
} from "./nitro-bundle-report.mjs";

const execFileAsync = promisify(execFile);
const reportScript = fileURLToPath(new URL("./nitro-bundle-report.mjs", import.meta.url));
const budgetScript = fileURLToPath(new URL("./nitro-bundle-report-budget.mjs", import.meta.url));

function makeReport(overrides = {}) {
  return {
    appLabel: "weather-agent",
    appRoot: "/tmp/weather-agent",
    configRouteCount: 2,
    functionAliasCount: 2,
    functions: [
      {
        aliases: [
          { path: "__nitro.func", route: "/__nitro" },
          { path: "index.func", route: "/" },
        ],
        fileCount: 3,
        functionFilesBytes: 400_000,
        handler: "index.mjs",
        internalRoutes: ["/__nitro"],
        publicRoutes: ["/"],
        relativePath: "functions/__nitro.func",
        runtime: "nodejs22.x",
        topBundledFiles: [{ bytes: 400_000, path: "index.mjs" }],
        topTracedPackages: [{ bytes: 600_000, fileCount: 2, name: "@vercel/sdk" }],
        totalBytes: 1_000_000,
        tracedDependencyBytes: 600_000,
        vcConfig: { handler: "index.mjs", runtime: "nodejs22.x" },
      },
    ],
    generatedAt: "2026-12-11T00:00:00.000Z",
    initInstall: null,
    internalRouteCount: 1,
    nitroMetadata: {
      date: "2026-12-11T00:00:00.000Z",
      frameworkName: "nitro",
      frameworkVersion: "3.0.0",
      preset: "vercel",
      serverEntry: "index.mjs",
    },
    outputDirectory: "/tmp/weather-agent/.vercel/output",
    publishedPackage: null,
    publicRouteCount: 1,
    staticAssetBytes: 512,
    staticAssetCount: 1,
    uniqueFunctionBytes: 1_000_000,
    uniqueFunctionCount: 1,
    ...overrides,
  };
}

function makePublishedPackage(overrides = {}) {
  return {
    distBytes: 120_000,
    distFileCount: 10,
    installedFileCount: 50,
    installedPackageCount: 4,
    installedSizeBytes: 2_000_000,
    name: "eve",
    packageLabel: "eve",
    packageRoot: "/tmp/packages/eve",
    packedFileCount: 20,
    packedSizeBytes: 150_000,
    runtimeDependencies: [
      { name: "nitro", optional: false, range: "3.0.0" },
      { name: "rolldown", optional: false, range: "1.0.0" },
    ],
    topInstalledPackages: [{ bytes: 1_500_000, fileCount: 30, name: "nitro" }],
    topPackedFiles: [{ bytes: 100_000, path: "dist/index.mjs" }],
    transitivePackageBytes: 1_800_000,
    unpackedSizeBytes: 500_000,
    version: "1.2.0",
    ...overrides,
  };
}

test("collectNitroBundleReport deduplicates symlinked function aliases, splits traced packages, and skips internal symlinks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nitro-report-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const outDir = join(root, ".vercel", "output");
  const nitroFunc = join(outDir, "functions", "__nitro.func");
  const apiFunc = join(outDir, "functions", "api", "health.func");
  await mkdir(join(nitroFunc, "node_modules", "@scope", "pkg"), { recursive: true });
  await mkdir(join(nitroFunc, "node_modules", "undici"), { recursive: true });
  await mkdir(apiFunc, { recursive: true });
  await mkdir(join(outDir, "static"), { recursive: true });

  await writeFile(
    join(outDir, "config.json"),
    JSON.stringify({ routes: [{ src: "/(.*)" }, { src: "/api/health" }] }),
  );
  await writeFile(
    join(outDir, "nitro.json"),
    JSON.stringify({
      date: "2026-12-11T00:00:00.000Z",
      framework: { name: "nitro", version: "3.0.0" },
      preset: "vercel",
      serverEntry: "index.mjs",
    }),
  );

  // Main shared function + symlinked public route alias pointing to it.
  const vcConfig = JSON.stringify({ handler: "index.mjs", runtime: "nodejs22.x" });
  await writeFile(join(nitroFunc, ".vc-config.json"), vcConfig);
  await writeFile(join(nitroFunc, "index.mjs"), "x".repeat(2000));
  await writeFile(join(nitroFunc, "node_modules", "@scope", "pkg", "index.js"), "a".repeat(3000));
  await writeFile(join(nitroFunc, "node_modules", "undici", "index.js"), "b".repeat(1000));
  await symlink(join(nitroFunc, "index.mjs"), join(nitroFunc, "dup-link.mjs"));
  await symlink("__nitro.func", join(outDir, "functions", "index.func"));

  // Smaller distinct function.
  await writeFile(join(apiFunc, ".vc-config.json"), vcConfig);
  await writeFile(join(apiFunc, "index.mjs"), "h".repeat(100));

  // Static asset.
  await writeFile(join(outDir, "static", "favicon.ico"), "ico".repeat(50));

  const report = await collectNitroBundleReport({ appLabel: "sample-app", appRoot: root });

  assert.equal(report.appLabel, "sample-app");
  assert.equal(report.configRouteCount, 2);
  assert.equal(report.uniqueFunctionCount, 2);
  assert.equal(report.functionAliasCount, 3);
  assert.equal(report.publicRouteCount, 2);
  assert.equal(report.internalRouteCount, 1);
  assert.equal(report.staticAssetCount, 1);
  assert.equal(report.staticAssetBytes, 150);

  // Functions are sorted descending by totalBytes.
  const [primary, secondary] = report.functions;
  assert.equal(primary.relativePath, "functions/__nitro.func");
  assert.deepEqual(primary.publicRoutes, ["/"]);
  assert.deepEqual(primary.internalRoutes, ["/__nitro"]);
  assert.equal(primary.tracedDependencyBytes, 4000);
  // functionFilesBytes includes index.mjs (2000) + .vc-config.json, excluding dup-link.mjs symlink.
  assert.equal(primary.functionFilesBytes, 2000 + Buffer.byteLength(vcConfig));
  assert.equal(primary.totalBytes, primary.functionFilesBytes + primary.tracedDependencyBytes);
  assert.deepEqual(
    primary.topTracedPackages.map((pkg) => [pkg.name, pkg.bytes]),
    [
      ["@scope/pkg", 3000],
      ["undici", 1000],
    ],
  );
  assert.equal(secondary.relativePath, "functions/api/health.func");
  assert.deepEqual(secondary.publicRoutes, ["/api/health"]);
  assert.equal(report.uniqueFunctionBytes, primary.totalBytes + secondary.totalBytes);
});

test("collectNitroBundleReport throws an actionable error when functions output is missing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nitro-report-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await assert.rejects(
    collectNitroBundleReport({ appRoot: root }),
    /Missing functions output at .*Build the app in Vercel mode first\./u,
  );
});

test("compareNitroBundleReports enforces exact 10% size budget, zero-baseline growth, and runtime dependency additions", () => {
  const baseline = makeReport({
    uniqueFunctionBytes: 1_000_000,
    publishedPackage: makePublishedPackage({ installedSizeBytes: 2_000_000 }),
    initInstall: {
      installedFileCount: 10,
      installedPackageCount: 2,
      installedSizeBytes: 500_000,
      transitivePackageBytes: 400_000,
      unclassifiedInstalledPackageCount: 0,
    },
  });

  // Exactly +10.0% is within budget (`increaseRatio > 0.1` is strictly greater).
  const atLimit = compareNitroBundleReports(
    makeReport({
      uniqueFunctionBytes: 1_100_000,
      publishedPackage: makePublishedPackage({ installedSizeBytes: 2_200_000 }),
      initInstall: {
        installedFileCount: 10,
        installedPackageCount: 2,
        installedSizeBytes: 550_000,
        transitivePackageBytes: 440_000,
        unclassifiedInstalledPackageCount: 0,
      },
    }),
    baseline,
    { baselineLabel: "main" },
  );
  assert.equal(atLimit.baselineLabel, "main");
  assert.equal(atLimit.sizeBudget.failed, false);
  assert.equal(atLimit.sizeBudget.thresholdRatio, 0.1);
  assert.equal(atLimit.sizeBudget.checks.length, 3);
  assert.ok(atLimit.sizeBudget.checks.every((check) => !check.failed));

  // +10.1% on function bytes plus a new runtime dependency both fail the budget.
  const overLimit = compareNitroBundleReports(
    makeReport({
      uniqueFunctionBytes: 1_101_000,
      publishedPackage: makePublishedPackage({
        installedSizeBytes: 1_900_000,
        runtimeDependencies: [
          { name: "nitro", optional: false, range: "3.0.0" },
          { name: "rolldown", optional: false, range: "1.0.0" },
          { name: "undici", optional: false, range: "7.0.0" },
        ],
      }),
    }),
    baseline,
  );
  assert.equal(overLimit.sizeBudget.failed, true);
  const fnCheck = overLimit.sizeBudget.checks.find((check) => check.area === "Runtime");
  assert.equal(fnCheck.failed, true);
  assert.ok(Math.abs(fnCheck.increaseRatio - 0.101) < 1e-12);
  const pkgCheck = overLimit.sizeBudget.checks.find(
    (check) => check.area === "Package" && check.kind === "size",
  );
  assert.equal(pkgCheck.failed, false);
  assert.equal(pkgCheck.increaseRatio, 0);
  const depCheck = overLimit.sizeBudget.checks.find((check) => check.kind === "runtime-dependency");
  assert.equal(depCheck.failed, true);
  assert.equal(depCheck.dependency, "undici@7.0.0");

  // Growth from a zero baseline yields Infinity ratio and fails the budget.
  const fromZero = compareNitroBundleReports(
    makeReport({ uniqueFunctionBytes: 500 }),
    makeReport({ uniqueFunctionBytes: 0 }),
  );
  assert.equal(fromZero.sizeBudget.failed, true);
  assert.equal(fromZero.sizeBudget.checks[0].increaseRatio, Number.POSITIVE_INFINITY);
});

test("renderNitroBundleReportMarkdown formats byte scales, comparison budgets, acknowledgements, and empty outputs", () => {
  const empty = renderNitroBundleReportMarkdown(
    makeReport({ functions: [], uniqueFunctionBytes: 0, uniqueFunctionCount: 0 }),
  );
  assert.match(empty, /No functions were found in the Vercel output\./u);

  const current = makeReport({ uniqueFunctionBytes: 1_200_000 });
  const baseline = makeReport({ uniqueFunctionBytes: 1_000_000 });
  const comparison = compareNitroBundleReports(current, baseline, { baselineLabel: "main" });

  const unacked = renderNitroBundleReportMarkdown({
    ...current,
    comparison,
    sizeBudgetAcknowledged: false,
  });
  assert.match(unacked, /## Bundle \+ Package Summary: `weather-agent`/u);
  assert.match(unacked, /\+200\.0 kB ⚠️/u);
  assert.match(unacked, /1\.00 MB/u);
  assert.match(unacked, /1\.20 MB/u);
  assert.match(unacked, /acknowledge-bundle-warning/u);

  const acked = renderNitroBundleReportMarkdown({
    ...current,
    comparison,
    sizeBudgetAcknowledged: true,
  });
  assert.match(acked, /acknowledged/iu);

  // Zero-baseline growth formats ratio as "new" rather than "Infinity%".
  const newGrowth = renderNitroBundleReportMarkdown({
    ...makeReport({ uniqueFunctionBytes: 500 }),
    comparison: compareNitroBundleReports(
      makeReport({ uniqueFunctionBytes: 500 }),
      makeReport({ uniqueFunctionBytes: 0 }),
    ),
  });
  assert.match(newGrowth, /500 B/u);
  assert.doesNotMatch(newGrowth, /Infinity/u);
});

test("nitro-bundle-report CLI advertises --skip-prepack, compares JSON inputs, and budget CLI enforces exit codes", async (t) => {
  // .github/workflows/bundle-analysis.yml greps `--help` for `--skip-prepack`.
  const help = await execFileAsync(process.execPath, [reportScript, "--help"]);
  assert.match(help.stdout, /--skip-prepack/u);

  const dir = await mkdtemp(join(tmpdir(), "nitro-cli-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const baselinePath = join(dir, "baseline.json");
  const currentPath = join(dir, "current.json");
  const outJsonPath = join(dir, "report.json");
  const outMdPath = join(dir, "report.md");

  await writeFile(baselinePath, JSON.stringify(makeReport({ uniqueFunctionBytes: 1_000_000 })));
  await writeFile(currentPath, JSON.stringify(makeReport({ uniqueFunctionBytes: 1_250_000 })));

  await execFileAsync(process.execPath, [
    reportScript,
    "--input-json",
    currentPath,
    "--baseline-json",
    baselinePath,
    "--baseline-label",
    "main",
    "--output-json",
    outJsonPath,
    "--output-markdown",
    outMdPath,
  ]);

  const saved = JSON.parse(await readFile(outJsonPath, "utf8"));
  assert.equal(saved.comparison.sizeBudget.failed, true);
  assert.match(await readFile(outMdPath, "utf8"), /\+250\.0 kB ⚠️/u);

  // Mutually exclusive --app and --input-json fail fast.
  await assert.rejects(
    execFileAsync(process.execPath, [reportScript, "--app", dir, "--input-json", currentPath]),
    /mutually exclusive/u,
  );

  // Budget CLI exits 1 on unacknowledged failure, 0 when --acknowledged is passed.
  await assert.rejects(
    execFileAsync(process.execPath, [budgetScript, "--report-json", outJsonPath]),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Bundle warning policy exceeded/u);
      assert.match(error.stderr, /25\.0%/u);
      return true;
    },
  );

  const acked = await execFileAsync(process.execPath, [
    budgetScript,
    "--report-json",
    outJsonPath,
    "--acknowledged",
  ]);
  assert.match(acked.stdout, /acknowledge-bundle-warning label is present/u);

  // Passing comparison exits 0 cleanly.
  const okPath = join(dir, "ok.json");
  await writeFile(
    okPath,
    JSON.stringify({
      ...makeReport({ uniqueFunctionBytes: 1_050_000 }),
      comparison: compareNitroBundleReports(
        makeReport({ uniqueFunctionBytes: 1_050_000 }),
        makeReport({ uniqueFunctionBytes: 1_000_000 }),
      ),
    }),
  );
  const ok = await execFileAsync(process.execPath, [budgetScript, "--report-json", okPath]);
  assert.match(ok.stdout, /Bundle warning policy passed\./u);

  // Missing comparison exits 0 and skips cleanly.
  const noCmp = await execFileAsync(process.execPath, [budgetScript, "--report-json", currentPath]);
  assert.match(noCmp.stdout, /No baseline comparison is available/u);
});
