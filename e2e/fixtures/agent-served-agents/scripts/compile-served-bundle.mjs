import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { compilePortableBundle } from "eve/bundle";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, ".served-build");

await rm(outDir, { force: true, recursive: true });
await compilePortableBundle({
  outDir,
  prewarmSandboxes: false,
  startPath: join(root, "served-agent"),
});

const files = {};
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collect(path);
    else files[relative(join(outDir, ".eve"), path)] = (await readFile(path)).toString("base64");
  }
}
await collect(join(outDir, ".eve"));

await writeFile(join(root, "served-bundle.generated.json"), JSON.stringify({ files }));
