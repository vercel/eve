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
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const CONTAINER = "eve-e2e-postgres";
const IMAGES = [
  "public.ecr.aws/docker/library/postgres:18-alpine",
  "mirror.gcr.io/library/postgres:18-alpine",
];
const PULL_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000];
const TRANSIENT_PULL_ERROR =
  /(?:data limit exceeded|toomanyrequests|too many requests|rate exceeded|rate limit|\b429\b|\b50[234]\b|received unexpected HTTP status: 5\d\d|tls handshake timeout|i\/o timeout|timeout awaiting response headers|temporary failure in name resolution|server misbehaving|unexpected EOF|\bEOF\b|connection reset)/iu;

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

const shutdown = new AbortController();
let activeChild;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    shutdown.abort();
    if (activeChild?.exitCode === null && activeChild.signalCode === null) {
      activeChild.kill(signal);
    }
    removeContainer();
    process.exit(0);
  });
}

const pullImage = (image) =>
  new Promise((resolve) => {
    const child = spawn("docker", ["pull", image], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      activeChild = undefined;
      resolve({ exitCode: 1, stdout, stderr: error.message });
    });
    child.on("close", (code) => {
      activeChild = undefined;
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });

const ensureImage = async () => {
  for (let round = 0; ; round++) {
    const cached = IMAGES.find(imageExists);
    if (cached) return cached;

    let anyTransient = false;
    let lastFailure;
    for (const image of IMAGES) {
      const result = await pullImage(image);
      if (result.exitCode === 0) return image;
      const combined = `${result.stderr}\n${result.stdout}`.trim();
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      lastFailure = { image, detail };
      if (TRANSIENT_PULL_ERROR.test(combined)) {
        anyTransient = true;
      }
      console.error(`docker pull ${image} failed: ${detail}`);
    }

    const baseDelayMs = PULL_RETRY_DELAYS_MS[round];
    if (!anyTransient || baseDelayMs === undefined) {
      throw new Error(
        `Failed to pull PostgreSQL image (last: ${lastFailure.image}): ${lastFailure.detail}`,
      );
    }
    const delayMs = Math.round(baseDelayMs * (0.5 + Math.random()));
    console.error(`Retrying PostgreSQL image pull in ${(delayMs / 1000).toFixed(1)}s...`);
    await sleep(delayMs, undefined, { signal: shutdown.signal });
  }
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
    "POSTGRES_PASSWORD=world",
    "--env",
    "POSTGRES_USER=world",
    "--publish",
    "127.0.0.1:5432:5432",
    image,
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);
activeChild = container;
container.on("exit", (code) => process.exit(code ?? 1));

let ready = false;
for (let attempt = 0; attempt < 120 && !ready; attempt++) {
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
    await sleep(1_000);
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
