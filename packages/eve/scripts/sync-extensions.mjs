import { existsSync, readFileSync } from "node:fs";
import { access, cp, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const { eve } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 60_000;
const LOCK_RETRY_MS = 50;

export const builtInExtensions = Object.entries(eve.builtInExtensions ?? {})
  .filter(([, { dist }]) => !dist.startsWith("./dist/src/self-modification/"))
  .map(([subpath, { dist }]) => {
    const name = basename(subpath);
    const source = join(packageRoot, "..", `eve-${name}`, "extension");
    if (!existsSync(source)) {
      throw new Error(`Missing source directory for built-in extension "${subpath}" at ${source}.`);
    }
    return {
      name,
      source,
      target: join(packageRoot, dist.replace(/^\.\/dist\//u, "")),
    };
  });

export const buildPrerequisitePaths = builtInExtensions.map(({ target }) => target);

export async function hasBuildPrerequisites() {
  try {
    await Promise.all(buildPrerequisitePaths.map((path) => access(path)));
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${LOCK_TIMEOUT_MS}ms acquiring extension lock at ${lockPath}.`,
        );
      }
      await delay(LOCK_RETRY_MS);
    }
  }
}

async function releaseLock(lockPath) {
  await rm(lockPath, { force: true });
}

export async function syncExtensions() {
  for (const extension of builtInExtensions) await syncExtension(extension);
}

async function syncExtension({ name, source, target }) {
  const lockPath = join(packageRoot, ".generated", `${name}-extension.lock`);
  await mkdir(dirname(lockPath), { recursive: true });
  await acquireLock(lockPath);
  try {
    if (await sameTree(source, target)) return;
    await rm(target, { recursive: true, force: true });
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { recursive: true });
  } finally {
    await releaseLock(lockPath);
  }
}

async function sameTree(left, right) {
  const [leftFiles, rightFiles] = await Promise.all([listFiles(left), listFiles(right)]);
  if (rightFiles === null || leftFiles.length !== rightFiles.length) return false;
  for (const [index, file] of leftFiles.entries()) {
    if (file !== rightFiles[index]) return false;
    const [a, b] = await Promise.all([readFile(join(left, file)), readFile(join(right, file))]);
    if (!a.equals(b)) return false;
  }
  return true;
}

async function listFiles(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => null);
  if (entries === null) return null;
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await syncExtensions();
}
