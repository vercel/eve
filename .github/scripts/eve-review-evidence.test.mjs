import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { evaluateReviewEvidence } from "./eve-review-evidence.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("./eve-review-evidence.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const DEPS = [
  { name: "nitro", range: "3.0.0" },
  { name: "rolldown", range: "1.0.0" },
];

const bundle = (pkg = {}, root = {}) => ({
  appLabel: "apps/fixtures/weather-agent",
  initInstall: null,
  nitroMetadata: { preset: "vercel" },
  publishedPackage:
    pkg === null
      ? null
      : {
          installedSizeBytes: 2_000_000,
          packageName: "eve",
          packedSizeBytes: 150_000,
          runtimeDependencies: DEPS,
          unpackedSizeBytes: 500_000,
          ...pkg,
        },
  uniqueFunctionBytes: 1_000_000,
  uniqueFunctionCount: 1,
  ...root,
});

const profile = (o = {}) => ({
  durationMs: 10_000,
  kind: "eve-build-profile",
  phases: [
    { durationMs: 3_000, name: "sandbox.prewarm" },
    { durationMs: 7_000, name: "nitro.build" },
  ],
  schemaVersion: 1,
  target: "vercel",
  ...o,
});

const check = (o = {}) =>
  evaluateReviewEvidence({
    baseBundle: bundle(),
    baseProfile: profile(),
    headBundle: bundle(),
    headProfile: profile(),
    ...o,
  });

test("each size limit is inclusive and savings in another metric cannot offset it", () => {
  const shrunk = check({
    headBundle: bundle(
      { installedSizeBytes: 1_999_000, packedSizeBytes: 149_900 },
      { uniqueFunctionBytes: 999_000 },
    ),
  });
  assert.equal(shrunk.eligible, true);
  assert.deepEqual(shrunk.smallPositiveDeltas, []);

  for (const [axis, below, at] of [
    ["packed", bundle({ packedSizeBytes: 150_511 }), bundle({ packedSizeBytes: 150_512 })],
    ["unpacked", bundle({ unpackedSizeBytes: 502_047 }), bundle({ unpackedSizeBytes: 502_048 })],
    [
      "installed",
      bundle({ installedSizeBytes: 2_002_047 }),
      bundle({ installedSizeBytes: 2_002_048 }),
    ],
    [
      "function",
      bundle({}, { uniqueFunctionBytes: 1_002_047 }),
      bundle({}, { uniqueFunctionBytes: 1_002_048 }),
    ],
  ]) {
    const ok = check({ headBundle: below });
    assert.equal(ok.eligible, true, `${axis} below`);
    assert.equal(ok.smallPositiveDeltas.length, 1);
    assert.match(ok.summary, /Small positive deltas recorded/);
    assert.equal(check({ headBundle: at }).eligible, false, `${axis} at tripwire`);
  }

  const nonOffset = bundle(
    { installedSizeBytes: 1_900_000, packedSizeBytes: 150_512, unpackedSizeBytes: 450_000 },
    { uniqueFunctionBytes: 900_000 },
  );
  assert.equal(check({ headBundle: nonOffset }).eligible, false);
});

test("runtime deps and existing sizeBudget failures withhold regardless of acknowledgement", () => {
  const extraDeps = [...DEPS, { name: "extra-dep", range: "1.0.0" }];
  const added = check({
    headBundle: bundle({ runtimeDependencies: extraDeps }, { sizeBudgetAcknowledged: true }),
  });
  assert.equal(added.eligible, false);
  assert.ok(added.reasons.some((r) => r.includes("new runtime dependency")));

  const bumped = bundle({ runtimeDependencies: [{ name: "nitro", range: "3.1.0" }] });
  assert.equal(check({ headBundle: bumped }).eligible, true);

  const initFail = check({
    baseBundle: bundle({}, { initInstall: { installedSizeBytes: 100_000 } }),
    headBundle: bundle(
      {},
      { initInstall: { installedSizeBytes: 120_000 }, sizeBudgetAcknowledged: true },
    ),
  });
  assert.equal(initFail.eligible, false);
  assert.ok(initFail.reasons.some((r) => r.includes("size-budget policy failed")));
});

