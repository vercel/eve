import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import { resolveEveProjectContext } from "#internal/project-context.js";
import { shutdownActiveSandboxConnections } from "#execution/sandbox/active-connections.js";
import {
  EVE_DEV_STATE_DIR_ENV,
  EVE_EVALUATION_ENV_FLAG,
  EVE_EVALUATION_RUN_ID_ENV,
} from "#internal/application/dev-environment.js";
import { noDevelopmentExtensions } from "#compiler/development-extensions.js";
import { createInProcessDevelopmentServer } from "#cli/dev/in-process-dev.js";
import type { DevelopmentServer } from "#internal/nitro/host.js";
import { createEvalClient } from "#evals/cli/eval-client.js";
import {
  createEvalStateDirectory,
  removeEvalStateDirectory,
} from "#evals/cli/eval-state-directory.js";
import { filterEvalsByTags } from "#evals/cli/filter.js";
import {
  discoverAndImportEvals,
  discoverEvalConfig,
  findMisplacedEvalDirs,
} from "#evals/runner/discover.js";
import { runEvals } from "#evals/runner/run-evals.js";
import { consoleReporter } from "#evals/runner/reporters/console.js";
import { junitReporter } from "#evals/runner/reporters/junit.js";
import type { EvalReporter } from "#evals/runner/reporters/types.js";
import { createNoTargetHandle, resolveEvalTargetHandle } from "#evals/target.js";
import type { EveEval, EveEvalRunSummary, EveEvalTargetHandle } from "#evals/types.js";

export interface EvalCliOptions {
  evalsDir?: string;
  maxSpend?: string;
  url?: string;
  timeout?: string;
  maxConcurrency?: string;
  repeat?: string;
  json?: boolean;
  junit?: string;
  skipReport?: boolean;
  strict?: boolean;
  list?: boolean;
  tag?: string[];
  excludeTag?: string[];
  keepState?: boolean;
  verbose?: boolean;
}

type EvalCliLogger = { log(message: string): void; error(message: string): void };

