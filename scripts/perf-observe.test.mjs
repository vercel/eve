import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  aggregateCpuProfile,
  buildProfileSubprocessArgs,
  compareProfiles,
  isEveProfileLocation,
  loadEveModules,
  normalizeProfileUrl,
  parseCliArgs,
  renderCompareMarkdown,
  renderObserveMarkdown,
  summarizeDurations,
} from "./perf-observe.mjs";

test("normalizeProfileUrl maps worktree dist, src, scripts, and native frames canonically", () => {
  assert.equal(
    normalizeProfileUrl(
      "file:///tmp/eve-perf-base/packages/eve/dist/src/definitions/memo-version.js",
      "/drive/eve-prod-stress",
    ),
    "eve/definitions/memo-version.js",
  );
  assert.equal(
    normalizeProfileUrl(
      "file:///drive/eve-prod-stress/packages/eve/src/definitions/cached-slot.ts",
      "/drive/eve-prod-stress",
    ),
    "eve/definitions/cached-slot.ts",
  );
  assert.equal(
    normalizeProfileUrl(
      "file:///drive/eve-prod-stress/scripts/perf-observe.mjs",
      "/drive/eve-prod-stress",
    ),
    "scripts/perf-observe.mjs",
  );
  assert.equal(normalizeProfileUrl("", "/drive/eve-prod-stress"), "(native)");
  assert.equal(isEveProfileLocation("eve/definitions/memo-version.js"), true);
  assert.equal(isEveProfileLocation("eve/vendor/zod.js"), false);
  assert.equal(isEveProfileLocation("eve/evals/mock-model.js"), false);
  assert.equal(isEveProfileLocation("scripts/perf-observe.mjs"), false);
});

test("aggregateCpuProfile computes exact selfMs and non-duplicated recursive totalMs", () => {
  const profile = {
    nodes: [
      {
        callFrame: { functionName: "(root)", lineNumber: -1, url: "" },
        children: [2, 5, 6],
        id: 1,
      },
      {
        callFrame: {
          functionName: "resolveStep",
          lineNumber: 764,
          url: "file:///repo/packages/eve/dist/src/definitions/harness/stack.js",
        },
        children: [3],
        id: 2,
      },
      {
        callFrame: {
          functionName: "canonicalJson",
          lineNumber: 10,
          url: "file:///repo/packages/eve/dist/src/definitions/memo-version.js",
        },
        children: [4],
        id: 3,
      },
      {
        // Recursive call to canonicalJson at the exact same call frame.
        callFrame: {
          functionName: "canonicalJson",
          lineNumber: 10,
          url: "file:///repo/packages/eve/dist/src/definitions/memo-version.js",
        },
        children: [],
        id: 4,
      },
      { callFrame: { functionName: "(idle)", lineNumber: -1, url: "" }, children: [], id: 5 },
      {
        callFrame: { functionName: "(garbage collector)", lineNumber: -1, url: "" },
        children: [],
        id: 6,
      },
    ],
    samples: [4, 3, 2, 5, 6],
    timeDeltas: [4_000, 2_000, 1_000, 10_000, 3_000],
  };

  const result = aggregateCpuProfile(profile, { repoRoot: "/repo" });

  assert.equal(result.totalSampledMs, 20);
  assert.equal(result.idleMs, 10);
  assert.equal(result.activeMs, 10);
  assert.equal(result.gcMs, 3);
  assert.equal(result.topEveFunctions.length, 2);

  const canonical = result.topEveFunctions[0];
  assert.equal(canonical.functionName, "canonicalJson");
  assert.equal(canonical.location, "eve/definitions/memo-version.js:11");
  assert.equal(canonical.selfMs, 6);
  // Recursive stack sample (node 4 -> node 3) must count 4 ms once in totalMs, not 8 ms.
  assert.equal(canonical.totalMs, 6);
  assert.equal(canonical.selfPct, 60);

  const resolve = result.topEveFunctions[1];
  assert.equal(resolve.functionName, "resolveStep");
  assert.equal(resolve.selfMs, 1);
  assert.equal(resolve.totalMs, 7);
});

