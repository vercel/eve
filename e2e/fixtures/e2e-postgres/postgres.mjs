#!/usr/bin/env node
/**
 * Serves the database the Postgres world suite runs against: postgres:18-alpine
 * on 127.0.0.1:5432 with the `world` database, user, and password. It pulls the
 * official image from ECR Public first and falls back to Google's mirror,
 * retrying transient registry rate-limit and network failures with jittered
 * backoff. It stays up until Turbo stops it, then removes the container. Each
 * fixture's `e2e:postgres` task starts it with Turbo's `with`, so on Vercel CI
 * every fixture gets its own database.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const CONTAINER = "eve-e2e-postgres";
const IMAGES = [
  "public.ecr.aws/docker/library/postgres:18-alpine",
  "mirror.gcr.io/library/postgres:18-alpine",
];
const PULL_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000];
// Registry rate limits, 5xx responses, and network blips are worth retrying.
const TRANSIENT_PULL_ERROR =
  /too ?many ?requests|rate (?:exceeded|limit)|data limit exceeded|\b(?:429|50[234])\b|HTTP status: 5\d\d|timeout|deadline exceeded|name resolution|no such host|server misbehaving|\bEOF\b|connection (?:reset|refused)/i;

const execFileAsync = promisify(execFile);
const docker = (args, options = {}) =>
  execFileSync("docker", args, { stdio: "ignore", ...options });
const removeContainer = () => {
  try {
    docker(["rm", "--force", CONTAINER]);
  } catch {}
};
const imageExists = (image) => {
  try {
    docker(["image", "inspect", image]);
    return true;
  } catch {
    return false;
  }
};

// Aborting kills an in-flight pull and cancels the backoff sleep.
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    shutdown.abort();
    removeContainer();
    process.exit(0);
  });
}

const ensureImage = async () => {
  const cached = IMAGES.find(imageExists);
  if (cached) return cached;

  let errors = [];
  for (const baseDelayMs of [0, ...PULL_RETRY_DELAYS_MS]) {
    if (baseDelayMs) {
      if (!errors.some((error) => TRANSIENT_PULL_ERROR.test(error.message))) break;
      const delayMs = Math.round(baseDelayMs * (0.5 + Math.random()));
      console.error(`Retrying PostgreSQL image pull in ${(delayMs / 1000).toFixed(1)}s...`);
      await sleep(delayMs, undefined, { signal: shutdown.signal });
    }
    errors = [];
    for (const image of IMAGES) {
      try {
        await execFileAsync("docker", ["pull", image], { signal: shutdown.signal });
        return image;
      } catch (error) {
        console.error(`docker pull ${image} failed: ${error.stderr?.trim() || error.message}`);
        errors.push(error);
      }
    }
  }
  throw new AggregateError(errors, "Failed to pull the PostgreSQL image.");
};

const image = await ensureImage();
removeContainer();
const container = spawn(
  "docker",
  [
    "run",
    "--rm",
    "--name",
    CONTAINER,
    "--env",
    "POSTGRES_DB=world",
    "--env",
    "POSTGRES_INITDB_ARGS=--no-sync",
    "--env",
    "POSTGRES_PASSWORD=world",
    "--env",
    "POSTGRES_USER=world",
    "--publish",
    "127.0.0.1:5432:5432",
    image,
    "-c",
    "fsync=off",
    "-c",
    "synchronous_commit=off",
    "-c",
    "full_page_writes=off",
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);
container.on("exit", (code) => process.exit(code ?? 1));

let ready = false;
for (let attempt = 0; attempt < 600 && !ready; attempt++) {
  try {
    docker([
      "exec",
      CONTAINER,
      "pg_isready",
      "--host=127.0.0.1",
      "--username=world",
      "--dbname=world",
    ]);
    ready = true;
  } catch {
    await sleep(200);
  }
}
if (!ready) {
  try {
    docker(["logs", CONTAINER], { stdio: "inherit" });
  } catch {}
  removeContainer();
  throw new Error(`PostgreSQL in container ${CONTAINER} was not ready after 120 seconds.`);
}
console.log("PostgreSQL is accepting connections at 127.0.0.1:5432.");
