import { readdir, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import { classifyAgentRootEntry, getDirectoryEntryType } from "#discover/filesystem.js";
import { parseProjectName, PROJECT_NAME_ERROR } from "#setup/project-name.js";

import type { InitFailurePolicy } from "./init-recovery.js";
import { InitTargetError } from "./init-telemetry.js";

const ENVIRONMENT_ONLY_ENTRIES = new Set([
  ".DS_Store",
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  ".git",
  ".idea",
  ".vscode",
]);

type InitTarget =
  | {
      kind: "existing";
      projectPath: string;
    }
  | {
      createInPlace: boolean;
      failurePolicy: InitFailurePolicy;
      kind: "fresh";
      overwriteExisting: boolean;
      preservedEntries: readonly string[];
      projectName: string;
      projectPath: string;
    };

interface ResolveInitTargetInput {
  parentDirectory: string;
  target: string | undefined;
}

async function pathKind(path: string): Promise<"directory" | "missing" | "other"> {
  const stats = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stats === undefined) return "missing";
  return stats.isDirectory() ? "directory" : "other";
}

function isEnvironmentOnly(entries: readonly string[]): boolean {
  return entries.every((entry) => ENVIRONMENT_ONLY_ENTRIES.has(entry));
}

const DEFINITIVE_AGENT_ROOT_KINDS = new Set([
  "agent-config-module",
  "instructions-directory",
  "instructions-markdown",
  "instructions-module",
  "system-markdown",
  "system-module",
]);

async function isAgentRoot(
  directory: string,
  mode: "any" | "flat-package" | "strict" = "any",
): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.some((entry) => {
    const kind = classifyAgentRootEntry(entry.name, getDirectoryEntryType(entry));
    if (mode === "strict") return DEFINITIVE_AGENT_ROOT_KINDS.has(kind);
    if (mode === "flat-package" && kind === "hooks-directory") return false;
    return kind !== "unknown" && kind !== "ignored-directory" && kind !== "lib-directory";
  });
}

async function hasEvePackageDependency(projectPath: string): Promise<boolean> {
  const raw = await readFile(resolve(projectPath, "package.json"), "utf8").catch(() => undefined);
  if (raw === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return false;
    const pkg = parsed as Record<string, unknown>;
    return ["dependencies", "devDependencies", "peerDependencies"].some((field) => {
      const deps = pkg[field];
      return typeof deps === "object" && deps !== null && "eve" in deps;
    });
  } catch {
    return false;
  }
}

async function isExistingEveProject(
  projectPath: string,
  entries: readonly string[],
): Promise<boolean> {
  if (await isAgentRoot(projectPath, "strict")) return true;
  if (
    entries.includes("package.json") &&
    (await hasEvePackageDependency(projectPath)) &&
    (await isAgentRoot(projectPath, "flat-package"))
  ) {
    return true;
  }
  if (
    (entries.includes("package.json") || entries.includes("vercel.json")) &&
    entries.includes("agent") &&
    (await isAgentRoot(resolve(projectPath, "agent")))
  ) {
    return true;
  }
  if (!entries.includes("agents")) return false;
  const agentDirectories = await readdir(resolve(projectPath, "agents"), {
    withFileTypes: true,
  }).catch(() => []);
  if (!entries.includes("package.json")) return false;
  for (const entry of agentDirectories) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const agentRoot = resolve(projectPath, "agents", entry.name);
    if ((await pathKind(resolve(agentRoot, "agent"))) === "directory") return true;
    if (await isAgentRoot(agentRoot)) return true;
  }
  return false;
}

const MAX_LISTED_BLOCKING_ENTRIES = 5;

function listEntries(entries: readonly string[]): string {
  const visible = entries.slice(0, MAX_LISTED_BLOCKING_ENTRIES).map((entry) => `  - ${entry}`);
  if (entries.length > MAX_LISTED_BLOCKING_ENTRIES) {
    visible.push(`  - and ${entries.length - MAX_LISTED_BLOCKING_ENTRIES} more`);
  }
  return visible.join("\n");
}

function assertTargetStaysWithinParent(
  parentPath: string,
  target: string | undefined,
  projectPath: string,
): void {
  if (target === undefined || isAbsolute(target)) return;
  const relativeTarget = relative(parentPath, projectPath);
  if (relativeTarget === ".." || relativeTarget.startsWith(`..${sep}`)) {
    throw new InitTargetError("target_invalid", PROJECT_NAME_ERROR);
  }
}

export async function resolveInitTarget(input: ResolveInitTargetInput): Promise<InitTarget> {
  const parentPath = resolve(input.parentDirectory);
  const projectPath = resolve(parentPath, input.target ?? ".");
  assertTargetStaysWithinParent(parentPath, input.target, projectPath);
  const createInPlace = projectPath === parentPath;
  let kind: Awaited<ReturnType<typeof pathKind>>;
  try {
    kind = await pathKind(projectPath);
  } catch (error) {
    throw new InitTargetError(
      "target_filesystem",
      `Could not access the initialization target: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (kind === "other") {
    throw new InitTargetError(
      "target_invalid",
      `Cannot initialize an agent because "${projectPath}" is not a directory.`,
    );
  }

  if (kind === "missing") {
    let projectName: string;
    try {
      projectName = parseProjectName(basename(projectPath));
    } catch (error) {
      throw new InitTargetError(
        "target_invalid",
        error instanceof Error ? error.message : String(error),
      );
    }
    return {
      createInPlace: false,
      failurePolicy: "remove",
      kind: "fresh",
      overwriteExisting: false,
      preservedEntries: [],
      projectName,
      projectPath,
    };
  }

  let entries: string[];
  try {
    entries = (await readdir(projectPath)).sort();
  } catch (error) {
    throw new InitTargetError(
      "target_filesystem",
      `Could not read the initialization target: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (entries.length === 0 || isEnvironmentOnly(entries)) {
    let projectName: string;
    try {
      projectName = createInPlace ? "." : parseProjectName(basename(projectPath));
    } catch (error) {
      throw new InitTargetError(
        "target_invalid",
        error instanceof Error ? error.message : String(error),
      );
    }
    return {
      createInPlace: createInPlace || entries.length > 0,
      failurePolicy: "clear",
      kind: "fresh",
      overwriteExisting: false,
      preservedEntries: entries,
      projectName,
      projectPath,
    };
  }

  if (await isExistingEveProject(projectPath, entries)) {
    throw new InitTargetError(
      "target_conflict",
      `An eve project already exists at "${projectPath}". Run \`eve dev\` from that directory, or use an existing-project command.`,
    );
  }

  if (entries.includes("package.json")) {
    return { kind: "existing", projectPath };
  }

  throw new InitTargetError(
    "target_conflict",
    `Cannot initialize an agent in the non-empty directory "${projectPath}". Create an agent in a new folder with \`eve init my-agent\`, or move or remove these entries:\n${listEntries(entries)}`,
  );
}
