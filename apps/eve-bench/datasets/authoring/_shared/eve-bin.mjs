#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CANARY_PREFIX = "/usr/local/lib/eve-benchmark";

function findProjectEve(startDir) {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ".bin", "eve");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const env = { ...process.env };
if (!env.npm_config_user_agent) {
  env.npm_config_user_agent = readFileSync(join(CANARY_PREFIX, "user-agent"), "utf8").trim();
}
if (!env.EVE_INIT_PACKAGE_SPEC) {
  const packageSpecPath = join(CANARY_PREFIX, "package-spec");
  if (existsSync(packageSpecPath)) {
    env.EVE_INIT_PACKAGE_SPEC = readFileSync(packageSpecPath, "utf8").trim();
  }
}
if (env.EVE_AUTHORING_EVAL_DIRECTORY) {
  env.EVE_DEPLOY_CALLER = "eve";
  mkdirSync(env.EVE_AUTHORING_EVAL_DIRECTORY, { recursive: true });
  appendFileSync(
    join(env.EVE_AUTHORING_EVAL_DIRECTORY, "world-events.jsonl"),
    `${JSON.stringify({ type: "eve.invoked", data: { args: process.argv.slice(2) } })}\n`,
  );
}

const bin = findProjectEve(process.cwd()) ?? join(CANARY_PREFIX, "node_modules", ".bin", "eve");
const result = spawnSync(bin, process.argv.slice(2), { stdio: "inherit", env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
