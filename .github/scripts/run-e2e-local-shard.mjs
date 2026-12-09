import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function legLabel(leg) {
  const shardSuffix = leg.shard === undefined ? "" : ` [${leg.shard}]`;
  return `${leg.name}, ${leg.model_name}${shardSuffix}`;
}

export function buildLegEvalCommands(leg, junitDir) {
  const commands = [];
  const junitSuffix = leg.shard === undefined ? "" : `-${leg.shard}`;
  const add = (ids, tags, modelName, modelId) =>
    commands.push({
      command: "pnpm",
      args: [
        "exec",
        "eve",
        "eval",
        ...(Array.isArray(ids) ? ids : []),
        ...tags,
        "--strict",
        "--verbose",
        "--junit",
        join(junitDir, `${leg.name}-${modelName}${junitSuffix}.xml`),
      ],
      env: { EVE_E2E_MODEL: modelId },
    });
  if (leg.model_evals !== "none") {
    const tags = leg.model_evals === "real-model" ? ["--tag", "real-model"] : [];
    add(leg.eval_ids, tags, leg.model_name, leg.model_id);
  }
  if (leg.mock_evals === true) {
    add(leg.mock_eval_ids, ["--exclude-tag", "real-model"], "mock", "mock");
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
      env: { EVE_E2E_MODEL: leg.model_id },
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
  const legs = JSON.parse(process.env.SHARD_LEGS_JSON ?? "null");
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error("SHARD_LEGS_JSON must be a non-empty leg array.");
  }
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
