#!/usr/bin/env node
// Scaffolds a multi-agent project from the packed checkout of eve in a temporary
// directory, with an isolated HOME and the public npm registry.
//
//   node scripts/repro-multi-agent-init.mjs [project-name]
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonSync as readJson } from "./lib/files.mjs";
import { repoRoot } from "./lib/maintenance.mjs";

const evePackageRoot = join(repoRoot, "packages", "eve");
const projectName = process.argv[2] ?? "my-project";
const run = (command, args, options) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) return resolvePromise();
      reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? `code ${code}`}.`));
    });
  });

if (process.argv.length > 3 || projectName.startsWith("-")) {
  console.error("Usage: node scripts/repro-multi-agent-init.mjs [project-name]");
  process.exitCode = 1;
} else {
  const packageVersion = readJson(join(evePackageRoot, "package.json")).version;
  if (typeof packageVersion !== "string")
    throw new Error("packages/eve/package.json has no version.");

  const tempRoot = await mkdtemp(join(tmpdir(), "eve-multi-agent-init-"));
  const packDirectory = await mkdtemp(join(tmpdir(), "eve-multi-agent-pack-"));
  const homeDirectory = await mkdtemp(join(tmpdir(), "eve-multi-agent-home-"));
  const target = join(tempRoot, projectName);
  await writeFile(join(homeDirectory, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  try {
    await run("pnpm", ["pack", "--pack-destination", packDirectory], { cwd: evePackageRoot });
    const env = {
      ...process.env,
      EVE_INIT_PACKAGE_SPEC: `file:${join(packDirectory, `eve-${packageVersion}.tgz`)}`,
      HOME: homeDirectory,
      npm_config_globalconfig: "/dev/null",
      npm_config_registry: "https://registry.npmjs.org",
      npm_config_userconfig: join(homeDirectory, ".npmrc"),
    };
    const eve = join(evePackageRoot, "bin", "eve.js");
    await run(process.execPath, [eve, "init", target, "--agents", "researcher,bug-finder"], {
      cwd: tempRoot,
      env,
    });
    console.log(`\nCreated test workspace: ${target}`);
  } finally {
    await Promise.all([
      rm(packDirectory, { force: true, recursive: true }),
      rm(homeDirectory, { force: true, recursive: true }),
    ]);
  }
}
