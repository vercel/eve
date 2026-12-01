#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { pathExists } from "../core/fs.ts";

type Manager = "pnpm" | "yarn" | "npm";

const COMMANDS: Record<
  Manager,
  {
    readonly install: readonly string[];
    readonly buildWorkspace: (agentName: string) => readonly string[];
    readonly build: readonly string[];
  }
> = {
  pnpm: {
    install: ["corepack", "pnpm", "install", "--frozen-lockfile"],
    buildWorkspace: (name) => [
      "corepack",
      "pnpm",
      "--filter",
      `${name}...`,
      "run",
      "--if-present",
      "build",
    ],
    build: ["corepack", "pnpm", "run", "build"],
  },
  yarn: {
    install: ["corepack", "yarn", "install", "--immutable"],
    buildWorkspace: (name) => [
      "corepack",
      "yarn",
      "workspaces",
      "foreach",
      "-Rt",
      "--from",
      name,
      "run",
      "build",
    ],
    build: ["corepack", "yarn", "run", "build"],
  },
  npm: {
    install: ["npm", "ci", "--no-audit", "--no-fund"],
    buildWorkspace: () => ["npm", "run", "build", "--workspaces", "--if-present"],
    build: ["npm", "run", "build"],
  },
};

const [repositoryInput, ...inputs] = process.argv.slice(2);
const skipBuild = inputs[0] === "--skip-build";
const agentInputs = skipBuild ? inputs.slice(1) : inputs;
if (!repositoryInput || agentInputs.length === 0) {
  throw new Error(
    "Usage: node prepare-agent.ts <repository-root> [--skip-build] <agent-directory>...",
  );
}
const repository = resolve(repositoryInput);
const agents = agentInputs.map((input) => resolve(repository, input));
for (const agent of agents) {
  if (relative(repository, agent).startsWith("..")) {
    throw new Error("agent directory must stay in its source repository");
  }
}

const roots = new Map<string, { manager: Manager; agents: { dir: string; pkg: Package }[] }>();
for (const agent of agents) {
  const pkg = await packageJson(agent);
  const installRoot = await workspaceRoot(repository, agent);
  const group = roots.get(installRoot) ?? {
    manager: await packageManager(installRoot, (await packageJson(installRoot)).packageManager),
    agents: [],
  };
  group.agents.push({ dir: agent, pkg });
  roots.set(installRoot, group);
}

for (const [installRoot, { manager, agents: group }] of roots) {
  const commands = COMMANDS[manager];
  if (manager !== "npm") await run(["corepack", "enable"], repository);
  await run(commands.install, installRoot);
  if (skipBuild) continue;
  for (const { dir, pkg } of group) {
    const agentName = typeof pkg.name === "string" ? pkg.name : undefined;
    if (installRoot !== dir && agentName)
      await run(commands.buildWorkspace(agentName), installRoot);
    else if (typeof pkg.scripts?.build === "string") await run(commands.build, dir);
  }
}

type Package = {
  readonly name?: unknown;
  readonly packageManager?: unknown;
  readonly scripts?: Record<string, unknown>;
};

async function workspaceRoot(repositoryRoot: string, agentDir: string): Promise<string> {
  const ancestors: string[] = [];
  for (let current = agentDir; ; current = dirname(current)) {
    ancestors.unshift(current);
    if (current === repositoryRoot) break;
    if (!relative(repositoryRoot, current) || relative(repositoryRoot, current).startsWith("..")) {
      throw new Error("agent directory must stay in its source repository");
    }
  }
  for (const directory of ancestors) {
    for (const lock of [
      "pnpm-lock.yaml",
      "yarn.lock",
      "package-lock.json",
      "npm-shrinkwrap.json",
    ]) {
      if (await pathExists(join(directory, lock))) return directory;
    }
  }
  throw new Error(`no supported lockfile found between ${repositoryRoot} and ${agentDir}`);
}

async function packageManager(directory: string, declared: unknown): Promise<Manager> {
  const named = typeof declared === "string" ? /^(pnpm|yarn|npm)@/u.exec(declared)?.[1] : undefined;
  if (named) return named as Manager;
  if (await pathExists(join(directory, "pnpm-lock.yaml"))) return "pnpm";
  if (await pathExists(join(directory, "yarn.lock"))) return "yarn";
  return "npm";
}

async function packageJson(directory: string): Promise<Package> {
  try {
    return JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as Package;
  } catch (error) {
    throw new Error(`missing or invalid package.json in ${directory}`, { cause: error });
  }
}

async function run([command, ...args]: readonly string[], cwd: string): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command!, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const capture = (chunk: Buffer, destination: NodeJS.WriteStream) => {
      destination.write(chunk);
      tail = `${tail}${chunk.toString("utf8")}`.slice(-16_384);
    };
    child.stdout.on("data", (chunk: Buffer) => capture(chunk, process.stdout));
    child.stderr.on("data", (chunk: Buffer) => capture(chunk, process.stderr));
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) return resolveRun();
      const detail = tail.trim();
      reject(
        new Error(
          `${command} ${args.join(" ")} failed (${signal ?? `exit ${code}`})${detail ? `\nOutput tail:\n${detail}` : ""}`,
        ),
      );
    });
  });
}
