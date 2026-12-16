import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type HashInput = string | Uint8Array | { readonly dir: string } | { readonly file: string };

const BUNDLE_LOCK_POLL_MS = 50;
const BUNDLE_LOCK_TIMEOUT_MS = 20 * 60 * 1000;

export async function buildBundle(
  cacheDir: string,
  key: string,
  build: (dir: string) => Promise<void>,
): Promise<string> {
  const bundlesDir = join(cacheDir, "bundles");
  const bundleDir = join(bundlesDir, key);
  const complete = join(bundleDir, ".complete");
  if (await exists(complete)) return bundleDir;

  await mkdir(bundlesDir, { recursive: true });
  const lock = `${bundleDir}.lock`;
  const startedAt = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      if (await exists(complete)) return bundleDir;
      if (Date.now() - startedAt >= BUNDLE_LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for bundle build lock: ${key}`);
      }
      await new Promise((resolve) => setTimeout(resolve, BUNDLE_LOCK_POLL_MS));
    }
  }
  let completed = false;
  try {
    if (await exists(complete)) return bundleDir;
    await rm(bundleDir, { recursive: true, force: true });
    await mkdir(bundleDir, { recursive: true });
    await build(bundleDir);
    await writeFile(complete, "ready\n");
    completed = true;
    return bundleDir;
  } finally {
    if (!completed && !(await exists(complete))) {
      await rm(bundleDir, { recursive: true, force: true });
    }
    await rm(lock, { recursive: true, force: true });
  }
}

export async function hashInputs(...inputs: readonly HashInput[]): Promise<string> {
  const hash = createHash("sha256");
  for (const input of inputs) {
    if (typeof input === "string" || input instanceof Uint8Array) {
      hash.update(input);
    } else if ("file" in input) {
      await hashFile(hash, input.file);
    } else {
      for (const file of await listFiles(input.dir)) {
        hash.update(file);
        await hashFile(hash, join(input.dir, file));
      }
    }
  }
  return hash.digest("hex");
}

export async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(join(dir, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files;
}

export async function hashFile(hash: Hash, path: string): Promise<void> {
  for await (const chunk of createReadStream(path)) hash.update(chunk);
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
