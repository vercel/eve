import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLE_FORMAT_VERSION, compilePortableBundle } from "eve/bundle";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = await mkdtemp(join(tmpdir(), "eve-bundle-out-"));

// 1. Compile the app. The bundle lands in `<outDir>/.eve/compile` and names no path from this machine.
const bundle = await compilePortableBundle({
  startPath: appRoot,
  outDir,
  prewarmSandboxes: false,
  log: (message) => console.log(message),
});
console.log(
  `Compiled "${bundle.agentName}" as format ${bundle.bundleFormatVersion} into ${bundle.compileDirectoryPath}`,
);

// 2. Move it to a directory the app has never been in. A runner needs only the compiled
// directory, a package.json, and `eve` installed in node_modules.
const runRoot = await mkdtemp(join(tmpdir(), "eve-bundle-run-"));
await mkdir(join(runRoot, "node_modules"), { recursive: true });
const evePackageRoot = dirname(createRequire(import.meta.url).resolve("eve/package.json"));
await symlink(evePackageRoot, join(runRoot, "node_modules", "eve"), "junction");
await cp(join(outDir, ".eve"), join(runRoot, ".eve"), { recursive: true });
await writeFile(join(runRoot, "package.json"), '{"name":"bundle-runner","type":"module"}\n');

// 3. Check what a runner checks before it loads the bundle: the format version.
const metadata = JSON.parse(
  await readFile(join(runRoot, ".eve", "compile", "compile-metadata.json"), "utf8"),
) as { bundleFormatVersion?: number };
if (metadata.bundleFormatVersion !== BUNDLE_FORMAT_VERSION) {
  throw new Error(
    `Bundle format ${metadata.bundleFormatVersion} does not match this eve release (${BUNDLE_FORMAT_VERSION}). Recompile it.`,
  );
}

// 4. The entry file holds bare package imports only, so it loads from any directory.
const entry = await readFile(join(runRoot, ".eve", "compile", "agent-entry.mjs"), "utf8");
for (const hostPath of [appRoot, evePackageRoot]) {
  if (entry.includes(hostPath)) throw new Error(`The bundle names the host path ${hostPath}.`);
}
console.log(
  `Relocated to ${runRoot}: format ${metadata.bundleFormatVersion}, no host paths in agent-entry.mjs`,
);

await rm(outDir, { force: true, recursive: true });
await rm(runRoot, { force: true, recursive: true });
