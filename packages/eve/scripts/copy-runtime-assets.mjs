import { cp, mkdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { builtInExtensions } from "./sync-extensions.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const runtimeAssetDirs = ["src/cli/commands/agent-prompt"];
const extensionAssetDirs = builtInExtensions.map(({ target }) => relative(packageRoot, target));
const runtimeAssetFiles = ["src/public/workflow-modules.d.ts"];

export async function copyRuntimeAssets() {
  for (const relativePath of [...runtimeAssetDirs, ...runtimeAssetFiles]) {
    const destinationPath = join(packageRoot, "dist", relativePath);
    await mkdir(dirname(destinationPath), { recursive: true });
    await cp(join(packageRoot, relativePath), destinationPath, { recursive: true });
  }
  for (const relativePath of extensionAssetDirs) {
    await cp(join(packageRoot, relativePath), join(packageRoot, "dist", relativePath), {
      recursive: true,
      filter: (path) => !/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u.test(path),
    });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await copyRuntimeAssets();
}
