// Stages a package's publishable files, manifest (catalog references resolved,
// pack lifecycle scripts removed), and release notes into `<package>/.package`.
//
//   node scripts/stage-package.mjs [package-dir]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveCatalogReferences } from "./package-catalog.mjs";

const root = resolve(process.argv[2] ?? ".");
if (
  process.env.npm_lifecycle_event === "prepack" &&
  (process.env.npm_config_user_agent ?? "").startsWith("npm/")
) {
  throw new Error(
    "Run pnpm pack in the package directory, or npm pack in the staged .package directory.",
  );
}
const target = join(root, ".package");
const marker = ".eve-package-stage";
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const staging = await mkdtemp(join(root, ".package-staging-"));
try {
  for (const name of new Set([
    ...manifest.files.filter((file) => !file.startsWith("!")),
    "README.md",
    "LICENSE",
  ])) {
    if (name === "CHANGELOG.md") continue;
    if (!/^[\w./-]+$/u.test(name) || name.startsWith("/") || name.split("/").includes("..")) {
      throw new Error(`Cannot stage package file pattern ${JSON.stringify(name)}.`);
    }
    try {
      await cp(join(root, name), join(staging, name), { recursive: true });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const { manifest: resolvedManifest } = await resolveCatalogReferences(root, manifest);
  const stagedManifest = {
    ...resolvedManifest,
    files: [...new Set([...manifest.files, "!dist/CHANGELOG.md", "CHANGELOG.md"])],
    publishConfig: { ...manifest.publishConfig },
    scripts: { ...manifest.scripts },
  };
  delete stagedManifest.publishConfig.directory;
  delete stagedManifest.publishConfig.linkDirectory;
  delete stagedManifest.scripts.prepack;
  delete stagedManifest.scripts.postpack;
  await writeFile(join(staging, "package.json"), `${JSON.stringify(stagedManifest, null, 2)}\n`);
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, "write-package-changelog.mjs"), root, staging],
    { stdio: "inherit" },
  );
  await writeFile(join(staging, marker), "");
  if (existsSync(target)) {
    if (!existsSync(join(target, marker))) {
      throw new Error(`Refusing to overwrite unmanaged package staging directory ${target}.`);
    }
    await rm(target, { recursive: true });
  }
  await rename(staging, target);
} finally {
  await rm(staging, { recursive: true, force: true });
}
