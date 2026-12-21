import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { copyRuntimeAssets } from "./copy-runtime-assets.mjs";
import { hasBuildPrerequisites, syncExtensions } from "./sync-extensions.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);

async function run(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: packageRoot, stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? code}`)),
    );
  });
}

function runNode(args) {
  return run(process.execPath, args);
}

function runPnpm(args, options = {}) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath !== undefined && npmExecPath.toLowerCase().includes("pnpm")) {
    const extension = extname(npmExecPath).toLowerCase();
    if (extension === ".cjs" || extension === ".js") {
      return run(process.execPath, [npmExecPath, ...args], options);
    }
    return run(npmExecPath, args, { shell: process.platform === "win32", ...options });
  }
  return run("pnpm", args, { shell: process.platform === "win32", ...options });
}

async function computeTarballStamp(root) {
  const hash = createHash("sha256");
  const addFile = async (relativePath) => {
    hash.update(relativePath);
    hash.update("\0");
    hash.update(await readFile(join(root, relativePath)));
    hash.update("\0");
  };
  await addFile("package.json");
  await addFile(".package/package.json");
  for (const dir of ["bin", "dist"]) {
    const entries = (await readdir(join(root, dir), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
      .sort();
    for (const file of entries) {
      await addFile(file);
    }
  }
  return hash.digest("hex");
}

if (!process.env.TURBO_HASH || !(await hasBuildPrerequisites())) {
  await syncExtensions();
}

await rm(new URL("../dist", import.meta.url), { recursive: true, force: true });
await rm(new URL("../.vendor-facades.json", import.meta.url), { force: true });

const results = await Promise.allSettled([
  runNode([
    join(dirname(require.resolve("typescript/package.json")), "bin", "tsc"),
    "-p",
    "tsconfig.build.json",
  ]),
  runNode(["--conditions=eve-source", "./scripts/build-rolldown.mjs"]),
  runNode(["../../scripts/copy-package-license.mjs", "."]),
  runNode(["./scripts/copy-docs.mjs", "--from-source"]),
]);
const errors = results
  .filter((result) => result.status === "rejected")
  .map((result) => result.reason);
if (errors.length > 0) throw new AggregateError(errors, "Failed to build eve.");

await copyRuntimeAssets();
await runNode(["./scripts/stamp-version-tokens.mjs"]);
await runNode(["./scripts/check-bin-runtime-dependencies.mjs"]);
await runNode(["./scripts/smoke-vendor.mjs"]);
await runNode(["../../scripts/stage-package.mjs", "."]);
await runNode(["./scripts/prune-declarations.mjs", ".package"]);

if (
  process.platform !== "win32" &&
  process.env.npm_lifecycle_event !== "prepack" &&
  process.env.EVE_SKIP_PACK !== "1"
) {
  await runPnpm(["pack", "--config.ignore-scripts=true", "--out", "eve.tgz"], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  await writeFile(
    join(packageRoot, ".package", ".eve-tarball-stamp"),
    `${await computeTarballStamp(packageRoot)}\n`,
  );
}