test("build timing screen triggers only when BOTH >=10% and >=1000ms", () => {
  for (const [b, h, expected] of [
    [1_450.2, 2_450.2, false],
    [10_000, 11_000, false],
    [20_000, 22_000, false],
    [5_000, 6_000, false],
    [5_000, 5_999.9, true],
    [20_000, 21_999.9, true],
    [10_000, 10_999.9, true],
  ]) {
    const res = check({
      baseProfile: profile({ durationMs: b }),
      headProfile: profile({ durationMs: h }),
    });
    assert.equal(res.eligible, expected, `${b}->${h}`);
  }
});

test("missing, malformed, zero/negative, and incomparable inputs withhold without echoing untrusted text", () => {
  const missingPacked = bundle();
  delete missingPacked.publishedPackage.packedSizeBytes;
  const xss = "<script>alert(1)</script>";

  for (const overrides of [
    { baseBundle: undefined },
    { baseBundle: missingPacked },
    { baseBundle: bundle({}, { uniqueFunctionBytes: 0 }) },
    { baseBundle: bundle({ packageName: xss }) },
    { baseBundle: bundle({}, { appLabel: xss }) },
    { baseBundle: bundle({}, { nitroMetadata: { preset: "node-server" } }) },
    { baseBundle: bundle({}, { nitroMetadata: null }) },
    { headBundle: bundle({}, { nitroMetadata: null }) },
    {
      baseBundle: bundle({}, { nitroMetadata: null }),
      headBundle: bundle({}, { nitroMetadata: null }),
    },
    { baseBundle: bundle({ runtimeDependencies: [{ name: "nitro", range: "" }] }) },
    { headBundle: bundle({ runtimeDependencies: [{ name: "", range: "1" }] }) },
    { baseProfile: profile({ durationMs: 0 }) },
    { baseProfile: profile({ target: "local" }) },
    { baseProfile: profile({ phases: [{ durationMs: 10_000, name: "nitro.build" }] }) },
  ]) {
    const res = check(overrides);
    assert.equal(res.eligible, false);
    assert.equal(res.summary.includes(xss), false);
  }
});

test("CLI reads workflow env paths, writes GITHUB_OUTPUT and GITHUB_STEP_SUMMARY, and exits 0 on failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-review-evidence-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const files = {
    BASELINE_BUILD_PROFILE: join(dir, "bp.json"),
    BASELINE_REPORT_JSON: join(dir, "bb.json"),
    BUILD_PROFILE: join(dir, "hp.json"),
    HEAD_REPORT_JSON: join(dir, "hb.json"),
  };
  await Promise.all([
    writeFile(files.HEAD_REPORT_JSON, JSON.stringify(bundle({ packedSizeBytes: 150_200 }))),
    writeFile(files.BASELINE_REPORT_JSON, JSON.stringify(bundle())),
    writeFile(files.BUILD_PROFILE, JSON.stringify(profile())),
    writeFile(files.BASELINE_BUILD_PROFILE, JSON.stringify(profile())),
  ]);

  const run = async (extra) => {
    const [out, sum] = [join(dir, `${extra.tag}.out`), join(dir, `${extra.tag}.md`)];
    await execFileAsync(process.execPath, [scriptPath], {
      env: { ...process.env, ...files, ...extra.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum },
    });
    return { out: await readFile(out, "utf8"), sum: await readFile(sum, "utf8") };
  };

  const ok = await run({ env: {}, tag: "ok" });
  assert.equal(ok.out, "eligible=true\n");
  assert.match(ok.sum, /\*\*Eligible\*\*[\s\S]*\+200 B/);

  await writeFile(files.BUILD_PROFILE, "{broken");
  const fail = await run({ env: { BASELINE_REPORT_JSON: join(dir, "missing.json") }, tag: "fail" });
  assert.equal(fail.out, "eligible=false\n");
  assert.match(fail.sum, /\*\*Not eligible\*\*[\s\S]*Missing baseline bundle/);
});

test("REVIEW.md contract: exact first line and <6000 UTF-8 bytes", async () => {
  const content = await readFile(join(repoRoot, "REVIEW.md"), "utf8");
  assert.equal(content.split(/\r?\n/u, 1)[0], "# eve review policy v1");
  assert.ok(Buffer.byteLength(content, "utf8") < 6_000);
});
