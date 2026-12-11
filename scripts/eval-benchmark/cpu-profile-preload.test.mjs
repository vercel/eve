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
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CPU_PROFILE_FILE,
  CPU_PROFILE_META_FILE,
  CPU_PROFILE_META_SCHEMA_VERSION,
  DEFAULT_SAMPLING_INTERVAL_US,
  buildProfileMeta,
  isHealthPath,
  parseSamplingInterval,
  shouldProfileEntry,
} from "./cpu-profile-preload.mjs";

const PRELOAD_URL = pathToFileURL(
  fileURLToPath(new URL("./cpu-profile-preload.mjs", import.meta.url)),
).href;

test("matches only the built production server entrypoint by default", () => {
  assert.equal(shouldProfileEntry("/app/.output/server/index.mjs"), true);
  assert.equal(shouldProfileEntry("C:\\app\\.output\\server\\index.mjs"), true);
  assert.equal(shouldProfileEntry("/app/node_modules/.bin/eve"), false);
  assert.equal(shouldProfileEntry(undefined), false);
  assert.equal(shouldProfileEntry("/anything.mjs", "*"), true);
});

test("matches only exact /eve/v1/health with optional query string", () => {
  assert.equal(isHealthPath("/eve/v1/health"), true);
  assert.equal(isHealthPath("/eve/v1/health?probe=1"), true);
  assert.equal(isHealthPath("/eve/v1/healthcheck"), false);
  assert.equal(isHealthPath("/eve/v1/health/extra"), false);
  assert.equal(isHealthPath("/eve/v1/info"), false);
  assert.equal(isHealthPath(undefined), false);
});

test("parses sampling interval with safe fallback to default", () => {
  assert.equal(parseSamplingInterval(undefined), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval(""), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("500"), 500);
  assert.equal(parseSamplingInterval("0"), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("-10"), DEFAULT_SAMPLING_INTERVAL_US);
  assert.equal(parseSamplingInterval("abc"), DEFAULT_SAMPLING_INTERVAL_US);
});

test("anchors startWallMs directly to wall-clock time around Profiler.start", () => {
  const meta = buildProfileMeta({
    profile: { startTime: 9_000_000_000, endTime: 9_001_001_000, samples: [1, 2, 3] },
    samplingIntervalUs: 1000,
    pid: 42,
    startWallBeforeMs: 1_700_000_000_000,
    startWallAfterMs: 1_700_000_000_120,
    endWallMs: 1_700_000_001_005,
  });
  assert.equal(meta.schemaVersion, CPU_PROFILE_META_SCHEMA_VERSION);
  assert.equal(meta.profileFile, CPU_PROFILE_FILE);
  assert.equal(meta.sampleCount, 3);
  assert.equal(meta.startWallMs, 1_700_000_000_000);
  assert.equal(meta.startWallBeforeMs, 1_700_000_000_000);
  assert.equal(meta.startWallAfterMs, 1_700_000_000_120);
  assert.equal(meta.endWallMs, 1_700_000_001_005);
});

