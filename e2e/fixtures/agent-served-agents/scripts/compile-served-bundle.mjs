import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { compilePortableBundle } from "eve/bundle";

const root = fileURLToPath(new URL("..", import.meta.url));
const VERSIONS = ["1", "2"];

async function collect(directory, base, files) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collect(path, base, files);
    else files[relative(base, path)] = (await readFile(path)).toString("base64");
  }
}

const versions = {};
for (const version of VERSIONS) {
  const source = join(root, `.served-src-${version}`);
  const outDir = join(root, `.served-build-${version}`);
  await rm(source, { force: true, recursive: true });
  await rm(outDir, { force: true, recursive: true });
  await cp(join(root, "served-agent"), source, { recursive: true });
  await writeFile(join(source, "version.ts"), `export const SERVED_VERSION = "${version}";\n`);
  await compilePortableBundle({ outDir, prewarmSandboxes: false, startPath: source });
  const files = {};
  await collect(join(outDir, ".eve"), join(outDir, ".eve"), files);
  versions[version] = files;
  await rm(source, { force: true, recursive: true });
}

await writeFile(join(root, "served-bundle.generated.json"), JSON.stringify({ versions }));
