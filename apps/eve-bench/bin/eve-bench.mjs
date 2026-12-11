#!/usr/bin/env node
// `eve-bench` entry point. `eve-bench run -a <harness[,harness]> [...]` (also reachable as bare
// `eve-bench -a ...` / `eve-bench --harness ...`) runs harnesses with CI defaults; everything
// else is the capable CLI.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Which script handles this invocation: the run wrapper or the capable CLI.
 * @param {readonly string[]} argv
 */
export function route(argv) {
  const [command, ...rest] = argv;
  if (command === "run") return { script: "./run.mjs", args: rest };
  if (command === "-a" || command === "--harness") return { script: "./run.mjs", args: argv };
  return { script: "../src/surfaces/cli.ts", args: argv };
}

// `npm link` runs this through a symlink; import.meta.url is the resolved file, argv[1] is not.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const target = route(process.argv.slice(2));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(target.script, import.meta.url)), ...target.args],
    { stdio: "inherit" },
  );
  child.once("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
