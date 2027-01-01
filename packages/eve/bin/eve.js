#!/usr/bin/env node

import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (nodeModule.enableCompileCache?.() !== undefined) {
  setTimeout(() => nodeModule.flushCompileCache?.(), 1000).unref();
}

const require = nodeModule.createRequire(import.meta.url);
const packageJson = require("../package.json");
const packageNodeEngine = packageJson.engines?.node;
const bootstrapPackageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (typeof packageNodeEngine !== "string") {
  throw new Error("eve package.json must declare a valid engines.node range.");
}

function parseNodeVersionTuple(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/u.exec(raw.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseRangeComparator(token) {
  const match = /^(>=|<=|>|<|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(token);
  if (match === null) return undefined;
  return {
    major: Number(match[2]),
    minor: match[3] === undefined ? 0 : Number(match[3]),
    operator: match[1] ?? "=",
    patch: match[4] === undefined ? 0 : Number(match[4]),
  };
}

function compareTuples(left, right) {
  if (left[0] !== right[0]) return left[0] - right[0];
  if (left[1] !== right[1]) return left[1] - right[1];
  return left[2] - right[2];
}

function parseEngineRange(range) {
  const tokens = range.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const comparators = tokens.map(parseRangeComparator);
  return comparators.every((comparator) => comparator !== undefined) ? comparators : undefined;
}

function satisfiesNodeEngine(version, comparators) {
  const tuple = parseNodeVersionTuple(version);
  if (tuple === undefined) return false;
  return comparators.every((comparator) => {
    const diff = compareTuples(tuple, [comparator.major, comparator.minor, comparator.patch]);
    switch (comparator.operator) {
      case ">=":
        return diff >= 0;
      case ">":
        return diff > 0;
      case "<=":
        return diff <= 0;
      case "<":
        return diff < 0;
      default:
        return diff === 0;
    }
  });
}

function createBootstrapOptions(overrides = {}) {
  const packageRoot = overrides.packageRoot ?? bootstrapPackageRoot;

  return {
    buildRuntimeScriptPath:
      overrides.buildRuntimeScriptPath ?? resolve(packageRoot, "scripts", "build-runtime.mjs"),
    cliEntrypointPath:
      overrides.cliEntrypointPath ?? resolve(packageRoot, "dist", "src", "cli", "run.js"),
    packageRoot,
    postBuildScriptPaths: overrides.postBuildScriptPaths ?? [
      resolve(packageRoot, "scripts", "copy-runtime-assets.mjs"),
      resolve(packageRoot, "scripts", "copy-docs.mjs"),
      resolve(packageRoot, "scripts", "stamp-version-tokens.mjs"),
    ],
    vendorManifestPath:
      overrides.vendorManifestPath ?? resolve(packageRoot, "dist", "vendor", "sbom.cdx.json"),
  };
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function getPathMtimeMs(path) {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

function isIgnoredBuildInput(name, isDirectory, isSrcRootChild) {
  if (isDirectory) return isSrcRootChild && name === "testing";
  return /\.test\.tsx?$/u.test(name) || name.endsWith(".fixtures.ts");
}

async function getLatestDirectoryMtimeMs(path, isSrcRoot = false) {
  const stats = await stat(path);

  if (!stats.isDirectory()) {
    return stats.mtimeMs;
  }

  let latestMtimeMs = stats.mtimeMs;
  const entries = await readdir(path, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (isIgnoredBuildInput(entry.name, entry.isDirectory(), isSrcRoot)) {
      continue;
    }
    const entryPath = resolve(path, entry.name);
    const entryLatestMtimeMs = await getLatestDirectoryMtimeMs(entryPath, false);

    if (entryLatestMtimeMs > latestMtimeMs) {
      latestMtimeMs = entryLatestMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function getLatestBuildInputMtimeMs({ packageRoot }) {
  let latestMtimeMs = 0;

  for (const relativePath of ["src", "bin", "scripts", "vendor.policy.mjs"]) {
    const path = resolve(packageRoot, relativePath);
    const pathMtimeMs = await getPathMtimeMs(path);

    if (pathMtimeMs === undefined) {
      continue;
    }

    const latestPathMtimeMs = await getLatestDirectoryMtimeMs(path, relativePath === "src");

    if (latestPathMtimeMs > latestMtimeMs) {
      latestMtimeMs = latestPathMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function canBuildWorkspaceCli({
  buildRuntimeScriptPath,
  exists,
  packageRoot,
  postBuildScriptPaths,
}) {
  for (const requiredPath of [
    resolve(packageRoot, "bin"),
    resolve(packageRoot, "src"),
    resolve(packageRoot, "vendor.policy.mjs"),
    buildRuntimeScriptPath,
    ...postBuildScriptPaths,
  ]) {
    if (!(await exists(requiredPath))) {
      return false;
    }
  }

  return true;
}

function assertSupportedNodeVersion(
  version = process.version,
  requiredRange = packageNodeEngine,
  bunVersion = process.versions.bun,
  argv = [],
) {
  const comparators = parseEngineRange(requiredRange);
  if (comparators === undefined) {
    throw new Error(`eve declares an invalid Node.js engine range: "${requiredRange}".`);
  }
  if (bunVersion !== undefined && argv[0] !== "build" && argv[0] !== "start") {
    throw new Error(
      [
        `eve requires Node.js ${requiredRange}.`,
        `You are running Bun ${bunVersion}.`,
        "Run the app without `--bun`, or make sure `node` on PATH is Node.js.",
      ].join(" "),
    );
  }
  if (satisfiesNodeEngine(version, comparators)) {
    return;
  }

  throw new Error(
    [
      `eve requires Node.js ${requiredRange}.`,
      `You are running ${version}.`,
      "Please install a compatible Node.js version and try again.",
    ].join(" "),
  );
}

async function runCommand(command, args, options) {
  await new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: "inherit",
    });

    child.once("error", rejectCommand);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolveCommand();
        return;
      }

      if (signal) {
        rejectCommand(new Error(`Command "${command}" exited due to signal ${signal}.`));
        return;
      }

      rejectCommand(new Error(`Command "${command}" exited with code ${code ?? "unknown"}.`));
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function evictStaleCliBuildLock(lockDir) {
  const staleDir = `${lockDir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await rename(lockDir, staleDir);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EEXIST" || error?.code === "ENOTEMPTY") {
      return;
    }
    throw error;
  }
  await rm(staleDir, { recursive: true, force: true });
}

async function withCliBuildLock(packageRoot, task) {
  const lockDir = resolve(packageRoot, ".cli-build-lock");
  const ownerPath = resolve(lockDir, "owner.json");
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await mkdir(lockDir);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const owner = JSON.parse(await readFile(ownerPath, "utf8"));
        if (!isProcessAlive(owner?.pid)) {
          await evictStaleCliBuildLock(lockDir);
          continue;
        }
      } catch {
        const lockMtime = await getPathMtimeMs(lockDir);
        if (lockMtime !== undefined && Date.now() - lockMtime > 10_000) {
          await evictStaleCliBuildLock(lockDir);
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for workspace CLI build lock at ${lockDir}.`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  }
  try {
    await writeFile(ownerPath, `${JSON.stringify({ pid: process.pid, token })}\n`);
    return await task();
  } finally {
    try {
      const owner = JSON.parse(await readFile(ownerPath, "utf8"));
      if (owner?.token === token) {
        await rm(lockDir, { recursive: true, force: true });
      }
    } catch {
      await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function ensureBuiltCli(overrides = {}, dependencies = {}) {
  const options = createBootstrapOptions(overrides);
  const exists = dependencies.exists ?? fileExists;
  const getBuildInputMtimeMs =
    dependencies.getLatestBuildInputMtimeMs ?? getLatestBuildInputMtimeMs;
  const getEntrypointMtimeMs = dependencies.getPathMtimeMs ?? getPathMtimeMs;
  const executeCommand = dependencies.runCommand ?? runCommand;
  const packageCanBuildCli = await canBuildWorkspaceCli({
    buildRuntimeScriptPath: options.buildRuntimeScriptPath,
    exists,
    packageRoot: options.packageRoot,
    postBuildScriptPaths: options.postBuildScriptPaths,
  });

  const isCliFresh = async () => {
    if (!(await exists(options.cliEntrypointPath))) return false;
    if (!packageCanBuildCli) return true;
    if (!(await exists(options.vendorManifestPath))) return false;
    const [latestBuildInputMtimeMs, cliEntrypointMtimeMs, vendorManifestMtimeMs] =
      await Promise.all([
        getBuildInputMtimeMs({ packageRoot: options.packageRoot }),
        getEntrypointMtimeMs(options.cliEntrypointPath),
        getEntrypointMtimeMs(options.vendorManifestPath),
      ]);
    return (
      cliEntrypointMtimeMs !== undefined &&
      vendorManifestMtimeMs !== undefined &&
      cliEntrypointMtimeMs >= latestBuildInputMtimeMs &&
      vendorManifestMtimeMs >= latestBuildInputMtimeMs
    );
  };

  if (await isCliFresh()) {
    return options.cliEntrypointPath;
  }

  if (!packageCanBuildCli) {
    throw new Error(
      `eve package at ${options.packageRoot} does not include the sources required to rebuild the CLI.`,
    );
  }

  const runBuild = async () => {
    if (await isCliFresh()) {
      return options.cliEntrypointPath;
    }
    await executeCommand(process.execPath, [options.buildRuntimeScriptPath], {
      cwd: options.packageRoot,
    });
    if (!(await exists(options.cliEntrypointPath))) {
      throw new Error(`Building eve did not produce ${options.cliEntrypointPath}.`);
    }
    if (!(await exists(options.vendorManifestPath))) {
      throw new Error(`Building eve did not produce ${options.vendorManifestPath}.`);
    }
    return options.cliEntrypointPath;
  };

  return dependencies.runCommand === undefined
    ? await withCliBuildLock(options.packageRoot, runBuild)
    : await runBuild();
}

export async function runEveCli(argv = process.argv.slice(2), overrides = {}, dependencies = {}) {
  const options = createBootstrapOptions(overrides);
  assertSupportedNodeVersion(
    dependencies.nodeVersion,
    dependencies.nodeEngineRequirement,
    dependencies.bunVersion,
    argv,
  );

  const cliEntrypointPath = await ensureBuiltCli(options, dependencies);
  const importModule = dependencies.importModule ?? ((specifier) => import(specifier));
  const packageImportsHookPath = resolve(
    dirname(cliEntrypointPath),
    "..",
    "internal",
    "package-imports-hook.js",
  );
  if (await (dependencies.exists ?? fileExists)(packageImportsHookPath)) {
    await importModule(pathToFileURL(packageImportsHookPath).href);
  }
  const isDevFastPath =
    overrides.cliEntrypointPath === undefined &&
    argv[0] === "dev" &&
    !argv.includes("--help") &&
    !argv.includes("-h");
  const devEntryPath = isDevFastPath
    ? resolve(dirname(cliEntrypointPath), "dev-entry.js")
    : undefined;
  const targetEntryPath =
    devEntryPath !== undefined && (await (dependencies.exists ?? fileExists)(devEntryPath))
      ? devEntryPath
      : cliEntrypointPath;
  const cliModule = await importModule(pathToFileURL(targetEntryPath).href);

  if (typeof cliModule.runCli !== "function") {
    throw new Error(`The eve CLI module at ${targetEntryPath} does not export runCli().`);
  }

  await cliModule.runCli(argv);
}

async function flushWritable(stream) {
  if (stream.destroyed || stream.writableEnded) {
    return;
  }

  await new Promise((resolveFlush) => stream.write("", () => resolveFlush()));
}

async function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }

  const [entryPath, invokedPath] = await Promise.all([
    realpath(fileURLToPath(import.meta.url)),
    realpath(process.argv[1]).catch(() => resolve(process.argv[1])),
  ]);

  return entryPath === invokedPath;
}

if (await isDirectExecution()) {
  try {
    await runEveCli();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    let cause = error instanceof Error ? error.cause : undefined;
    while (cause instanceof Error) {
      console.error(`  Caused by: ${cause.message}`);
      cause = cause.cause;
    }
    process.exitCode = 1;
  } finally {
    await Promise.all([flushWritable(process.stdout), flushWritable(process.stderr)]);
    process.exit(process.exitCode ?? 0);
  }
}
