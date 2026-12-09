import { access, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runPnpmCommand } from "../../src/testing/run-pnpm-command.js";

const EVE_PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const EVE_PACKAGE_NAME_TARBALL_PREFIX = "eve";
const SCENARIO_CACHE_ROOT = join(tmpdir(), "eve-scenario-cache");
const PREBUILT_EVE_ENTRY = join(EVE_PACKAGE_ROOT, "dist", "src", "index.js");
const STAGED_PACKAGE_ROOT = join(EVE_PACKAGE_ROOT, ".package");
const STAGED_PACKAGE_MARKER = join(STAGED_PACKAGE_ROOT, ".eve-package-stage");
const PREPACKED_EVE_TARBALL = join(STAGED_PACKAGE_ROOT, "eve.tgz");

export default async function packScenarioTarball(): Promise<() => Promise<void>> {
  const packed = process.env.EVE_SCENARIO_EVE_TARBALL_PATH;
  if (
    packed !== undefined &&
    (await access(packed).then(
      () => true,
      () => false,
    ))
  ) {
    return async () => {};
  }

  try {
    await access(PREBUILT_EVE_ENTRY);
  } catch {
    throw new Error(
      `Scenario tests require a prebuilt eve package. Run "pnpm build" before "pnpm test:scenario". Missing: ${PREBUILT_EVE_ENTRY}`,
    );
  }

  if (await isPrepackedTarballFresh()) {
    process.env.EVE_SCENARIO_EVE_TARBALL_PATH = PREPACKED_EVE_TARBALL;
    return async () => {};
  }

  await mkdir(SCENARIO_CACHE_ROOT, {
    recursive: true,
  });
  const tarballsRoot = await mkdtemp(join(SCENARIO_CACHE_ROOT, "shared-tarballs-"));

  await runPnpmCommand({
    args: [
      "pack",
      "--config.ignore-scripts=true",
      "--pack-destination",
      tarballsRoot,
      "--config.minimum-release-age=0",
    ],
    cwd: EVE_PACKAGE_ROOT,
  });

  const tarballName = await resolveTarballName(tarballsRoot);
  const tarballPath = join(tarballsRoot, tarballName);

  process.env.EVE_SCENARIO_EVE_TARBALL_PATH = tarballPath;

  return async () => {
    await rm(tarballsRoot, {
      force: true,
      recursive: true,
    });
  };
}

async function isPrepackedTarballFresh(): Promise<boolean> {
  const tarballStat = await stat(PREPACKED_EVE_TARBALL).catch(() => undefined);
  if (!tarballStat?.isFile() || tarballStat.size === 0) {
    return false;
  }

  const requiredFiles = [
    PREBUILT_EVE_ENTRY,
    join(EVE_PACKAGE_ROOT, "package.json"),
    STAGED_PACKAGE_MARKER,
  ];
  for (const filePath of requiredFiles) {
    const fileStat = await stat(filePath).catch(() => undefined);
    if (!fileStat?.isFile() || fileStat.mtimeMs > tarballStat.mtimeMs) {
      return false;
    }
  }

  return await hasNoFilesNewerThan(STAGED_PACKAGE_ROOT, tarballStat.mtimeMs, PREPACKED_EVE_TARBALL);
}

async function hasNoFilesNewerThan(
  directory: string,
  thresholdMs: number,
  excludedPath: string,
): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined);
  if (entries === undefined) {
    return false;
  }

  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (fullPath === excludedPath) {
      continue;
    }
    if (entry.isDirectory()) {
      if (!(await hasNoFilesNewerThan(fullPath, thresholdMs, excludedPath))) {
        return false;
      }
      continue;
    }
    if (entry.isFile()) {
      const entryStat = await stat(fullPath).catch(() => undefined);
      if (entryStat === undefined || entryStat.mtimeMs > thresholdMs) {
        return false;
      }
    }
  }

  return true;
}

async function resolveTarballName(tarballsRoot: string): Promise<string> {
  const entries = await readdir(tarballsRoot);
  const tarballName = entries
    .filter(
      (entry) => entry.startsWith(`${EVE_PACKAGE_NAME_TARBALL_PREFIX}-`) && entry.endsWith(".tgz"),
    )
    .sort((left, right) => left.localeCompare(right))
    .at(-1);

  if (tarballName === undefined) {
    throw new Error(
      `Expected pnpm pack to emit a ${EVE_PACKAGE_NAME_TARBALL_PREFIX}-*.tgz tarball in "${tarballsRoot}".`,
    );
  }

  return tarballName;
}
