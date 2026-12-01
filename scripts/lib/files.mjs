import { readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { prettyJson } from "./format.mjs";

export function normalizePath(path) {
  return path.replaceAll("\\", "/");
}

export function comparePaths(left, right) {
  return left.localeCompare(right, "en");
}

const routeRank = (route) => (route === "/" ? 0 : 1);

export function compareRoutes(left, right) {
  return routeRank(left) - routeRank(right) || comparePaths(left, right);
}

export async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readJsonIfExists(path) {
  return (await pathExists(path)) ? readJson(path) : null;
}

export async function writeOutputFile(path, contents) {
  await mkdir(dirname(resolve(path)), { recursive: true });
  await writeFile(path, contents, "utf8");
}

export async function walkRegularFiles(root) {
  /** @type {{ bytes: number; relativePath: string }[]} */
  const files = [];

  async function visit(currentPath) {
    const entries = await readdir(currentPath, { withFileTypes: true });
    entries.sort((left, right) => comparePaths(left.name, right.name));

    for (const entry of entries) {
      const entryPath = join(currentPath, entry.name);

      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.isFile()) {
        files.push({
          bytes: (await stat(entryPath)).size,
          relativePath: normalizePath(relative(root, entryPath)),
        });
      }
    }
  }

  await visit(root);
  files.sort((left, right) => comparePaths(left.relativePath, right.relativePath));

  return files;
}

export function readJsonSync(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJsonSync(path, value) {
  writeFileSync(path, prettyJson(value));
}
