import { posix } from "node:path";
import { defineState } from "eve/context";
import type { SandboxSession } from "eve/sandbox";

import { parseCommand } from "./github-shell.ts";
import { validateRepositoryRoot } from "./repository-root.ts";
import { shellQuote } from "./shell.ts";

const MAX_GUIDANCE_BYTES = 64_000;
const MAX_TOTAL_GUIDANCE_BYTES = 128_000;
const MAX_TRACKED_REPOSITORIES = 5;

const GH_CLONE_VALUE_FLAGS = new Set(["-u", "--upstream-remote-name"]);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);
const GIT_CLONE_VALUE_FLAGS = new Set([
  "-b",
  "--branch",
  "-c",
  "--config",
  "-j",
  "--jobs",
  "-o",
  "--origin",
  "-u",
  "--upload-pack",
  "--bundle-uri",
  "--depth",
  "--filter",
  "--reference",
  "--reference-if-able",
  "--revision",
  "--separate-git-dir",
  "--server-option",
  "--shallow-exclude",
  "--shallow-since",
  "--template",
]);
const CLONING_INTO_PATTERN = /^Cloning into '([^'\r\n]+)'\.\.\./gmu;

type GuidanceSandbox = Pick<SandboxSession, "resolvePath" | "run">;

export interface CloneTarget {
  readonly directory: string;
  readonly baseDirectory?: string;
}

export interface RepositoryGuidanceFile {
  readonly path: string;
  readonly content: string;
}

export interface CompletedToolCallLike {
  readonly kind?: string;
  readonly name?: string;
  readonly state?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly outputRef?: unknown;
}

const clonedRepositoriesState = defineState<readonly string[]>("git.cloned-repositories", () => []);

export function readClonedRepositories(): readonly string[] {
  return clonedRepositoriesState.get();
}

export function recordClonedRepository(root: string): void {
  clonedRepositoriesState.update((current) => {
    const without = current.filter((item) => item !== root);
    const next = [...without, root];
    return next.length > MAX_TRACKED_REPOSITORIES
      ? next.slice(next.length - MAX_TRACKED_REPOSITORIES)
      : next;
  });
}

function defaultRepositoryDirectory(repository: string): string | null {
  const trimmed = repository.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;
  const withoutGit = trimmed.replace(/\.git$/u, "");
  const slashIndex = Math.max(withoutGit.lastIndexOf("/"), withoutGit.lastIndexOf(":"));
  const segment = slashIndex === -1 ? withoutGit : withoutGit.slice(slashIndex + 1);
  if (!segment || segment === "." || segment === "..") return null;
  return segment;
}

function joinBaseDirectory(current: string | undefined, next: string): string {
  if (next.startsWith("/")) return posix.resolve("/", next);
  return current === undefined ? next : posix.join(current, next);
}

function parseGhRepoClone(argv: readonly string[]): CloneTarget | null {
  if (argv[0] !== "gh" || argv[1] !== "repo" || argv[2] !== "clone") return null;
  const positionals: string[] = [];
  let inGitFlags = false;
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (inGitFlags) {
      if (arg === "--bare" || arg === "--mirror") return null;
      continue;
    }
    if (arg === "--") {
      inGitFlags = true;
      continue;
    }
    if (GH_CLONE_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  const repository = positionals[0];
  if (!repository) return null;
  const directory = positionals[1] ?? defaultRepositoryDirectory(repository);
  return directory === null ? null : { directory };
}

function parseGitClone(argv: readonly string[]): CloneTarget | null {
  if (argv[0] !== "git") return null;
  let baseDirectory: string | undefined;
  let subcommandIndex = -1;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-C") {
      const dir = argv[i + 1];
      if (dir === undefined) return null;
      baseDirectory = joinBaseDirectory(baseDirectory, dir);
      i += 1;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      baseDirectory = joinBaseDirectory(baseDirectory, arg.slice(2));
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subcommandIndex = i;
    break;
  }
  if (subcommandIndex === -1 || argv[subcommandIndex] !== "clone") return null;

  const positionals: string[] = [];
  let positionalOnly = false;
  for (let i = subcommandIndex + 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!positionalOnly) {
      if (arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (arg === "--bare" || arg === "--mirror") return null;
      if (GIT_CLONE_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
    }
    positionals.push(arg);
  }
  const repository = positionals[0];
  if (!repository) return null;
  const directory = positionals[1] ?? defaultRepositoryDirectory(repository);
  if (directory === null) return null;
  return baseDirectory === undefined ? { directory } : { baseDirectory, directory };
}

function parseCloneArgv(argv: readonly string[]): CloneTarget | null {
  return parseGhRepoClone(argv) ?? parseGitClone(argv);
}

const REDIRECT_TOKEN_PATTERN = /^(?:\d*|&)(?:>>?|<>|>&|&>|<<?-?|<&)/u;
const STANDALONE_REDIRECT_OPERATOR_PATTERN = /^(?:\d*|&)(?:>>?|<>|>&|&>|<<?-?|<&)$/u;

function stripShellRedirections(tokens: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (STANDALONE_REDIRECT_OPERATOR_PATTERN.test(token)) {
      i += 1;
      continue;
    }
    if (REDIRECT_TOKEN_PATTERN.test(token)) continue;
    result.push(token);
  }
  return result;
}