export async function runEvalCommand(
  evalIds: readonly string[],
  options: EvalCliOptions,
  logger: EvalCliLogger,
  appRoot: string = process.cwd(),
): Promise<void> {
  await loadDevelopmentEnvironmentFiles(appRoot);

  const evalsDir = resolveEvalsDir(appRoot, options.evalsDir);
  const requestedEvalIds = evalIds.length > 0 ? evalIds : undefined;
  const discovered = await discoverAndImportEvals(appRoot, requestedEvalIds, evalsDir);

  if (discovered.length === 0) {
    const misplaced = options.evalsDir === undefined ? await findMisplacedEvalDirs(appRoot) : [];
    if (misplaced.length > 0) {
      logger.error(
        "No evals found under evals/, but eval files are present inside agent/:\n" +
          misplaced.map((dir) => `  - ${dir}`).join("\n") +
          "\neve eval only scans the top-level evals/ directory (a sibling of agent/). " +
          "Move these files there.",
      );
    } else if (requestedEvalIds) {
      logger.error(`No evals found matching: ${requestedEvalIds.join(", ")}`);
    } else {
      logger.error(
        `No evals found. Create files under ${relative(appRoot, evalsDir) || "."}/ with the *.eval.ts extension.`,
      );
    }
    process.exitCode = 2;
    return;
  }

  const includeTags = options.tag ?? [];
  const excludeTags = options.excludeTag ?? [];
  const included = filterEvalsByTags({ evaluations: discovered, includeTags, excludeTags: [] });
  if (included.length === 0) {
    logger.error(`No evals matched the provided tags (${includeTags.join(", ")}).`);
    process.exitCode = 2;
    return;
  }

  const evaluations = filterEvalsByTags({ evaluations: included, includeTags: [], excludeTags });

  if (options.list === true) {
    printEvalList(evaluations, options.json === true, logger);
    return;
  }

  if (evaluations.length === 0) {
    logger.log(
      `All ${included.length} matching evals are excluded by tags (${excludeTags.join(", ")}); nothing to run.`,
    );
    return;
  }

  let maxConcurrency: number | undefined;
  let timeoutMs: number | undefined;
  let repeat: number | undefined;
  let maxSpendUsd: number | undefined;
  try {
    maxConcurrency = parsePositiveInteger(options.maxConcurrency, "--max-concurrency");
    timeoutMs = parseNonNegativeInteger(options.timeout, "--timeout");
    repeat = parsePositiveInteger(options.repeat, "--repeat");
    maxSpendUsd = parsePositiveNumber(options.maxSpend, "--max-spend");
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = await discoverEvalConfig(appRoot, evalsDir);
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }

  const targetless = config.target === "none";
  if (targetless && (options.url !== undefined || config.targetAuth !== undefined)) {
    logger.error(
      `${options.url === undefined ? "targetAuth" : "--url"} cannot be used when evals.config.ts sets target: "none".`,
    );
    process.exitCode = 2;
    return;
  }

  if (!targetless && options.url === undefined) {
    const context = await resolveEveProjectContext(appRoot);
    if (context.kind === "workspace") {
      throw new Error(
        "These evals need an agent, but this is an agents/ workspace root. Pass --agent <name> or run from an agent directory.",
      );
    }
  }

  let devServer: DevelopmentServer | undefined;
  let devStateDirectory: string | undefined;
  let target: EveEvalTargetHandle;
  let client: Awaited<ReturnType<typeof createEvalClient>> | undefined;
  let setupContext: unknown;

  try {
    setupContext = await config.setup?.();

    if (targetless) {
      if (options.keepState === true) {
        logger.error('--keep-state has no effect when evals.config.ts sets target: "none".');
      }
      target = createNoTargetHandle();
    } else if (options.url) {
      if (options.keepState === true) {
        logger.error(
          "--keep-state has no effect with --url: the remote server keeps its own state.",
        );
      }
      client = await createEvalClient(
        { kind: "remote", url: options.url },
        {
          workspaceRoot: appRoot,
          targetAuth: config.targetAuth,
          onWarning: (message) => logger.error(message),
        },
      );
      target = await resolveEvalTargetHandle({
        client,
        expectedAgentName: await readExpectedAgentName(appRoot),
        kind: "remote",
        url: options.url,
      });
    } else {
      const evaluationRunId = randomUUID();
      process.env[EVE_EVALUATION_ENV_FLAG] = "1";
      process.env[EVE_EVALUATION_RUN_ID_ENV] = evaluationRunId;
      devStateDirectory = await createEvalStateDirectory(appRoot, evaluationRunId);
      process.env[EVE_DEV_STATE_DIR_ENV] = devStateDirectory;
      devServer = createInProcessDevelopmentServer(appRoot, {
        developmentExtensions: noDevelopmentExtensions(),
        host: "127.0.0.1",
        port: 0,
      });
      const started = await devServer.start();
      client = await createEvalClient(
        { kind: "local", url: started.url },
        { targetAuth: config.targetAuth },
      );
      target = await resolveEvalTargetHandle({
        client,
        expectedAgentName: await readExpectedAgentName(appRoot),
        kind: "local",
        url: started.url,
      });
    }

    const reporters: EvalReporter[] = options.json === true ? [] : [consoleReporter()];
    if (options.junit !== undefined) {
      reporters.push(junitReporter({ filePath: options.junit }));
    }

    const summary = await runEvals({
      evaluations,
      config,
      setupContext,
      target,
      client,
      appRoot,
      reporters,
      includeEvalReporters: options.skipReport !== true,
      maxConcurrency,
      timeoutMs,
      repeat,
      maxSpendUsd,
      onEvalLog:
        options.verbose === true
          ? (evalId, message) => logger.log(`[${evalId}] ${message}`)
          : undefined,
    });

    if (options.json) {
      logger.log(JSON.stringify(summary, null, 2));
    }

    const exitCode = evalRunExitCode(summary, options.strict === true);
    if (exitCode !== 0) process.exitCode = exitCode;
  } finally {
    for (const cleanup of [
      () => devServer?.close(),
      () =>
        devServer && shutdownActiveSandboxConnections({ log: (message) => logger.error(message) }),
      async () => {
        if (devStateDirectory === undefined) return;
        if (options.keepState !== true) return await removeEvalStateDirectory(devStateDirectory);
        logger.error(`Kept the eval server's state in ${relative(appRoot, devStateDirectory)}.`);
      },
      () => config.teardown?.(setupContext),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        logger.error(
          `Eval cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (process.exitCode !== 3) process.exitCode = 1;
      }
    }
  }

  const exitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
  await flushStandardStreams();
  process.exit(exitCode);
}

function evalRunExitCode(summary: EveEvalRunSummary, strict: boolean): number {
  if (summary.spend?.capExceeded === true) return 3;
  if (summary.gate !== undefined) return summary.gate.passed ? 0 : 1;
  return summary.failed > 0 || (strict && summary.scored > 0) ? 1 : 0;
}

function resolveEvalsDir(appRoot: string, evalsDir: string | undefined): string {
  return evalsDir === undefined ? join(appRoot, "evals") : resolve(evalsDir);
}

async function flushStandardStreams(): Promise<void> {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}

async function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      setImmediate(() => {
        stream.off("error", settle);
        resolve();
      });
    };

    stream.once("error", settle);
    try {
      stream.write("", settle);
    } catch {
      settle();
    }
  });
}

function parsePositiveInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer; got "${value}".`);
  }
  return parsed;
}

function parsePositiveNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number; got "${value}".`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer; got "${value}".`);
  }
  return parsed;
}

function printEvalList(
  evaluations: readonly EveEval[],
  json: boolean,
  logger: EvalCliLogger,
): void {
  if (json) {
    const listing = evaluations.map((evaluation) => ({
      id: evaluation.id,
      description: evaluation.description,
      tags: evaluation.tags,
    }));
    logger.log(JSON.stringify(listing, null, 2));
    return;
  }

  for (const evaluation of evaluations) {
    const description = evaluation.description === undefined ? "" : ` — ${evaluation.description}`;
    const tags =
      evaluation.tags !== undefined && evaluation.tags.length > 0
        ? ` [${evaluation.tags.join(", ")}]`
        : "";
    logger.log(`${evaluation.id}${tags}${description}`);
  }
}

async function readExpectedAgentName(appRoot: string): Promise<string> {
  try {
    const packageJson = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as {
      readonly name?: unknown;
    };
    return typeof packageJson.name === "string" && packageJson.name.length > 0
      ? packageJson.name
      : basename(appRoot);
  } catch {
    return basename(appRoot);
  }
}