test("profiles only spawned .output/server/index.mjs after 2xx /eve/v1/health and anchors to Date.now()", async (t) => {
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
  const end = Date.now() + 30;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
function preReadyBurn() {
  let acc = 0;
  const end = Date.now() + 30;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
function benchWorkTarget() {
  let acc = 0;
  const end = Date.now() + 120;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
bootOnlyBurn();
let ready = false;
const server = createServer((req, res) => {
  if (req.url?.startsWith("/eve/v1/health")) {
    if (!ready) {
      ready = true;
      preReadyBurn();
      res.statusCode = 503;
      res.end(JSON.stringify({ ok: false }));
      return;
    }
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

  const beforeLaunchMs = Date.now();
  const child = spawn(process.execPath, [wrapperScript], {
    env: {
      ...process.env,
      EVE_CPU_PROFILE_DIR: outDir,
      EVE_CPU_PROFILE_INTERVAL_US: "500",
      NODE_OPTIONS: `--import ${PRELOAD_URL}`,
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

  // First health probe returns 503 and must NOT arm the profiler early.
  const notReady = await fetch(`http://127.0.0.1:${port}/eve/v1/health`);
  assert.equal(notReady.status, 503);
  await notReady.text();

  // Second health probe with query string returns 200 and arms the profiler.
  const beforeReadyMs = Date.now();
  const health = await fetch(`http://127.0.0.1:${port}/eve/v1/health?probe=1`).then((r) =>
    r.json(),
  );
  assert.deepEqual(health, { ok: true, envStripped: true });
  await new Promise((r) => setTimeout(r, 40));
  await fetch(`http://127.0.0.1:${port}/work`).then((r) => r.json());

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  const afterStopMs = Date.now();

  const files = readdirSync(outDir).sort();
  assert.deepEqual(files, [CPU_PROFILE_META_FILE, CPU_PROFILE_FILE]);

  const profile = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_FILE), "utf8"));
  const meta = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_META_FILE), "utf8"));

  assert.equal(meta.schemaVersion, CPU_PROFILE_META_SCHEMA_VERSION);
  assert.equal(meta.samplingIntervalUs, 500);
  assert.equal(meta.sampleCount, profile.samples.length);
  assert(profile.samples.length > 0, "expected CPU profile samples");
  assert.equal(profile.samples.length, profile.timeDeltas.length);

  // startWallMs must anchor to real wall-clock Date.now() on every OS (no monotonic epoch mismatch).
  assert(
    meta.startWallMs >= beforeReadyMs - 50 && meta.startWallMs <= afterStopMs,
    `expected startWallMs (${meta.startWallMs}) between ${beforeReadyMs - 50} and ${afterStopMs}`,
  );
  assert(
    meta.startWallMs >= beforeLaunchMs &&
      meta.endWallMs >= meta.startWallMs &&
      meta.endWallMs <= afterStopMs + 50,
    `expected endWallMs (${meta.endWallMs}) to bracket stop after startWallMs (${meta.startWallMs})`,
  );
  const profDurMs = (profile.endTime - profile.startTime) / 1000;
  const wallDurMs = meta.endWallMs - meta.startWallMs;
  assert(
    wallDurMs >= profDurMs - 5 && wallDurMs - profDurMs < 500,
    `expected wall duration (${wallDurMs}ms) to closely match profile duration (${profDurMs}ms)`,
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
  assert(
    !functionNames.has("preReadyBurn"),
    "expected 503 health check work to stay outside the profile",
  );
});

test("supports immediate mode, stays dormant when unset, and swallows disk write failures", (t) => {
  const work = mkdtempSync(join(tmpdir(), "eve-cpu-immediate-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const script = join(work, "work.mjs");
  writeFileSync(
    script,
    `
function immediateBurnTarget() {
  let acc = 0;
  const end = Date.now() + 100;
  while (Date.now() < end) acc += Math.sin(acc + 1);
  return acc;
}
immediateBurnTarget();
`,
  );

  const outDir = join(work, "probes");
  const beforeMs = Date.now();
  execFileSync(process.execPath, [script], {
    env: {
      ...process.env,
      EVE_CPU_PROFILE_DIR: outDir,
      EVE_CPU_PROFILE_MATCH: "*",
      EVE_CPU_PROFILE_START: "immediate",
      EVE_CPU_PROFILE_INTERVAL_US: "500",
      NODE_OPTIONS: `--import ${PRELOAD_URL}`,
    },
  });
  const afterMs = Date.now();

  const profile = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_FILE), "utf8"));
  const meta = JSON.parse(readFileSync(join(outDir, CPU_PROFILE_META_FILE), "utf8"));
  assert(meta.startWallMs >= beforeMs - 50 && meta.startWallMs <= afterMs + 50);
  const functionNames = new Set(profile.nodes.map((node) => node.callFrame?.functionName));
  assert(functionNames.has("immediateBurnTarget"));

  const unusedDir = join(work, "unused");
  const cleanEnv = { ...process.env, NODE_OPTIONS: `--import ${PRELOAD_URL}` };
  delete cleanEnv.EVE_CPU_PROFILE_DIR;
  execFileSync(process.execPath, [script], { env: cleanEnv });
  assert.equal(existsSync(unusedDir), false);

  // Target path blocked by a regular file: write fails cleanly without crashing exit or leaving temp files.
  const blockedOutDir = join(work, "blocked-file");
  writeFileSync(blockedOutDir, "not a directory");
  execFileSync(process.execPath, [script], {
    env: {
      ...process.env,
      EVE_CPU_PROFILE_DIR: blockedOutDir,
      EVE_CPU_PROFILE_MATCH: "*",
      EVE_CPU_PROFILE_START: "immediate",
      NODE_OPTIONS: `--import ${PRELOAD_URL}`,
    },
  });
  assert.equal(
    readdirSync(work).some((name) => name.includes(".tmp.")),
    false,
    "expected no stray temp files after write failure",
  );
});
