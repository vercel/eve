import { copyFile, cp, mkdir, realpath, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixtureRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSIONS = ["gizmo-extension", "gadget-extension"];

await Promise.all(
  EXTENSIONS.map(async (name) => {
    const sourceRoot = resolve(fixtureRoot, "..", name);
    const sourceDist = join(sourceRoot, "dist");
    await stat(sourceDist).catch(() => {
      throw new Error(
        `Missing built dist directory at ${sourceDist}. Run "pnpm --filter ${name} build" first.`,
      );
    });
    const installedPath = join(fixtureRoot, "node_modules", name);
    const targetRoot = await realpath(installedPath);
    const targetDist = join(targetRoot, "dist");
    const targetPackageJson = join(targetRoot, "package.json");
    await mkdir(targetRoot, { recursive: true });
    await rm(targetDist, { recursive: true, force: true });
    await cp(sourceDist, targetDist, { recursive: true });
    await rm(targetPackageJson, { force: true });
    await copyFile(join(sourceRoot, "package.json"), targetPackageJson);
  }),
);
