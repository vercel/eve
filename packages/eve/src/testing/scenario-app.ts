import {
  access,
  constants as fsConstants,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach } from "vitest";

import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { runPnpmCommand } from "#testing/process-cli/run-pnpm-command.js";

const SCENARIO_APP_CLEANUP_TIMEOUT_MS = 60_000;
const PACK_LOCK_WAIT_MS = 90_000;
const PACK_LOCK_POLL_MS = 100;
const PACK_LOCK_GRACE_MS = 30_000;

interface PackLockOwner {
  readonly pid: number;
  readonly startedAt: number;
  readonly token: string;
}

async function readPackLockOwner(path: string): Promise<PackLockOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<PackLockOwner>;
    if (typeof parsed.pid !== "number" || typeof parsed.token !== "string") return undefined;
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      token: parsed.token,
    };
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function packLockIsStale(lockDir: string, ownerPath: string): Promise<boolean> {
  const owner = await readPackLockOwner(ownerPath);
  if (owner !== undefined) {
    if (!isProcessAlive(owner.pid)) return true;
    return owner.startedAt > 0 && Date.now() - owner.startedAt > PACK_LOCK_WAIT_MS;
  }
  try {
    return Date.now() - (await stat(lockDir)).mtimeMs > PACK_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

const require = createRequire(import.meta.url);
const SCENARIO_AI_PACKAGE_VERSION = resolvePackageVersion("ai");

export interface ScenarioAppDescriptor {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly installDependencies?: boolean;
  readonly packageManager?: "bun" | "npm" | "pnpm";
}

interface ScenarioApp {
  readonly appRoot: string;
  cleanup(): Promise<void>;
}

export async function materializeScenarioApp(
  descriptor: ScenarioAppDescriptor,
): Promise<ScenarioApp> {
  const appRoot = await mkdtemp(join(tmpdir(), `eve-scenario-${descriptor.name}-`));

  try {
    await writePackageManifest({
      appRoot,
      descriptor,
    });
    await writeDescriptorFiles({
      appRoot,
      descriptor,
    });

    if (descriptor.installDependencies === true) {
      await installScenarioDependencies({
        appRoot,
        descriptor,
      });
    }

    return {
      appRoot,
      async cleanup(): Promise<void> {
        await rm(appRoot, {
          force: true,
          maxRetries: 5,
          recursive: true,
          retryDelay: 200,
        });
      },
    };
  } catch (error) {
    await rm(appRoot, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 200,
    });

    throw error;
  }
}

export function useScenarioApp(): (descriptor: ScenarioAppDescriptor) => Promise<ScenarioApp> {
  const materialized: ScenarioApp[] = [];

  afterEach(async () => {
    await Promise.all(
      materialized.splice(0).map(async (app) => {
        try {
          await app.cleanup();
        } catch {}
      }),
    );
  }, SCENARIO_APP_CLEANUP_TIMEOUT_MS);

  return async (descriptor) => {
    const app = await materializeScenarioApp(descriptor);
    materialized.push(app);
    return app;
  };
}

async function writePackageManifest(input: {
  readonly appRoot: string;
  readonly descriptor: ScenarioAppDescriptor;
}): Promise<void> {
  const needsTarball = input.descriptor.installDependencies === true;
  const tarballFileName = needsTarball ? await resolveScenarioEveTarballFileName() : undefined;
  const packageJson: Record<string, unknown> = {
    dependencies: {
      ai: SCENARIO_AI_PACKAGE_VERSION,
      ...(tarballFileName !== undefined && { [EVE_PACKAGE_NAME]: `file:./${tarballFileName}` }),
      ...input.descriptor.dependencies,
    },
    name: input.descriptor.name,
    private: true,
    type: "module",
  };

  await writeFile(
    join(input.appRoot, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
    "utf8",
  );

  if (tarballFileName !== undefined) {
    await cp(await ensureScenarioEveTarballPath(), join(input.appRoot, tarballFileName));
  }
}

function resolvePackageVersion(packageName: string): string {
  const manifest = require(`${packageName}/package.json`) as { version?: unknown };

  if (typeof manifest.version !== "string") {
    throw new Error(`Expected ${packageName}/package.json to contain a string version.`);
  }

  return manifest.version;
}

export async function resolveScenarioPackageVersion(packageName: string): Promise<string> {
  let currentPath = dirname(require.resolve(packageName));

  while (true) {
    try {
      const manifest = JSON.parse(await readFile(join(currentPath, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };

      if (manifest.name === packageName && typeof manifest.version === "string") {
        return manifest.version;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const parentPath = dirname(currentPath);
    if (parentPath === currentPath) {
      throw new Error(`Could not find the installed package manifest for ${packageName}.`);
    }
    currentPath = parentPath;
  }
}

async function writeDescriptorFiles(input: {
  readonly appRoot: string;
  readonly descriptor: ScenarioAppDescriptor;
}): Promise<void> {
  const entries = Object.entries(input.descriptor.files);

  await Promise.all(
    entries.map(async ([relativePath, contents]) => {
      const destinationPath = join(input.appRoot, relativePath);

      await mkdir(dirname(destinationPath), {
        recursive: true,
      });
      await writeFile(destinationPath, contents, "utf8");
    }),
  );
}

async function installScenarioDependencies(input: {
  readonly appRoot: string;
  readonly descriptor: ScenarioAppDescriptor;
}): Promise<void> {
  if (input.descriptor.packageManager === "npm") {
    await writeFile(
      join(input.appRoot, ".npmrc"),
      "registry=https://registry.npmjs.org/\nmin-release-age=0\n",
    );
    await runInstallCommand(input.appRoot, "npm", [
      "install",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--prefer-online",
    ]);
    return;
  }
  if (input.descriptor.packageManager === "bun") {
    await writeFile(
      join(input.appRoot, "bunfig.toml"),
      ["[install]", "minimumReleaseAge = 0", ""].join("\n"),
    );
    await writeFile(join(input.appRoot, ".npmrc"), "registry=https://registry.npmjs.org/\n");
    await runInstallCommand(input.appRoot, "bun", ["install", "--ignore-scripts"]);
    return;
  }

  await writeFile(join(input.appRoot, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  await runPnpmCommand({
    args: [
      "install",
      "--no-frozen-lockfile",
      "--prefer-offline",
      "--ignore-scripts",
      "--config.confirm-modules-purge=false",
      "--config.minimum-release-age=0",
    ],
    cwd: input.appRoot,
  });
}

const runFile = promisify(execFile);

async function runInstallCommand(
  appRoot: string,
  command: "bun" | "npm",
  args: readonly string[],
): Promise<void> {
  try {
    await runFile(command, [...args], {
      cwd: appRoot,
      env: {
        ...process.env,
        NPM_CONFIG_USERCONFIG: join(appRoot, ".npmrc"),
      },
      maxBuffer: 10 * 1024 * 1024,
      shell: process.platform === "win32",
    });
  } catch (error) {
    const failure = error as { readonly stderr?: unknown; readonly stdout?: unknown };
    throw new Error(
      [
        `Command failed: ${command} ${args.join(" ")}`,
        `cwd: ${appRoot}`,
        `stdout:\n${typeof failure.stdout === "string" ? failure.stdout : ""}`,
        `stderr:\n${typeof failure.stderr === "string" ? failure.stderr : ""}`,
      ].join("\n\n"),
      { cause: error },
    );
  }
}

const EVE_SCENARIO_EVE_TARBALL_PATH_ENV = "EVE_SCENARIO_EVE_TARBALL_PATH";

let cachedScenarioEveTarballPromise: Promise<string> | null = null;

export async function ensureScenarioEveTarballPath(): Promise<string> {
  cachedScenarioEveTarballPromise ??= resolveOrPackScenarioEveTarball();
  return await cachedScenarioEveTarballPromise;
}

async function resolveOrPackScenarioEveTarball(): Promise<string> {
  const sharedTarballPath = process.env[EVE_SCENARIO_EVE_TARBALL_PATH_ENV];

  if (sharedTarballPath !== undefined && (await isFilePresent(sharedTarballPath))) {
    return sharedTarballPath;
  }

  return await packScenarioEveTarball();
}

async function packScenarioEveTarball(): Promise<string> {
  const packageRoot = resolvePackageRoot();
  const prebuiltEntryPath = join(packageRoot, "dist", "src", "index.js");

  if (!(await isFilePresent(prebuiltEntryPath))) {
    throw new Error(
      `Scenario tests require a prebuilt eve package. Run "pnpm build" first. Missing: ${prebuiltEntryPath}`,
    );
  }

  const stagedPackageRoot = join(packageRoot, ".package");
  const [entryStat, manifestStat, stagedManifestStat, stagedRootStat] = await Promise.all([
    stat(prebuiltEntryPath),
    stat(join(packageRoot, "package.json")),
    stat(join(stagedPackageRoot, "package.json")).catch(() => undefined),
    stat(stagedPackageRoot).catch(() => undefined),
  ]);
  const stamp = [
    Math.trunc(entryStat.mtimeMs),
    Math.trunc(manifestStat.mtimeMs),
    Math.trunc(stagedManifestStat?.mtimeMs ?? 0),
    Math.trunc(stagedRootStat?.mtimeMs ?? 0),
  ].join("-");
  const sharedRoot = join(tmpdir(), "eve-scenario-cache", `shared-${stamp}`);
  await mkdir(sharedRoot, { recursive: true });

  const findTarball = async (): Promise<string | undefined> => {
    const entries = await readdir(sharedRoot);
    const tarballPrefix = EVE_PACKAGE_NAME.replace(/^@/, "").replaceAll("/", "-");
    const latestTarballName = entries
      .filter((entry) => entry.startsWith(`${tarballPrefix}-`) && entry.endsWith(".tgz"))
      .sort((left, right) => left.localeCompare(right))
      .at(-1);
    return latestTarballName === undefined ? undefined : join(sharedRoot, latestTarballName);
  };

  const existing = await findTarball();
  if (existing !== undefined) return existing;

  const lockDir = join(sharedRoot, ".pack.lock");
  const lockOwnerPath = join(lockDir, "owner.json");
  const lockOwner: PackLockOwner = { pid: process.pid, startedAt: Date.now(), token: randomUUID() };
  const ownsLock = async (): Promise<boolean> =>
    (await readPackLockOwner(lockOwnerPath))?.token === lockOwner.token;
  const lockDeadline = Date.now() + PACK_LOCK_WAIT_MS;
  while (true) {
    const ready = await findTarball();
    if (ready !== undefined) return ready;
    try {
      await mkdir(lockDir);
      await writeFile(lockOwnerPath, JSON.stringify(lockOwner), "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (await packLockIsStale(lockDir, lockOwnerPath)) {
      await rm(lockDir, { force: true, recursive: true });
      continue;
    }
    if (Date.now() >= lockDeadline) {
      throw new Error(
        `Timed out waiting for the shared eve tarball lock at "${lockDir}". Delete it and rerun if no scenario worker is packing.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, PACK_LOCK_POLL_MS));
  }

  try {
    const ready = await findTarball();
    if (ready !== undefined) return ready;

    const stagingDir = await mkdtemp(join(sharedRoot, "staging-"));
    try {
      await runPnpmCommand({
        args: [
          "pack",
          "--config.ignore-scripts=true",
          "--pack-destination",
          stagingDir,
          "--config.minimum-release-age=0",
        ],
        cwd: packageRoot,
      });

      const entries = await readdir(stagingDir);
      const tarballPrefix = EVE_PACKAGE_NAME.replace(/^@/, "").replaceAll("/", "-");
      const latestTarballName = entries
        .filter((entry) => entry.startsWith(`${tarballPrefix}-`) && entry.endsWith(".tgz"))
        .sort((left, right) => left.localeCompare(right))
        .at(-1);

      if (latestTarballName === undefined) {
        throw new Error(
          `Expected pnpm pack to emit a ${tarballPrefix}-*.tgz tarball in "${stagingDir}".`,
        );
      }

      const targetPath = join(sharedRoot, latestTarballName);
      try {
        await rename(join(stagingDir, latestTarballName), targetPath);
      } catch (error) {
        if (!(await isFilePresent(targetPath))) throw error;
      }
      return targetPath;
    } finally {
      await rm(stagingDir, { force: true, recursive: true });
    }
  } finally {
    if (await ownsLock()) await rm(lockDir, { force: true, recursive: true });
  }
}

let cachedScenarioEveTarballFileNamePromise: Promise<string> | null = null;

async function resolveScenarioEveTarballFileName(): Promise<string> {
  cachedScenarioEveTarballFileNamePromise ??= (async () => {
    const tarballPath = await ensureScenarioEveTarballPath();
    return basename(tarballPath);
  })();

  return await cachedScenarioEveTarballFileNamePromise;
}

async function isFilePresent(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}
