import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export async function isPrepackedTarballFresh(
  evePackageRoot: string,
  tarballPath: string,
): Promise<boolean> {
  const tarballStat = await stat(tarballPath).catch(() => undefined);
  if (!tarballStat?.isFile() || tarballStat.size === 0) {
    return false;
  }

  const stagedRoot = join(evePackageRoot, ".package");
  const stamp = await readFile(join(stagedRoot, ".eve-tarball-stamp"), "utf8").catch(
    () => undefined,
  );
  if (stamp !== undefined) {
    const expected = await computeTarballStamp(evePackageRoot).catch(() => undefined);
    if (expected !== undefined && stamp.trim() === expected) {
      return true;
    }
    return false;
  }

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

async function computeTarballStamp(root: string): Promise<string> {
  const hash = createHash("sha256");
  const addFile = async (relativePath: string) => {
    hash.update(relativePath);
    hash.update("\0");
    hash.update(await readFile(join(root, relativePath)));
    hash.update("\0");
  };
  await addFile("package.json");
  await addFile(".package/package.json");
  for (const dir of ["bin", "dist"]) {
    const entries = (await readdir(join(root, dir), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
      .sort();
    for (const file of entries) {
      await addFile(file);
    }
  }
  return hash.digest("hex");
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