function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = "";
  let quote: "single" | "double" | null = null;
  let escaped = false;
  let started = false;

  const pushToken = () => {
    if (!started) return;
    current.push(token);
    token = "";
    started = false;
  };
  const pushSegment = () => {
    pushToken();
    const cleaned = stripShellRedirections(current);
    if (cleaned.length > 0) {
      segments.push(cleaned);
    }
    current = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      token += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === "\\" && quote !== "single") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote === "single") {
      if (ch === "'") quote = null;
      else token += ch;
      continue;
    }
    if (quote === "double") {
      if (ch === '"') quote = null;
      else token += ch;
      continue;
    }
    if (ch === "'") {
      quote = "single";
      started = true;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      started = true;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pushSegment();
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      continue;
    }
    if (ch === "&" && command[i + 1] !== ">" && !token.endsWith(">") && !token.endsWith("<")) {
      pushSegment();
      continue;
    }
    if (/\s/u.test(ch)) {
      pushToken();
      continue;
    }
    token += ch;
    started = true;
  }
  pushSegment();
  return segments;
}

export function parseCloneTargets(
  command: string,
  options: { readonly shell?: boolean } = {},
): readonly CloneTarget[] {
  if (!/\bclone\b/u.test(command)) return [];
  if (options.shell !== true) {
    try {
      const target = parseCloneArgv(parseCommand(command));
      return target === null ? [] : [target];
    } catch {
      return [];
    }
  }
  const targets: CloneTarget[] = [];
  let cwd: string | undefined;
  for (const segment of splitShellSegments(command)) {
    if (segment[0] === "cd" && segment[1] !== undefined && !segment[1].startsWith("-")) {
      cwd = joinBaseDirectory(cwd, segment[1]);
      continue;
    }
    const target = parseCloneArgv(segment);
    if (target === null) continue;
    const baseDirectory =
      target.baseDirectory === undefined ? cwd : joinBaseDirectory(cwd, target.baseDirectory);
    targets.push(
      baseDirectory === undefined
        ? { directory: target.directory }
        : { baseDirectory, directory: target.directory },
    );
  }
  return targets;
}

