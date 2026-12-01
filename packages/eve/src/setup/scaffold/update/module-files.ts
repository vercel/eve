import { readdir } from "node:fs/promises";
import { join } from "node:path";

export const SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS = [
  ".cts",
  ".mts",
  ".cjs",
  ".mjs",
  ".ts",
  ".js",
] as const;

export function getSupportedModuleBaseName(name: string): string | null {
  for (const extension of SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS) {
    if (name.endsWith(extension) && name.length > extension.length) {
      return name.slice(0, -extension.length);
    }
  }

  return null;
}

export function matchesSupportedModuleBaseName(name: string, baseName: string): boolean {
  return getSupportedModuleBaseName(name) === baseName;
}

export async function listAuthoredModuleNames(
  root: string,
  directory: string,
  baseName: string,
): Promise<string[]> {
  const moduleRoot = join(root, directory);
  let entries;
  try {
    entries = await readdir(moduleRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const names: string[] = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      const moduleBaseName = getSupportedModuleBaseName(entry.name);
      if (moduleBaseName !== null) names.push(moduleBaseName);
      continue;
    }
    if (!entry.isDirectory()) continue;
    try {
      const inner = await readdir(join(moduleRoot, entry.name));
      if (inner.some((fileName) => matchesSupportedModuleBaseName(fileName, baseName))) {
        names.push(entry.name);
      }
    } catch {}
  }

  return names.sort();
}
