#!/usr/bin/env node
import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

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

const prepared = await Promise.all(
  agents.map(async (agent) => ({
    agent,
    agentPackage: await packageJson(agent),
    installRoot: await workspaceRoot(repository, agent),
  })),
);
const roots = new Map<string, { manager: "pnpm" | "yarn" | "npm"; agents: typeof prepared }>();
for (const item of prepared) {
  const group = roots.get(item.installRoot) ?? {
    manager: await packageManager(
      item.installRoot,
      (await packageJson(item.installRoot)).packageManager,
    ),
    agents: [],
  };
  group.agents.push(item);
  roots.set(item.installRoot, group);
}

for (const [installRoot, group] of roots) {
  if (group.manager === "pnpm" || group.manager === "yarn") {
    await run("corepack", ["enable"], repository);
  }
  if (group.manager === "pnpm") {
    await run("corepack", ["pnpm", "install", "--frozen-lockfile"], installRoot);
  } else if (group.manager === "yarn") {
    await run("corepack", ["yarn", "install", "--immutable"], installRoot);
  } else {
    await run("npm", ["ci", "--no-audit", "--no-fund"], installRoot);
  }

  // Eve's native harness builds isolated app copies and only needs dependencies.
  if (skipBuild) continue;
  for (const { agent, agentPackage } of group.agents) {
    const agentName = typeof agentPackage.name === "string" ? agentPackage.name : undefined;
    if (installRoot !== agent && agentName) {
      if (group.manager === "pnpm") {
        await run(
          "corepack",
          ["pnpm", "--filter", `${agentName}...`, "run", "--if-present", "build"],
          installRoot,
        );
      } else if (group.manager === "yarn") {
        await run(
          "corepack",
          ["yarn", "workspaces", "foreach", "-Rt", "--from", agentName, "run", "build"],
          installRoot,
        );
      } else {
        await run("npm", ["run", "build", "--workspaces", "--if-present"], installRoot);
      }
    } else if (hasScript(agentPackage, "build")) {
      if (group.manager === "pnpm") await run("corepack", ["pnpm", "run", "build"], agent);
      else if (group.manager === "yarn") await run("corepack", ["yarn", "run", "build"], agent);
      else await run("npm", ["run", "build"], agent);
    }
  }
}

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
    if (await hasLock(directory)) return directory;
  }
  throw new Error(`no supported lockfile found between ${repositoryRoot} and ${agentDir}`);
}

async function hasLock(directory: string): Promise<boolean> {
  for (const name of ["pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json"]) {
    try {
      await access(join(directory, name));
      return true;
    } catch {}
  }
  return false;
}

async function packageManager(
  directory: string,
  declared: unknown,
): Promise<"pnpm" | "yarn" | "npm"> {
  if (typeof declared === "string") {
    if (declared.startsWith("pnpm@")) return "pnpm";
    if (declared.startsWith("yarn@")) return "yarn";
    if (declared.startsWith("npm@")) return "npm";
  }
  try {
    await access(join(directory, "pnpm-lock.yaml"));
    return "pnpm";
  } catch {}
  try {
    await access(join(directory, "yarn.lock"));
    return "yarn";
  } catch {}
  return "npm";
}

async function packageJson(directory: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
  } catch (error) {
    throw new Error(`missing or invalid package.json in ${directory}`, { cause: error });
  }
}

function hasScript(pkg: Record<string, unknown>, name: string): boolean {
  return (
    typeof pkg.scripts === "object" &&
    pkg.scripts !== null &&
    typeof (pkg.scripts as Record<string, unknown>)[name] === "string"
  );
}

async function run(command: string, args: string[], cwd: string): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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
