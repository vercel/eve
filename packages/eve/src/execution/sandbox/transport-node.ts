import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isErrnoCode } from "#shared/guards.js";

export const createSandboxProviderIdentity = (value: unknown): string =>
  createHash("sha256").update(serializeIdentity(value, new WeakSet())).digest("hex");

function serializeIdentity(value: unknown, seen: WeakSet<object>): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "undefined") return "undefined";
  if (typeof value === "function") return `function:${value.toString()}`;
  if (Array.isArray(value)) return `[${value.map((e) => serializeIdentity(e, seen)).join(",")}]`;
  if (typeof value !== "object") {
    throw new Error(`Unsupported sandbox provider identity value: ${typeof value}`);
  }
  if (seen.has(value)) throw new Error("Sandbox provider identity values cannot be circular.");
  seen.add(value);
  const result = `{${Object.entries(value)
    .filter(([, e]) => e !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, e]) => `${JSON.stringify(k)}:${serializeIdentity(e, seen)}`)
    .join(",")}}`;
  seen.delete(value);
  return result;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function publishDirectoryAtomically(
  targetPath: string,
  populate: (tempDir: string) => Promise<void>,
): Promise<boolean> {
  const tempDir = `${targetPath}.${randomUUID()}.tmp`;
  let published = false;
  try {
    await populate(tempDir);
    await mkdir(dirname(targetPath), { recursive: true });
    try {
      await rename(tempDir, targetPath);
      published = true;
      return true;
    } catch (error) {
      if (await pathExists(targetPath)) return false;
      throw error;
    }
  } finally {
    if (!published) await rm(tempDir, { force: true, recursive: true }).catch(() => {});
  }
}

export const copyDirectoryAtomically = async (src: string, dst: string): Promise<void> => {
  await publishDirectoryAtomically(dst, (tmp) =>
    cp(src, tmp, { recursive: true, verbatimSymlinks: true }),
  );
};

export async function touchDirectory(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}

export const resolveLocalProviderPath = (
  cacheDir: string,
  provider: string,
  kind: "sessions" | "templates",
  key?: string,
): string =>
  key === undefined ? join(cacheDir, provider, kind) : join(cacheDir, provider, kind, key);

export const LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS = 15 * 60 * 1000;
export const LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT = 5;

export function selectStaleTemplateEntries<T extends { readonly mtimeMs: number }>(
  entries: readonly T[],
  input: { readonly now: number; readonly recentWindowMs: number; readonly retainCount: number },
): T[] {
  return [...entries]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .filter((e, i) => i >= input.retainCount && input.now - e.mtimeMs > input.recentWindowMs);
}

export async function scanTemplateDirectory(directory: string, kind: "directory" | "file") {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  return await Promise.all(
    entries
      .filter((e) => (kind === "file" ? e.isFile() : e.isDirectory()))
      .map(async (e) => {
        const path = join(directory, e.name);
        return { mtimeMs: (await stat(path)).mtimeMs, name: e.name, path };
      }),
  );
}
