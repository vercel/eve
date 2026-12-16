import { spawn } from "node:child_process";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { copyCompiledAssets } from "./copy-compiled-assets.mjs";
import { copyRuntimeAssets } from "./copy-runtime-assets.mjs";
import { hasBuildPrerequisites } from "./sync-extensions.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const monorepoRoot = fileURLToPath(new URL("../../..", import.meta.url));

async function copyRawDocs() {
  const packageDocsDir = join(packageRoot, "docs");
  const oldDistDocsDir = join(packageRoot, "dist", "docs");
  await rm(packageDocsDir, { recursive: true, force: true });
  await rm(oldDistDocsDir, { recursive: true, force: true });
  await cp(join(monorepoRoot, "docs"), packageDocsDir, { recursive: true });
}

async function run(args) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: packageRoot, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${args.join(" ")} exited with ${signal ?? code}`)),
    );
  });
}

if (!(await hasBuildPrerequisites())) {
  await run(["./scripts/vendor-compiled.mjs"]);
}

await rm(new URL("../dist", import.meta.url), { recursive: true, force: true });

const results = await Promise.allSettled([
  run(["--conditions=eve-source", "./scripts/build-rolldown.mjs"]),
  copyCompiledAssets(),
  copyRawDocs(),
]);

const errors = results
  .filter((result) => result.status === "rejected")
  .map((result) => result.reason);
if (errors.length > 0) throw new AggregateError(errors, "Failed to build eve runtime.");

await copyRuntimeAssets();
await run(["./scripts/stamp-version-tokens.mjs"]);
