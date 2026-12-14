import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Turbopack additional roots for a workspace Next.js app.
 *
 * With `virtualStoreType: global`, pnpm links packages from
 * `<store>/links/@/<name>/<version>/<hash>/node_modules/<name>`, outside the
 * repository, and Turbopack only follows symlinks into declared roots. Returns
 * no roots when `next` resolves inside the repository (the project store).
 *
 * @param {string} appDir The Next.js app directory.
 * @returns {Record<string, { path: string }>}
 */
export function turbopackAdditionalRoots(appDir) {
  const nextDir = realpathSync(join(appDir, "node_modules/next"));
  const fromRepo = relative(repoRoot, nextDir);
  if (!fromRepo.startsWith("..") && !isAbsolute(fromRepo)) return {};
  return { pnpmGlobalVirtualStore: { path: resolve(nextDir, "../../../../../..") } };
}