export function extractStderrCloneTargets(stderr: string): readonly CloneTarget[] {
  const targets: CloneTarget[] = [];
  for (const match of stderr.matchAll(CLONING_INTO_PATTERN)) {
    const directory = match[1]?.trim();
    if (directory) targets.push({ directory });
  }
  return targets;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractCompletedCloneCandidates(
  callRecord: CompletedToolCallLike | undefined,
): readonly CloneTarget[] {
  if (callRecord === undefined || callRecord.kind !== "tool" || callRecord.state !== "completed") {
    return [];
  }
  const name = callRecord.name;
  if (name === undefined) return [];
  const isBash = name === "bash";
  const isGh = name === "gh" || name.endsWith("__gh");
  if (!isBash && !isGh) return [];

  const input = asRecord(callRecord.input);
  if (input === null) return [];
  if (typeof input.command !== "string" || !/\bclone\b/u.test(input.command)) return [];

  const output = asRecord(callRecord.output);
  if (output !== null) {
    if (output.exitCode !== 0) return [];
    if (isBash && typeof output.status === "string" && output.status !== "completed") return [];
  } else if (callRecord.outputRef === undefined) {
    return [];
  }

  const workingDirectory =
    isGh && typeof input.workingDirectory === "string" && input.workingDirectory.trim() !== ""
      ? input.workingDirectory.trim()
      : undefined;

  const parsed = parseCloneTargets(input.command, { shell: isBash });
  const raw =
    parsed.length > 0
      ? parsed
      : typeof output?.stderr === "string"
        ? extractStderrCloneTargets(output.stderr)
        : [];
  if (workingDirectory === undefined) return raw;
  return raw.map((target) => ({
    baseDirectory:
      target.baseDirectory === undefined
        ? workingDirectory
        : joinBaseDirectory(workingDirectory, target.baseDirectory),
    directory: target.directory,
  }));
}

export function extractStderrCloneCandidates(
  callRecord: CompletedToolCallLike | undefined,
): readonly CloneTarget[] {
  if (callRecord === undefined || callRecord.kind !== "tool" || callRecord.state !== "completed") {
    return [];
  }
  const name = callRecord.name;
  if (name === undefined) return [];
  const isBash = name === "bash";
  const isGh = name === "gh" || name.endsWith("__gh");
  if (!isBash && !isGh) return [];
  const input = asRecord(callRecord.input);
  const output = asRecord(callRecord.output);
  if (input === null || output === null || output.exitCode !== 0) return [];
  if (isBash && typeof output.status === "string" && output.status !== "completed") return [];
  if (typeof output.stderr !== "string") return [];
  const raw = extractStderrCloneTargets(output.stderr);
  const workingDirectory =
    isGh && typeof input.workingDirectory === "string" && input.workingDirectory.trim() !== ""
      ? input.workingDirectory.trim()
      : undefined;
  if (workingDirectory === undefined) return raw;
  return raw.map((target) => ({ baseDirectory: workingDirectory, directory: target.directory }));
}

export async function resolveClonedRoot(
  sandbox: GuidanceSandbox,
  candidate: CloneTarget,
): Promise<string | null> {
  const workspace = posix.resolve("/", sandbox.resolvePath(""));
  const base =
    candidate.baseDirectory === undefined
      ? workspace
      : candidate.baseDirectory.startsWith("/")
        ? posix.resolve("/", candidate.baseDirectory)
        : posix.resolve(workspace, candidate.baseDirectory);
  const resolved = candidate.directory.startsWith("/")
    ? posix.resolve("/", candidate.directory)
    : posix.resolve(base, candidate.directory);
  const validated = await validateRepositoryRoot(sandbox, resolved);
  return "root" in validated ? validated.root : null;
}

export async function readRepositoryGuidance(
  sandbox: GuidanceSandbox,
  root: string,
): Promise<readonly RepositoryGuidanceFile[]> {
  const validated = await validateRepositoryRoot(sandbox, root);
  if (!("root" in validated)) return [];
  const repoRoot = validated.root;
  const agentsPath = posix.join(repoRoot, "AGENTS.md");
  const claudePath = posix.join(repoRoot, "CLAUDE.md");
  const reviewPath = posix.join(repoRoot, "REVIEW.md");
  const command = [
    "read_guidance() {",
    "  f=$1",
    '  if [ -f "$f" ] && [ -s "$f" ]; then',
    `    printf '%s\\0' "$f"`,
    `    head -c ${MAX_GUIDANCE_BYTES + 1} -- "$f" | tr -d '\\0'`,
    `    printf '\\0'`,
    "    return 0",
    "  fi",
    "  return 1",
    "}",
    `read_guidance ${shellQuote(agentsPath)} || read_guidance ${shellQuote(claudePath)} || true`,
    `read_guidance ${shellQuote(reviewPath)} || true`,
  ].join("\n");
  const result = await sandbox.run({ command });
  if (result.exitCode !== 0 || result.stdout.length === 0) return [];

  const parts = result.stdout.split("\0");
  const files: RepositoryGuidanceFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const filePath = parts[i]!;
    const rawContent = parts[i + 1]!;
    if (!filePath || rawContent.trim() === "") continue;
    const bytes = Buffer.from(rawContent, "utf8");
    const content =
      bytes.length > MAX_GUIDANCE_BYTES
        ? `${bytes.subarray(0, MAX_GUIDANCE_BYTES).toString("utf8")}\n\n[truncated: read ${filePath} for the rest]`
        : rawContent;
    files.push({ content, path: filePath });
  }
  return files;
}

export function applyGuidanceByteBudget(
  filesByRootNewestFirst: readonly (readonly RepositoryGuidanceFile[])[],
  maxTotalBytes = MAX_TOTAL_GUIDANCE_BYTES,
): readonly RepositoryGuidanceFile[] {
  let remaining = maxTotalBytes;
  const result: RepositoryGuidanceFile[] = [];
  for (const files of filesByRootNewestFirst) {
    for (const file of files) {
      const bytes = Buffer.from(file.content, "utf8");
      if (bytes.length <= remaining) {
        remaining -= bytes.length;
        result.push(file);
      } else if (remaining > 0) {
        const sliced = bytes.subarray(0, remaining).toString("utf8");
        remaining = 0;
        result.push({
          content: `${sliced}\n\n[truncated: read ${file.path} for the rest]`,
          path: file.path,
        });
      } else {
        result.push({
          content: `[omitted: guidance budget reached; read ${file.path} if needed]`,
          path: file.path,
        });
      }
    }
  }
  return result;
}

export function formatRepositoryGuidance(files: readonly RepositoryGuidanceFile[]): string {
  const blocks = files.map(
    (file) =>
      `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`,
  );
  return ["Project-specific instructions and guidelines:", ...blocks].join("\n\n");
}
