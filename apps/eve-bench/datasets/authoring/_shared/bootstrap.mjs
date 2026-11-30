#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const EVE_CANARY_PREFIX = "/usr/local/lib/eve-benchmark";
const JUST_BASH_VERSION = "3.6.0";
const VITEST_VERSION = "5.0.2";
const SETUP_DIR = "/tmp/eve-task-setup";

export function eveInstallSpec(packageSpec) {
  if (/^(?:https?:\/\/|file:|eve@)/u.test(packageSpec)) return packageSpec;
  return `eve@${packageSpec}`;
}

function run(cmd, args, options = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...options });
}

function runBootstrap({ startingPoint, projectDir, skipSandboxPrewarm }) {
  const packageSpec = process.env.EVE_PACKAGE_SPEC;
  if (!packageSpec) throw new Error("EVE_PACKAGE_SPEC is required");

  mkdirSync(EVE_CANARY_PREFIX, { recursive: true });
  run("npm", [
    "install",
    "--prefix",
    EVE_CANARY_PREFIX,
    "--no-save",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    "--allow-remote=all",
    eveInstallSpec(packageSpec),
  ]);

  const userAgent = execFileSync("npm", ["exec", "-c", 'printf %s "$npm_config_user_agent"'], {
    cwd: EVE_CANARY_PREFIX,
    encoding: "utf8",
  }).trim();
  if (!userAgent) throw new Error("Could not capture npm_config_user_agent");
  writeFileSync(join(EVE_CANARY_PREFIX, "user-agent"), `${userAgent}\n`);
  writeFileSync(join(EVE_CANARY_PREFIX, "package-spec"), `${packageSpec}\n`);

  const eveBinSource = join(dirname(fileURLToPath(import.meta.url)), "eve-bin.mjs");
  copyFileSync(eveBinSource, "/usr/local/bin/eve");
  chmodSync("/usr/local/bin/eve", 0o755);

  if (startingPoint === "scaffolded") {
    run("eve", ["init", ".", "--model", "openai/gpt-5.5"], {
      env: { ...process.env, AI_AGENT: "claude", EVE_INIT_PACKAGE_SPEC: packageSpec },
    });
  } else {
    if (!projectDir) throw new Error("--project-dir is required for --empty");
    let build = `npm --prefix ${projectDir} run build`;
    if (skipSandboxPrewarm) {
      build = "eve-benchmark-build";
      writeFileSync(
        "/usr/local/bin/eve-benchmark-build",
        `#!/bin/sh\ncd '${projectDir}' && exec npm exec -- eve build --skip-sandbox-prewarm\n`,
      );
      chmodSync("/usr/local/bin/eve-benchmark-build", 0o755);
    }
    writeFileSync(
      "package.json",
      `${JSON.stringify(
        {
          private: true,
          scripts: { typecheck: `npm --prefix ${projectDir} run typecheck`, build },
        },
        null,
        2,
      )}\n`,
    );
  }

  run("npm", [
    "install",
    "--save-dev",
    "--save-exact",
    "--no-audit",
    "--no-fund",
    `just-bash@${JUST_BASH_VERSION}`,
    `vitest@${VITEST_VERSION}`,
  ]);

  const caseSetup = join(SETUP_DIR, "case-setup.mjs");
  if (existsSync(caseSetup)) {
    run(process.execPath, [caseSetup], { env: { ...process.env, EVE_PACKAGE_SPEC: packageSpec } });
  }

  if (startingPoint === "scaffolded") {
    run("npm", ["run", "typecheck"]);
    run("npm", ["run", "build"]);
  }

  run("git", ["init", "--quiet"]);
  run("git", ["config", "user.name", "eve-bench"]);
  run("git", ["config", "user.email", "eve-bench@example.invalid"]);
  run("git", ["add", "."]);
  run("git", ["commit", "--quiet", "-m", "Initial authoring workspace"]);

  const evalDir = process.env.EVE_AUTHORING_EVAL_DIRECTORY;
  if (evalDir) {
    rmSync(join(evalDir, "world-events.jsonl"), { force: true });
    rmSync(join(evalDir, "vercel-state.json"), { force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      scaffolded: { type: "boolean", default: false },
      empty: { type: "boolean", default: false },
      "project-dir": { type: "string" },
      "skip-sandbox-prewarm": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.scaffolded === values.empty) {
    throw new Error("Pass exactly one of --scaffolded or --empty");
  }
  runBootstrap({
    startingPoint: values.scaffolded ? "scaffolded" : "empty",
    projectDir: values["project-dir"],
    skipSandboxPrewarm: values["skip-sandbox-prewarm"],
  });
}
