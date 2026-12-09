import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

async function run(args) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: packageRoot, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${args.join(" ")} exited with ${signal ?? code}`)),
    );
  });
}

await run(["./scripts/check-bin-runtime-dependencies.mjs"]);
if (!process.env.TURBO_HASH) {
  await run(["./scripts/build-js.mjs"]);
}
await run(["./scripts/copy-docs.mjs"]);
await run(["../../scripts/copy-package-license.mjs", "."]);
await run(["../../scripts/stage-package.mjs", "."]);
await run(["./scripts/prune-declarations.mjs", ".package"]);
