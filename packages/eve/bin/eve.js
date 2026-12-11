#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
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
let semverPromise;

if (typeof packageNodeEngine !== "string") {
  throw new Error("eve package.json must declare a valid engines.node range.");
}

function createBootstrapOptions(overrides = {}) {
  const packageRoot = overrides.packageRoot ?? bootstrapPackageRoot;

  return {
    cliEntrypointPath:
      overrides.cliEntrypointPath ?? resolve(packageRoot, "dist", "src", "cli", "run.js"),
    packageRoot,
    postBuildScriptPaths: overrides.postBuildScriptPaths ?? [
      resolve(packageRoot, "scripts", "copy-compiled-assets.mjs"),
      resolve(packageRoot, "scripts", "copy-runtime-assets.mjs"),
      resolve(packageRoot, "scripts", "copy-docs.mjs"),
      resolve(packageRoot, "scripts", "stamp-version-tokens.mjs"),
    ],
    tscCliPath: overrides.tscCliPath,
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

const SIMPLE_MIN_ENGINE_RANGE = /^>=(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/;
const STRICT_RELEASE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

function satisfiesSimpleMinNodeEngine(version, requiredRange) {
  const rangeMatch = SIMPLE_MIN_ENGINE_RANGE.exec(requiredRange.trim());
  if (rangeMatch === null) {
    return false;
  }
  const versionMatch = STRICT_RELEASE_VERSION.exec(version);
  if (versionMatch === null) {
    return false;
  }
  const major = Number(versionMatch[1]);
  const minor = Number(versionMatch[2]);
  const patch = Number(versionMatch[3]);
  const minMajor = Number(rangeMatch[1]);
  const minMinor = rangeMatch[2] === undefined ? 0 : Number(rangeMatch[2]);
  const minPatch = rangeMatch[3] === undefined ? 0 : Number(rangeMatch[3]);
  if (major !== minMajor) {
    return major > minMajor;
  }
  if (minor !== minMinor) {
    return minor > minMinor;
  }
  return patch >= minPatch;
}

function getLatestDirectoryMtimeMsSync(path, initialStats) {
  const stats = initialStats ?? statSync(path);
  let latestMtimeMs = stats.mtimeMs;

  if (!stats.isDirectory()) {
    return latestMtimeMs;
  }

  const entries = readdirSync(path, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    const entryPath = resolve(path, entry.name);
    const entryLatestMtimeMs =
      entry.isDirectory() || entry.isSymbolicLink()
        ? getLatestDirectoryMtimeMsSync(entryPath)
        : statSync(entryPath).mtimeMs;

    if (entryLatestMtimeMs > latestMtimeMs) {
      latestMtimeMs = entryLatestMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function getLatestBuildInputMtimeMs({ packageRoot }) {
  let latestMtimeMs = 0;

  for (const relativePath of ["src", "bin", "scripts"]) {
    const path = resolve(packageRoot, relativePath);
    let topStats;
    try {
      topStats = statSync(path);
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }

    const latestPathMtimeMs = getLatestDirectoryMtimeMsSync(path, topStats);

    if (latestPathMtimeMs > latestMtimeMs) {
      latestMtimeMs = latestPathMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function canBuildWorkspaceCli({ exists, packageRoot, postBuildScriptPaths }) {
  for (const requiredPath of [
    resolve(packageRoot, "src"),
    resolve(packageRoot, "bin"),
    inputTsconfigPath({
      packageRoot,
    }),
    vendorCompiledScriptPath({ packageRoot }),
    ...postBuildScriptPaths,
  ]) {
    if (!(await exists(requiredPath))) {
      return false;
    }
  }

  return true;
}

function inputTsconfigPath({ packageRoot }) {
  return resolve(packageRoot, "tsconfig.json");
}

function vendorCompiledScriptPath({ packageRoot }) {
  return resolve(packageRoot, "scripts", "vendor-compiled.mjs");
}

function generatedSemverPath({ packageRoot }) {
  return resolve(packageRoot, ".generated", "compiled", "semver", "index.js");
}

async function canBuildVendoredSemver({ exists, packageRoot }) {
  return await exists(vendorCompiledScriptPath({ packageRoot }));
}

function isModuleNotFoundError(error) {
  return typeof error === "object" && error !== null && error.code === "ERR_MODULE_NOT_FOUND";
}

async function loadVendoredSemver(options, dependencies = {}) {
  semverPromise ??= (async () => {
    const exists = dependencies.exists ?? fileExists;
    const executeCommand = dependencies.runCommand ?? runCommand;
    const importModule = dependencies.importBootstrapModule ?? ((specifier) => import(specifier));

    try {
      const module = await importModule("#compiled/semver/index.js");
      return module.default;
    } catch (error) {
      if (
        !isModuleNotFoundError(error) ||
        !(await canBuildVendoredSemver({ exists, packageRoot: options.packageRoot }))
      ) {
        throw error;
      }
    }

    const scriptPath = vendorCompiledScriptPath({
      packageRoot: options.packageRoot,
    });
    const semverPath = generatedSemverPath({
      packageRoot: options.packageRoot,
    });

    if (!(await exists(semverPath))) {
      await executeCommand(process.execPath, [scriptPath], {
        cwd: options.packageRoot,
      });
    }

    if (!(await exists(semverPath))) {
      throw new Error(`Building eve's vendored dependencies did not produce ${semverPath}.`);
    }

    const module = await importModule(pathToFileURL(semverPath).href);
    return module.default;
  })();

  return semverPromise;
}

async function assertSupportedNodeVersion(
  version = process.version,
  requiredRange = packageNodeEngine,
  options = createBootstrapOptions(),
  dependencies = {},
  bunVersion = process.versions.bun,
) {
  if (
    bunVersion === undefined &&
    typeof version === "string" &&
    typeof requiredRange === "string" &&
    satisfiesSimpleMinNodeEngine(version, requiredRange)
  ) {
    return;
  }

  const semver = await loadVendoredSemver(options, dependencies);

  if (semver.validRange(requiredRange) === null) {
    throw new Error(`eve declares an invalid Node.js engine range: "${requiredRange}".`);
  }
  if (bunVersion !== undefined) {
    throw new Error(
      [
        `eve requires Node.js ${requiredRange}.`,
        `You are running Bun ${bunVersion}.`,
        "Run the app without `--bun`, or make sure `node` on PATH is Node.js.",
      ].join(" "),
    );
  }
  if (semver.satisfies(version, requiredRange)) {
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

function resolveTscCliPath({ tscCliPath }) {
  if (tscCliPath) {
    return tscCliPath;
  }

  const packageJsonPath = require.resolve("typescript/package.json");
  return resolve(dirname(packageJsonPath), "bin", "tsc");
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

export async function ensureBuiltCli(overrides = {}, dependencies = {}) {
  const options = createBootstrapOptions(overrides);
  const exists = dependencies.exists ?? fileExists;
  const getBuildInputMtimeMs =
    dependencies.getLatestBuildInputMtimeMs ?? getLatestBuildInputMtimeMs;
  const getEntrypointMtimeMs = dependencies.getPathMtimeMs ?? getPathMtimeMs;
  const executeCommand = dependencies.runCommand ?? runCommand;
  const [entrypointExists, packageCanBuildCli] = await Promise.all([
    exists(options.cliEntrypointPath),
    canBuildWorkspaceCli({
      exists,
      packageRoot: options.packageRoot,
      postBuildScriptPaths: options.postBuildScriptPaths,
    }),
  ]);

  if (entrypointExists) {
    if (!packageCanBuildCli) {
      return options.cliEntrypointPath;
    }

    const [latestBuildInputMtimeMs, cliEntrypointMtimeMs] = await Promise.all([
      getBuildInputMtimeMs({
        packageRoot: options.packageRoot,
      }),
      getEntrypointMtimeMs(options.cliEntrypointPath),
    ]);

    if (cliEntrypointMtimeMs !== undefined && cliEntrypointMtimeMs >= latestBuildInputMtimeMs) {
      return options.cliEntrypointPath;
    }
  }

  if (!packageCanBuildCli) {
    throw new Error(
      `eve package at ${options.packageRoot} does not include the sources required to rebuild the CLI.`,
    );
  }

  await executeCommand(process.execPath, [vendorCompiledScriptPath(options)], {
    cwd: options.packageRoot,
  });
  await executeCommand(
    process.execPath,
    [resolveTscCliPath({ tscCliPath: options.tscCliPath }), "-p", "tsconfig.json"],
    {
      cwd: options.packageRoot,
    },
  );
  for (const scriptPath of options.postBuildScriptPaths) {
    await executeCommand(process.execPath, [scriptPath], {
      cwd: options.packageRoot,
    });
  }

  if (await exists(options.cliEntrypointPath)) {
    return options.cliEntrypointPath;
  }

  throw new Error(`Building eve did not produce ${options.cliEntrypointPath}.`);
}

export async function runEveCli(argv = process.argv.slice(2), overrides = {}, dependencies = {}) {
  const options = createBootstrapOptions(overrides);
  await assertSupportedNodeVersion(
    dependencies.nodeVersion,
    dependencies.nodeEngineRequirement,
    options,
    dependencies,
    dependencies.bunVersion,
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

  try {
    const [currentPath, invokedPath] = await Promise.all([
      realpath(fileURLToPath(import.meta.url)),
      realpath(process.argv[1]),
    ]);

    return currentPath === invokedPath;
  } catch {
    return false;
  }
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
