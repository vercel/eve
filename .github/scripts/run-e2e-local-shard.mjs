import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SHARD_CONCURRENCY = 5;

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

export function parseShardConcurrency(raw, fallback = DEFAULT_SHARD_CONCURRENCY) {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`EVE_E2E_SHARD_CONCURRENCY must be a positive integer, received "${raw}".`);
  }
  return parsed;
}

const activeLegBuffers = new Set();

export async function runShardLegs(
  legs,
  {
    junitDir,
    runCommand = defaultRunCommand,
    log = console.log,
    concurrency = DEFAULT_SHARD_CONCURRENCY,
  },
) {
  const safeConcurrency = parseShardConcurrency(concurrency);
  const groupsByDir = new Map();
  for (const leg of legs) {
    const group = groupsByDir.get(leg.dir) ?? [];
    group.push(leg);
    groupsByDir.set(leg.dir, group);
  }
  const dirGroups = [...groupsByDir.values()];
  const failedLegs = [];
  const failedFixtures = new Map();

  async function runLeg(leg) {
    const label = legLabel(leg);
    const outputChunks = [];
    let legFailed = false;

    const flush = (suffix = "") => {
      log(`::group::e2e-local (${label}${suffix})`);
      if (outputChunks.length > 0) {
        log(outputChunks.join("").trimEnd());
      }
      log("::endgroup::");
    };
    const activeEntry = { flush };
    activeLegBuffers.add(activeEntry);

    try {
      const invoke = async (command, args, opts) => {
        const prevLen = outputChunks.length;
        const outcome = await runCommand(command, args, {
          ...opts,
          onChunk: (chunk) => outputChunks.push(chunk),
        });
        if (typeof outcome === "number") return outcome;
        if (outcome.output && outputChunks.length === prevLen) outputChunks.push(outcome.output);
        return outcome.status;
      };

      const prepareCode = await invoke("pnpm", ["run", "--if-present", "e2e:prepare"], {
        cwd: leg.dir,
        env: { EVE_E2E_MODEL: leg.model_id },
      });
      if (prepareCode !== 0) {
        legFailed = true;
      } else {
        for (const step of buildLegEvalCommands(leg, junitDir)) {
          let exitCode = await invoke(step.command, step.args, { cwd: leg.dir, env: step.env });
          if (exitCode !== 0 && step.env.EVE_E2E_MODEL !== "mock") {
            outputChunks.push(
              `\n[e2e-local] Live-model eval failed (exit ${exitCode}); retrying once (${label})...\n`,
            );
            exitCode = await invoke(step.command, step.args, { cwd: leg.dir, env: step.env });
          }
          if (exitCode !== 0) legFailed = true;
        }
      }

      flush();
      if (legFailed) {
        log(`::error::e2e-local (${label}) failed`);
        failedLegs.push(label);
        failedFixtures.set(leg.dir, { name: leg.name, dir: leg.dir });
      }
    } finally {
      activeLegBuffers.delete(activeEntry);
    }
  }

  let nextGroupIndex = 0;
  const workerCount = Math.max(1, Math.min(safeConcurrency, dirGroups.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextGroupIndex < dirGroups.length) {
        const group = dirGroups[nextGroupIndex++];
        for (const leg of group) {
          await runLeg(leg);
        }
      }
    }),
  );

  return {
    failedLegs,
    failedFixtures: [...failedFixtures.values()],
  };
}

function defaultRunCommand(command, args, { cwd, env, onChunk }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const push = (chunk) => {
      output += chunk;
      onChunk?.(chunk);
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.on("error", (error) => {
      push(`\n${String(error)}\n`);
      resolve({ status: 1, output });
    });
    child.on("close", (code) => {
      resolve({ status: code ?? 1, output });
    });
  });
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
  const concurrency = parseShardConcurrency(process.env.EVE_E2E_SHARD_CONCURRENCY);
  mkdirSync(junitDir, { recursive: true });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      for (const entry of activeLegBuffers) {
        entry.flush(` — interrupted by ${signal}`);
      }
      process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    });
  }

  const { failedLegs, failedFixtures } = await runShardLegs(legs, { concurrency, junitDir });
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
