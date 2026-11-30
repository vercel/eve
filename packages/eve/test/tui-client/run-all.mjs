import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

if (spawnSync("docker", ["buildx", "version"], { stdio: "ignore" }).status === 0) {
  const moduleUrl = new URL("../../../../scripts/resolve-sandbox-image.mjs", import.meta.url);
  const { resolveSandboxImage } = await import(moduleUrl.href);
  resolveSandboxImage();
}

const root = dirname(fileURLToPath(import.meta.url));

const SLOW_FIRST = [
  "tui-connection-auth-user.ts",
  "tui-packed-install-model.ts",
  "tui-subagents-weather.ts",
];

const tests = (await readdir(root))
  .filter((name) => name.startsWith("tui-") && name.endsWith(".ts"))
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

const concurrency = Math.max(1, Number(process.env.EVE_TUI_CONCURRENCY ?? 3) || 1);

const PORT_BASE = Number(process.env.PORT ?? 3000);
const PORTS_PER_SLOT = 20;

const SCRIPT_TIMEOUT_MS = Number(process.env.EVE_TUI_SCRIPT_TIMEOUT_MS ?? 180_000);
const KILL_GRACE_MS = 10_000;

const PREBUILT_APPS = ["agent-tui-client", "agent-subagents-hitl"];

const startedAt = Date.now();
const buildArgs = [...PREBUILT_APPS.flatMap((app) => ["--filter", app]), "run", "build"];
console.log(`[tui] prebuilding ${PREBUILT_APPS.join(", ")} ...`);
const prebuild = spawnSync("pnpm", buildArgs, { stdio: "inherit" });
if (prebuild.status !== 0) {
  process.exit(prebuild.status ?? 1);
}

const results = [];
const queue = [...tests];

await Promise.all(
  Array.from({ length: Math.min(concurrency, queue.length) }, (_, slot) => worker(slot)),
);

console.log(`\n[tui] ${results.length} smoke tests in ${seconds(Date.now() - startedAt)}:`);
for (const result of results.toSorted((a, b) => b.durationMs - a.durationMs)) {
  const status = result.exitCode === 0 ? "ok    " : "FAILED";
  console.log(`[tui]   ${status} ${seconds(result.durationMs).padStart(7)}  ${result.test}`);
}

const failures = results.filter((result) => result.exitCode !== 0);
if (failures.length > 0) {
  console.error(`[tui] ${failures.length} smoke test(s) failed.`);
  process.exitCode = 1;
}

async function worker(slot) {
  for (let test = queue.shift(); test !== undefined; test = queue.shift()) {
    const file = join(root, test);
    const env = {
      ...process.env,
      EVE_TUI_PREBUILT_APPS: PREBUILT_APPS.join(","),
      PORT: String(PORT_BASE + slot * PORTS_PER_SLOT),
    };
    const buffered = concurrency > 1;
    if (buffered) console.log(`[tui] started ${test}`);
    const testStartedAt = Date.now();
    const { exitCode, output } = await runNode(file, env, buffered);
    const durationMs = Date.now() - testStartedAt;
    results.push({ durationMs, exitCode, test });

    if (buffered) {
      console.log(`\n[tui] node ${file} (${seconds(durationMs)})`);
      process.stdout.write(output);
    }
    if (exitCode !== 0) {
      console.error(`[tui] ${test} failed with exit code ${exitCode}.`);
    }
  }
}

function runNode(file, env, buffered) {
  if (!buffered) console.log(`\n[tui] node ${file}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], {
      env,
      stdio: buffered ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    const chunks = [];
    child.stdout?.on("data", (chunk) => chunks.push(chunk));
    child.stderr?.on("data", (chunk) => chunks.push(chunk));
    child.once("error", (error) => {
      resolve({ exitCode: 1, output: `[tui] ${file} failed to start: ${error.message}\n` });
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, SCRIPT_TIMEOUT_MS);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      const output = Buffer.concat(chunks).toString("utf8");
      if (timedOut) {
        resolve({
          exitCode: 1,
          output: `${output}\n[tui] ${file} timed out after ${seconds(SCRIPT_TIMEOUT_MS)}.\n`,
        });
        return;
      }
      if (signal !== null) {
        resolve({
          exitCode: 1,
          output: `${output}\n[tui] ${file} exited due to signal ${signal}.\n`,
        });
        return;
      }
      resolve({ exitCode: code ?? 1, output });
    });
  });
}

function rank(name) {
  const index = SLOW_FIRST.indexOf(name);
  return index === -1 ? SLOW_FIRST.length : index;
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}
