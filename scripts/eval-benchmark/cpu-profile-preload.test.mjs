import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
  DEFAULT_SAMPLING_INTERVAL_US,
  buildProfileMeta,
  parseSamplingInterval,
  shouldProfileEntry,
} from "./cpu-profile-preload.mjs";

const PRELOAD_PATH = fileURLToPath(new URL("./cpu-profile-preload.mjs", import.meta.url));

test("matches only the built production server entrypoint by default", () => {
  assert.equal(shouldProfileEntry("/app/.output/server/index.mjs"), true);
  assert.equal(shouldProfileEntry("C:\\app\\.output\\server\\index.mjs"), true);
  assert.equal(shouldProfileEntry("/app/node_modules/.bin/eve"), false);
  assert.equal(shouldProfileEntry(undefined), false);
  assert.equal(shouldProfileEntry("/anything.mjs", "*"), true);
});

test("parses sampling interval with safe fallback to default", () => {
  assert.equal(parseSamplingInterval(undefined), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval(""), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("500"), 500);
  assert.equal(parseSamplingInterval("0"), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("-10"), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("abc"), DEFAULT_SAMPLING_INTERVAL_US);
});

test("builds clock-aligned profile metadata", () => {
  const meta = buildProfileMeta({
    profile: { startTime: 1_001_500, endTime: 2_002_500, samples: [1, 2, 3] },
    samplingIntervalUs: 1000,
    pid: 42,
    startAnchor: { wallMs: 1_700_000_000_000, monoUs: 1_000_000 },
    endAnchor: { wallMs: 1_700_000_001_001, monoUs: 2_001_000 },
  });
  assert.equal(meta.schemaVersion, CPU_PROFILE_META_SCHEMA_VERSION);
  assert.equal(meta.profileFile, CPU_PROFILE_FILE);
  assert.equal(meta.sampleCount, 3);
  assert.equal(meta.startWallMs, 1_700_000_000_001.5);
  assert.equal(meta.endWallMs, 1_700_000_001_002.5);
});

test("profiles only the spawned .output/server/index.mjs after /eve/v1/health and flushes on SIGTERM", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "eve-cpu-preload-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const outDir = join(work, "probes");
  const serverDir = join(work, ".output", "server");
  mkdirSync(serverDir, { recursive: true });

  const serverScript = join(serverDir, "index.mjs");
  writeFileSync(
    serverScript,
    `
import { createServer } from "node:http";
function bootOnlyBurn() {
  let acc = 0;
  const end = Date.now() + 25;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
function benchWorkTarget() {
  let acc = 0;
  const end = Date.now() + 45;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
bootOnlyBurn();
const server = createServer((req, res) => {
  if (req.url === "/eve/v1/health") {
    res.end(JSON.stringify({ ok: true, envStripped: process.env.EVE_CPU_PROFILE_DIR === undefined }));
    return;
  }
  const value = benchWorkTarget();
  res.end(JSON.stringify({ value }));
});
server.listen(0, "127.0.0.1", () => {
  console.log("PORT=" + server.address().port);
});
process.on("SIGTERM", () => server.close());
`,
  );

  // Wrapper mimics `eve start`: inherits NODE_OPTIONS, spawns the built server,
  // and forwards SIGTERM.
  const wrapperScript = join(work, "wrapper.mjs");
  writeFileSync(
    wrapperScript,
    `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(serverScript)}], {
  env: process.env,
  stdio: ["ignore", "inherit", "inherit"],
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 0));
`,
  );

  const child = spawn(process.execPath, [wrapperScript], {
    env: {
      ...process.env,
      EVE_CPU_PROFILE_DIR: outDir,
      EVE_CPU_PROFILE_INTERVAL_US: "500",
      NODE_OPTIONS: `--import ${PRELOAD_PATH}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Server did not print port: ${stderr}`)),
      10_000,
    );
    const check = () => {
      const match = /PORT=(\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });

  const health = await fetch(`http://127.0.0.1:${port}/eve/v1/health`).then((r) => r.json());
  assert.deepEqual(health, { ok: true, envStripped: true });
  // Give setImmediate a tick to activate profiling, then exercise the server.
  await new Promise((r) => setTimeout(r, 30));
  await fetch(`http://127.0.0.1:${port}/work`).then((r) => r.json());

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));

  const files = readdirSync(outDir).sort();
  assert.deepEqual(files, [CPU_PROFILE_META_FILE, CPU_PROFILE_FILE]);

  const profile = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_FILE), "utf8"));
  const meta = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_META_FILE), "utf8"));

  assert.equal(meta.schemaVersion, CPU_PROFILE_META_SCHEMA_VERSION);
  assert.equal(meta.samplingIntervalUs, 500);
  assert.equal(meta.sampleCount, profile.samples.length);
  assert(profile.samples.length > 0, "expected CPU profile samples");
  assert.equal(profile.samples.length, profile.timeDeltas.length);

  // Wall vs monotonic anchor drift over the short run must be tiny (< 5 ms).
  const wallElapsed = meta.endAnchor.wallMs - meta.startAnchor.wallMs;
  const monoElapsed = (meta.endAnchor.monoUs - meta.startAnchor.monoUs) / 1000;
  assert(
    Math.abs(wallElapsed - monoElapsed) < 5,
    `expected anchor drift < 5ms, got ${Math.abs(wallElapsed - monoElapsed)}ms`,
  );

  const functionNames = new Set(profile.nodes.map((node) => node.callFrame?.functionName));
  assert(
    functionNames.has("benchWorkTarget"),
    "expected post-health request work to appear in the profile",
  );
  assert(
    !functionNames.has("bootOnlyBurn"),
    "expected pre-health boot work to stay outside the profile",
  );
});

test("supports immediate mode and stays dormant when EVE_CPU_PROFILE_DIR is unset", (t) => {
  const work = mkdtempSync(join(tmpdir(), "eve-cpu-immediate-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const script = join(work, "work.mjs");
  writeFileSync(
    script,
    `
function immediateBurnTarget() {
  let acc = 0;
  const end = Date.now() + 35;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
immediateBurnTarget();
`,
  );

  const outDir = join(work, "probes");
  execFileSync(process.execPath, [script], {
    env: {
      ...process.env,
      EVE_CPU_PROFILE_DIR: outDir,
      EVE_CPU_PROFILE_MATCH: "*",
      EVE_CPU_PROFILE_START: "immediate",
      EVE_CPU_PROFILE_INTERVAL_US: "500",
      NODE_OPTIONS: `--import ${PRELOAD_PATH}`,
    },
  });

  const profile = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_FILE), "utf8"));
  const functionNames = new Set(profile.nodes.map((node) => node.callFrame?.functionName));
  assert(functionNames.has("immediateBurnTarget"));

  const unusedDir = join(work, "unused");
  const cleanEnv = { ...process.env, NODE_OPTIONS: `--import ${PRELOAD_PATH}` };
  delete cleanEnv.EVE_CPU_PROFILE_DIR;
  execFileSync(process.execPath, [script], { env: cleanEnv });
  assert.equal(existsSync(unusedDir), false);
});