test("compareProfiles ranks V8 self-time regressions and improvements and renders Markdown", () => {
  const baseReport = {
    metadata: {
      iterations: 3,
      label: "origin/main",
      nodeVersion: "v26.0.0",
      samplingIntervalUs: 200,
      sha: "base123",
      warmup: 1,
    },
    workloads: {
      "dynamic-catalog-scale": {
        cpu: {
          activeMs: 200,
          functions: [
            {
              functionName: "digestOf",
              isEve: true,
              key: "digestOf @ eve/definitions/memo-version.js:21",
              location: "eve/definitions/memo-version.js:21",
              selfMs: 120,
              totalMs: 140,
            },
            {
              functionName: "finalizeToolTable",
              isEve: true,
              key: "finalizeToolTable @ eve/definitions/harness/catalog.js:90",
              location: "eve/definitions/harness/catalog.js:90",
              selfMs: 60,
              totalMs: 80,
            },
          ],
        },
        heap: { deltaKB: 4_000, peakDeltaKB: 8_000 },
        phases: {
          call: { medianMs: 10 },
          instructions: { medianMs: 30 },
          model: { medianMs: 4 },
          request: { medianMs: 8 },
          selectTools: { medianMs: 90 },
          turnContext: { medianMs: 3 },
        },
        total: { maxMs: 170, meanMs: 150, medianMs: 145, minMs: 140, p95Ms: 168 },
        turnsPerIteration: 9,
      },
    },
  };

  const headReport = {
    metadata: {
      iterations: 3,
      label: "HEAD",
      nodeVersion: "v26.0.0",
      samplingIntervalUs: 200,
      sha: "head456",
      warmup: 1,
    },
    workloads: {
      "dynamic-catalog-scale": {
        cpu: {
          activeMs: 160,
          functions: [
            {
              functionName: "digestOf",
              isEve: true,
              key: "digestOf @ eve/definitions/memo-version.js:21",
              location: "eve/definitions/memo-version.js:21",
              selfMs: 45,
              totalMs: 55,
            },
            {
              functionName: "finalizeToolTable",
              isEve: true,
              key: "finalizeToolTable @ eve/definitions/harness/catalog.js:90",
              location: "eve/definitions/harness/catalog.js:90",
              selfMs: 95,
              totalMs: 110,
            },
          ],
        },
        heap: { deltaKB: 3_200, peakDeltaKB: 6_500 },
        phases: {
          call: { medianMs: 10 },
          instructions: { medianMs: 22 },
          model: { medianMs: 4 },
          request: { medianMs: 7 },
          selectTools: { medianMs: 65 },
          turnContext: { medianMs: 3 },
        },
        total: { maxMs: 130, meanMs: 115, medianMs: 112, minMs: 105, p95Ms: 128 },
        turnsPerIteration: 9,
      },
    },
  };

  const diff = compareProfiles(baseReport, headReport);
  assert.equal(diff.workloads["dynamic-catalog-scale"].deltaMs, -33);
  assert.equal(diff.topRegressions.length, 1);
  assert.equal(diff.topRegressions[0].functionName, "finalizeToolTable");
  assert.equal(diff.topRegressions[0].deltaMs, 35);
  assert.equal(diff.topImprovements.length, 1);
  assert.equal(diff.topImprovements[0].functionName, "digestOf");
  assert.equal(diff.topImprovements[0].deltaMs, -75);

  const observeMd = renderObserveMarkdown(baseReport);
  assert.match(observeMd, /## V8 Performance Observatory/);
  assert.match(observeMd, /\| 1 \| `digestOf` \| `eve\/definitions\/memo-version\.js:21` \|/);

  const compareMd = renderCompareMarkdown(diff);
  assert.match(compareMd, /V8 Performance Observatory Diff \(`origin\/main` → `HEAD`\)/);
  assert.match(compareMd, /\+35\.00 ms \| `finalizeToolTable`/);
  assert.match(compareMd, /-75\.00 ms \| `digestOf`/);
});

test("summarizeDurations and parseCliArgs validate inputs", () => {
  const summary = summarizeDurations([30, 10, 20, 40]);
  assert.equal(summary.minMs, 10);
  assert.equal(summary.medianMs, 25);
  assert.equal(summary.maxMs, 40);

  const parsed = parseCliArgs([
    "--workload",
    "dynamic-catalog-scale,memory-and-harness",
    "--iterations",
    "5",
    "--json",
    "out.json",
  ]);
  assert.deepEqual(parsed.workloads, ["dynamic-catalog-scale", "memory-and-harness"]);
  assert.equal(parsed.iterations, 5);
  assert.equal(parsed.json, "out.json");

  assert.throws(() => parseCliArgs(["--workload", "nonexistent"]), /Unknown workload/);
  assert.throws(() => parseCliArgs(["--compare", "only-one.json"]), /--compare requires/);
});

test("buildProfileSubprocessArgs forwards and resolves relative --eve-root when supplied", () => {
  const options = parseCliArgs([
    "--workload",
    "memory-and-harness",
    "--iterations",
    "2",
    "--warmup",
    "0",
    "--eve-root",
    "dist/src",
  ]);
  const withCustom = buildProfileSubprocessArgs("/repo/scripts/perf-observe.mjs", options, {
    eveRoot: options.eveRoot,
    jsonPath: "/tmp/head.json",
    label: "HEAD",
  });
  assert.deepEqual(withCustom, [
    "/repo/scripts/perf-observe.mjs",
    "--iterations",
    "2",
    "--warmup",
    "0",
    "--sampling-interval",
    "200",
    "--workload",
    "memory-and-harness",
    "--eve-root",
    resolve("dist/src"),
    "--label",
    "HEAD",
    "--json",
    "/tmp/head.json",
  ]);

  const withoutCustom = buildProfileSubprocessArgs("/repo/scripts/perf-observe.mjs", options, {
    eveRoot: undefined,
    jsonPath: "/tmp/head.json",
    label: "HEAD",
  });
  assert.equal(withoutCustom.includes("--eve-root"), false);
});

test("loadEveModules supports both runtime-stack and legacy compiler/stack layouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-perf-observe-loader-"));
  const writeStub = async (relPath, content) => {
    const fullPath = join(root, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  };
  const writeShared = async (prefix) => {
    await writeStub(`${prefix}/node_modules/zod/index.js`, "export const z = 'z';\n");
    await writeStub(
      `${prefix}/dist/src/embed/core-session.js`,
      "export const createCoreSession = 'cs'; export const memory = 'm';\n",
    );
    await writeStub(
      `${prefix}/dist/src/embed/core-agent.js`,
      "export const createCoreAgent = 'ca'; export const defineTool = 'dt';\n",
    );
    await writeStub(
      `${prefix}/dist/src/execution/instructions/layer.js`,
      "export const dynamicInstructionsLayer = 'dil';\n",
    );
    await writeStub(
      `${prefix}/dist/src/definitions/authoring/instructions.js`,
      "export const defineInstructions = 'di';\n",
    );
    await writeStub(
      `${prefix}/dist/src/definitions/authoring/state.js`,
      "export const defineState = 'ds';\n",
    );
    await writeStub(
      `${prefix}/dist/src/memory/definition.js`,
      "export const memoryLayer = 'ml';\n",
    );
    await writeStub(
      `${prefix}/dist/src/public/memory/index.js`,
      "export const defineMemory = 'dm'; export const defineMemoryProvider = 'dmp';\n",
    );
    await writeStub(
      `${prefix}/dist/src/shared/harness-definition.js`,
      "export const defineHarness = 'dh';\n",
    );
    await writeStub(
      `${prefix}/dist/src/execution/compaction/strategies/text.js`,
      "export const textCompaction = 'tc';\n",
    );
    await writeStub(`${prefix}/dist/src/evals/mock-model.js`, "export const mockModel = 'mm';\n");
  };

  try {
    await writeShared("head");
    await writeStub(
      "head/dist/src/runtime-stack/agent-plan.js",
      "export const assembleAgentPlanLayers = 'head-plan';\n",
    );
    await writeStub(
      "head/dist/src/runtime-stack/tools.js",
      "export const toolLayerFor = 'head-tools';\n",
    );
    await writeStub(
      "head/dist/src/runtime-stack/runtime-effects.js",
      "export const runEffects = 'head-effects';\n",
    );
    await writeStub(
      "head/dist/src/definitions/cached-slot.js",
      "export const forgetSessionLive = 'head-forget';\n",
    );
    const headMods = await loadEveModules(join(root, "head", "dist", "src"));
    assert.equal(headMods.assembleAgentPlanLayers, "head-plan");
    assert.equal(headMods.toolLayerFor, "head-tools");
    assert.equal(headMods.runEffects, "head-effects");

    await writeShared("base");
    await writeStub(
      "base/dist/src/compiler/stack/agent-plan.js",
      "export const assembleAgentPlanLayers = 'base-plan';\n",
    );
    await writeStub(
      "base/dist/src/compiler/stack/tools.js",
      "export const toolLayerFor = 'base-tools';\n",
    );
    await writeStub(
      "base/dist/src/definitions/cached-slot.js",
      "export const forgetSessionLive = 'base-forget'; export const runEffects = 'base-effects';\n",
    );
    const baseMods = await loadEveModules(join(root, "base", "dist", "src"));
    assert.equal(baseMods.assembleAgentPlanLayers, "base-plan");
    assert.equal(baseMods.toolLayerFor, "base-tools");
    assert.equal(baseMods.runEffects, "base-effects");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
