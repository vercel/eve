import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function legLabel(leg) {
  const shardSuffix = leg.shard === undefined ? "" : ` [${leg.shard}]`;
  return `${leg.name}, ${leg.model_name}${shardSuffix}`;
}

export function buildLegEvalCommands(leg, junitDir) {
  const commands = [];
  const junitSuffix = leg.shard === undefined ? "" : `-${leg.shard}`;
  if (leg.model_evals !== "none") {
    const args = ["exec", "eve", "eval"];
    if (Array.isArray(leg.eval_ids)) args.push(...leg.eval_ids);
    if (leg.model_evals === "real-model") args.push("--tag", "real-model");
    args.push(
      "--strict",
      "--verbose",
      "--junit",
      join(junitDir, `${leg.name}-${leg.model_name}${junitSuffix}.xml`),
    );
    commands.push({
      command: "pnpm",
      args,
      env: { EVE_E2E_MODEL: leg.model_id },
    });
  }
  if (leg.mock_evals === true) {
    const args = ["exec", "eve", "eval"];
    if (Array.isArray(leg.mock_eval_ids)) args.push(...leg.mock_eval_ids);
    args.push(
      "--exclude-tag",
      "real-model",
      "--strict",
      "--verbose",
      "--junit",
      join(junitDir, `${leg.name}-mock${junitSuffix}.xml`),
    );
    commands.push({
      command: "pnpm",
      args,
      env: { EVE_E2E_MODEL: "mock" },
    });
  }
  return commands;
}

export function runShardLegs(
  legs,
  { junitDir, runCommand = defaultRunCommand, log = console.log },
) {
  const failedLegs = [];
  const failedFixtures = new Map();

  for (const leg of legs) {
    const label = legLabel(leg);
    log(`::group::e2e-local (${label})`);
    let legFailed = false;

    const prepareCode = runCommand("pnpm", ["run", "--if-present", "e2e:prepare"], {
      cwd: leg.dir,
      env: {},
    });
    if (prepareCode !== 0) {
      legFailed = true;
    } else {
      for (const step of buildLegEvalCommands(leg, junitDir)) {
        const exitCode = runCommand(step.command, step.args, { cwd: leg.dir, env: step.env });
        if (exitCode !== 0) legFailed = true;
      }
    }

    log("::endgroup::");
    if (legFailed) {
      log(`::error::e2e-local (${label}) failed`);
      failedLegs.push(label);
      failedFixtures.set(leg.dir, { name: leg.name, dir: leg.dir });
    }
  }

  return {
    failedLegs,
    failedFixtures: [...failedFixtures.values()],
  };
}

function defaultRunCommand(command, args, { cwd, env }) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  if (result.error) {
    console.error(result.error);
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const legs = JSON.parse(process.env.SHARD_LEGS_JSON ?? "[]");
  const junitDir = process.env.EVE_EVAL_JUNIT_DIR;
  if (!junitDir) {
    throw new Error("EVE_EVAL_JUNIT_DIR is required.");
  }
  mkdirSync(junitDir, { recursive: true });

  const { failedLegs, failedFixtures } = runShardLegs(legs, { junitDir });
  const failedDirsFile = process.env.FAILED_DIRS_FILE;
  if (failedDirsFile) {
    mkdirSync(dirname(failedDirsFile), { recursive: true });
    writeFileSync(failedDirsFile, JSON.stringify(failedFixtures));
  }
  if (failedLegs.length > 0) {
    console.error(`Failed e2e-local legs: ${failedLegs.join("; ")}`);
    process.exit(1);
  }
}
