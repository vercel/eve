import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

/**
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Turbopack additional roots for a workspace Next.js app.
 *
 * With `virtualStoreType: global`, pnpm links `next` from
 * `<virtualStoreDir>/@/next/<version>/<hash>/node_modules/next`, outside the
 * repository, and Turbopack only follows symlinks into declared roots. Returns
 * no roots when `next` resolves inside the repository (the project store) or
 * does not match pnpm's global virtual store layout.
 *
 * @param {string} appDir The Next.js app directory.
 * @returns {Record<string, { path: string }>}
 */
export function turbopackAdditionalRoots(appDir) {
  const nextDir = realpathSync(join(appDir, "node_modules/next"));
  if (isInside(repoRoot, nextDir)) return {};
  if (
    basename(nextDir) !== "next" ||
    basename(resolve(nextDir, "..")) !== "node_modules" ||
    basename(resolve(nextDir, "../../../..")) !== "next" ||
    basename(resolve(nextDir, "../../../../..")) !== "@"
  ) {
    return {};
  }
  const virtualStoreRoot = resolve(nextDir, "../../../../../..");
  if (isInside(repoRoot, virtualStoreRoot) || isInside(virtualStoreRoot, repoRoot)) return {};
  return { pnpmGlobalVirtualStore: { path: virtualStoreRoot } };
}
