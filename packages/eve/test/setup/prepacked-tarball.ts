import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export async function isPrepackedTarballFresh(
  evePackageRoot: string,
  tarballPath: string,
): Promise<boolean> {
  const tarballStat = await stat(tarballPath).catch(() => undefined);
  if (!tarballStat?.isFile() || tarballStat.size === 0) {
    return false;
  }

  const stagedRoot = join(evePackageRoot, ".package");
  const requiredFiles = [
    join(evePackageRoot, "dist", "src", "index.js"),
    join(evePackageRoot, "package.json"),
    join(stagedRoot, ".eve-package-stage"),
  ];
  for (const filePath of requiredFiles) {
    const fileStat = await stat(filePath).catch(() => undefined);
    if (!fileStat?.isFile() || fileStat.mtimeMs > tarballStat.mtimeMs) {
      return false;
    }
  }

  return await hasNoFilesNewerThan(stagedRoot, tarballStat.mtimeMs, tarballPath);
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
