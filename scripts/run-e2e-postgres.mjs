#!/usr/bin/env node
/**
 * Runs one fixture's Postgres world suite: bootstrap the Workflow schema, build
 * the fixture, start its production server, run the mock-model evals against
 * it, and check that the runs reached PostgreSQL. Each fixture in that world
 * runs this from its directory as its `e2e:postgres` Turbo task, which starts a
 * fresh database (@eve-e2e/postgres) alongside it with Turbo's `with`. It
 * serves on port 3000, where the fixtures and the Postgres world call back by
 * default, so run one fixture at a time. Under CI it first moves the extension
 * fixtures' source aside, so the build consumes the same agent-shaped dist
 * trees registry packages ship.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { resolveSandboxImage } from "./resolve-sandbox-image.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const fixture = basename(process.cwd());
const { worlds } = JSON.parse(readFileSync(join(repoRoot, "e2e", "matrix.json"), "utf8"));
const world = worlds.find((entry) => entry.name === "postgres");
const container = "eve-e2e-postgres";
const url = "http://127.0.0.1:3000";
const work = mkdtempSync(join(tmpdir(), `eve-e2e-postgres-${fixture}-`));
const serverLog = join(work, "server.log");
const junit = join(work, `${fixture}.xml`);
const stagedSources = process.env.CI
  ? ["toolkit-extension", "js-only-extension"].map((name) =>
      join(repoRoot, "e2e", "fixtures", name, "extension"),
    )
  : [];
const WORLD_ENV = {
  AI_GATEWAY_API_KEY: "invalid-e2e-world-suite-key",
  EVE_E2E_MODEL: "mock",
  EVE_E2E_WORKFLOW_WORLD: world.package,
  WORKFLOW_POSTGRES_MAX_POOL_SIZE: "52",
  WORKFLOW_POSTGRES_URL: "postgres://world:world@127.0.0.1:5432/world",
  WORKFLOW_POSTGRES_WORKER_CONCURRENCY: "50",
};

const pnpmExec = (...args) =>
  execFileSync("pnpm", ["exec", ...args], {
    stdio: "inherit",
    env: { ...process.env, ...WORLD_ENV },
  });
const EVAL_FLAGS = ["--strict", "--verbose", "--exclude-tag", "real-model"];
const DATABASE = ["--username=world", "--dbname=world"];
const dockerExec = (args, options) => execFileSync("docker", ["exec", container, ...args], options);
const request = (path) =>
  fetch(`${url}${path}`, { signal: AbortSignal.timeout(2_000) }).then(
    (response) => response,
    () => undefined,
  );
const poll = async (attempts, intervalMs, probe) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await probe()) return true;
    await sleep(intervalMs);
  }
  return false;
};
const failWithServerLog = (error) => {
  if (existsSync(serverLog)) process.stdout.write(readFileSync(serverLog, "utf8"));
  throw error;
};

let server;
const moved = [];
const cleanUp = () => {
  if (server?.pid !== undefined && server.exitCode === null) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {}
  }
  for (const source of moved.splice(0)) renameSync(`${source}.e2e-staged`, source);
  rmSync(work, { force: true, recursive: true });
};
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(1);
  });
}

try {
  if ((await request("/")) !== undefined) {
    throw new Error(
      `${url} is already serving. Stop that process first, because each fixture's suite serves on port 3000.`,
    );
  }
  resolveSandboxImage();
  const postgresReady = await poll(180, 1_000, () => {
    try {
      dockerExec(["pg_isready", "--host=127.0.0.1", ...DATABASE], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!postgresReady) {
    throw new Error(
      `PostgreSQL in container ${container} was not ready after 180 seconds. @eve-e2e/postgres#postgres starts it; run this through \`turbo run <fixture>#e2e:postgres\`.`,
    );
  }

  for (const source of stagedSources) {
    renameSync(source, `${source}.e2e-staged`);
    moved.push(source);
    console.log(`Moved ${source} aside, so the build uses that extension's dist tree.`);
  }
  pnpmExec("bootstrap");
  pnpmExec("eve", "build");

  const log = openSync(serverLog, "w");
  server = spawn(
    "pnpm",
    ["exec", "eve", "start", "--host", "127.0.0.1", "--port", new URL(url).port],
    {
      detached: true,
      env: { ...process.env, ...WORLD_ENV, EVE_DEV: "1" },
      stdio: ["ignore", log, log],
    },
  );
  closeSync(log);
  const healthy = await poll(120, 500, async () => {
    if (server.exitCode !== null) {
      failWithServerLog(
        new Error(`The eve server exited with code ${server.exitCode} before it was healthy.`),
      );
    }
    return (await request("/eve/v1/health"))?.ok === true;
  });
  if (!healthy)
    failWithServerLog(new Error("Timed out waiting for the Postgres-backed eve server."));

  try {
    pnpmExec("eve", "eval", ...EVAL_FLAGS, "--url", url, "--junit", junit);
  } catch (error) {
    failWithServerLog(error);
  }

  const report = existsSync(junit) ? readFileSync(junit, "utf8") : "";
  const count = (attribute) =>
    Number(report.match(new RegExp(`${attribute}="(\\d+)"`, "u"))?.[1] ?? 0);
  if (count("tests") - count("skipped") === 0) {
    console.log(
      "No evals executed on this world; build/boot/health verified, persistence assertion skipped.",
    );
  } else {
    const query = "--command=SELECT count(*) FROM workflow.workflow_runs;";
    const flags = [...DATABASE, "--tuples-only", "--no-align", query];
    const runs = dockerExec(["psql", ...flags], { encoding: "utf8" }).trim();
    if (!/^\d+$/u.test(runs) || Number(runs) < 1) {
      failWithServerLog(new Error(`Expected Postgres-backed workflow runs, found: ${runs}`));
    }
    console.log(`Verified ${runs} workflow run(s) in PostgreSQL.`);
  }
} finally {
  cleanUp();
}
