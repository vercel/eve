import { GITHUB_TARGET } from "./github-shell-schema.ts";

type LongOptionSpec = readonly [option: string, minPrefixLength: number];

export interface DeclaredGitHubTarget {
  readonly owner: string | null;
  readonly repository: string | null;
  readonly name: string | null;
}

export type GitHubCommandValidationResult =
  | { readonly ok: true; readonly argv: string[]; readonly target: DeclaredGitHubTarget }
  | { readonly ok: false; readonly reason: string };

export type GitHubCommandParseResult =
  | { readonly ok: true; readonly argv: string[] }
  | { readonly ok: false; readonly reason: string };

class CommandValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandValidationError";
  }
}

const EXECUTABLES = new Set(["gh", "git", "gh-signed-commit"]);
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "add",
  "apply",
  "archive",
  "blame",
  "branch",
  "cat-file",
  "check-ignore",
  "checkout",
  "cherry",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "describe",
  "diff",
  "fetch",
  "format-patch",
  "grep",
  "init",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge",
  "merge-base",
  "mv",
  "notes",
  "pull",
  "push",
  "range-diff",
  "rebase",
  "reflog",
  "remote",
  "reset",
  "restore",
  "rev-list",
  "rev-parse",
  "revert",
  "rm",
  "shortlog",
  "show",
  "show-ref",
  "sparse-checkout",
  "stash",
  "status",
  "submodule",
  "switch",
  "symbolic-ref",
  "tag",
  "worktree",
]);
const BLOCKED_GIT_GLOBAL_LONG_OPTIONS: readonly LongOptionSpec[] = [
  ["--config-env", 5],
  ["--exec-path", 4],
  ["--upload-pack", 4],
  ["--receive-pack", 5],
  ["--git-dir", 4],
  ["--work-tree", 4],
  ["--namespace", 4],
  ["--super-prefix", 4],
  ["--attr-source", 4],
  ["--paginate", 4],
  ["--list-cmds", 5],
  ["--ext-diff", 5],
  ["--help", 6],
];
const BLOCKED_GIT_SUBCOMMAND_LONG_OPTIONS: readonly LongOptionSpec[] = [
  ["--config-env", 10],
  ["--exec-path", 7],
  ["--upload-pack", 5],
  ["--receive-pack", 6],
  ["--git-dir", 7],
  ["--work-tree", 7],
  ["--namespace", 7],
  ["--super-prefix", 7],
  ["--attr-source", 7],
  ["--paginate", 6],
  ["--ext-diff", 5],
  ["--help", 6],
];
const GIT_SUBCOMMAND_BLOCKED_LONG_OPTIONS: ReadonlyMap<string, readonly LongOptionSpec[]> = new Map(
  [
    ["apply", [["--unsafe-paths", 4]]],
    [
      "archive",
      [
        ["--exec", 3],
        ["--output", 3],
        ["--remote", 3],
      ],
    ],
    [
      "clone",
      [
        ["--config", 4],
        ["--exec", 4],
        ["--upload-pack", 3],
        ["--template", 4],
        ["--separate-git-dir", 4],
      ],
    ],
    [
      "init",
      [
        ["--template", 3],
        ["--separate-git-dir", 4],
      ],
    ],
    [
      "fetch",
      [
        ["--config", 5],
        ["--exec", 4],
        ["--upload-pack", 4],
      ],
    ],
    [
      "pull",
      [
        ["--config", 5],
        ["--exec", 4],
        ["--upload-pack", 4],
      ],
    ],
    [
      "push",
      [
        ["--config", 5],
        ["--exec", 3],
        ["--receive-pack", 5],
      ],
    ],
    [
      "ls-remote",
      [
        ["--config", 5],
        ["--exec", 4],
        ["--upload-pack", 3],
      ],
    ],
    [
      "submodule",
      [
        ["--config", 5],
        ["--exec", 4],
        ["--upload-pack", 4],
      ],
    ],
    ["rebase", [["--exec", 4]]],
    ["grep", [["--open-files-in-pager", 4]]],
  ],
);
const GIT_SUBCOMMAND_BLOCKED_SHORT_OPTIONS: ReadonlyMap<
  string,
  { readonly blocked: string; readonly valueFlags: string }
> = new Map([
  ["archive", { blocked: "o", valueFlags: "" }],
  ["clone", { blocked: "cu", valueFlags: "bjo" }],
  ["ls-remote", { blocked: "u", valueFlags: "o" }],
  ["rebase", { blocked: "x", valueFlags: "CSrsX" }],
  ["grep", { blocked: "O", valueFlags: "ABCefm" }],
]);
const BLOCKED_GIT_REMOTE_HELPER = /^(?:ext|fd)::/iu;
const ALLOWED_GH_SUBCOMMANDS = new Set([
  "api",
  "attestation",
  "auth",
  "cache",
  "config",
  "discussion",
  "gist",
  "issue",
  "label",
  "org",
  "pr",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "status",
  "variable",
  "workflow",
]);
const ALLOWED_GH_SUBCOMMAND_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["auth", new Set(["status"])],
  ["config", new Set(["get", "list"])],
]);
const STANDALONE_GH_FLAGS = new Set(["--version", "-h", "--help"]);

function unsupportedSyntax(): CommandValidationError {
  return new CommandValidationError(
    "GitHub commands support argv syntax only, not pipes, redirects, substitutions, or shell operators.",
  );
}

function parseCommandOrThrow(command: string): string[] {
  const value = command.trim();
  if (!value) throw new CommandValidationError("GitHub command must not be empty.");
  const argv: string[] = [];
  let token = "";
  let quote: "single" | "double" | null = null;
  let escaped = false;
  let started = false;
  for (const character of value) {
    if (escaped) {
      token += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "single") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote === "single") {
      if (character === "'") quote = null;
      else token += character;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = null;
      else if (character === "$" || character === "`") throw unsupportedSyntax();
      else token += character;
      continue;
    }
    if (character === "'") {
      quote = "single";
      started = true;
    } else if (character === '"') {
      quote = "double";
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) {
        argv.push(token);
        token = "";
        started = false;
      }
    } else if (";&|<>$`(){}".includes(character)) {
      throw unsupportedSyntax();
    } else {
      token += character;
      started = true;
    }
  }
  if (escaped || quote) {
    throw new CommandValidationError("GitHub command contains an unfinished quote or escape.");
  }
  if (started) argv.push(token);
  if (argv.length === 0) throw new CommandValidationError("GitHub command must not be empty.");
  return argv;
}

function matchedAbbreviatedLongOption(
  arg: string,
  specs: readonly LongOptionSpec[],
): string | undefined {
  if (!arg.startsWith("--") || arg.length <= 2) return undefined;
  const eq = arg.indexOf("=");
  const name = eq === -1 ? arg : arg.slice(0, eq);
  for (const [fullOption, minPrefixLength] of specs) {
    if (
      name.length >= minPrefixLength &&
      name.length <= fullOption.length &&
      fullOption.startsWith(name)
    ) {
      return fullOption;
    }
  }
  return undefined;
}

function validateGitRemoteHelperUrls(args: readonly string[]): void {
  for (const arg of args) {
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const candidate = eq === -1 ? arg : arg.slice(eq + 1);
    if (BLOCKED_GIT_REMOTE_HELPER.test(arg) || BLOCKED_GIT_REMOTE_HELPER.test(candidate)) {
      throw new CommandValidationError(
        `git remote helper URL ${JSON.stringify(candidate)} is not allowed in authenticated GitHub commands.`,
      );
    }
  }
}

function validateGitSubcommandFlags(
  subcommand: string,
  args: readonly string[],
  options?: { readonly stopAtDoubleDash?: boolean },
): void {
  const stopAtDoubleDash = options?.stopAtDoubleDash ?? true;
  validateGitRemoteHelperUrls(args);
  const subcommandLongOptions = GIT_SUBCOMMAND_BLOCKED_LONG_OPTIONS.get(subcommand);
  const subcommandShortOptions = GIT_SUBCOMMAND_BLOCKED_SHORT_OPTIONS.get(subcommand);
  let sawSubmoduleAction = false;
  for (const arg of args) {
    if (arg === "--") {
      if (stopAtDoubleDash) break;
      continue;
    }
    if (
      subcommand === "submodule" &&
      !sawSubmoduleAction &&
      (!arg.startsWith("-") || arg === "-")
    ) {
      sawSubmoduleAction = true;
      if (arg === "foreach") {
        throw new CommandValidationError(
          "git submodule foreach is not allowed in authenticated GitHub commands.",
        );
      }
    }
    const blocked = matchedAbbreviatedLongOption(arg, BLOCKED_GIT_SUBCOMMAND_LONG_OPTIONS);
    if (blocked !== undefined) {
      throw new CommandValidationError(
        `git option ${blocked} is not allowed in authenticated GitHub commands.`,
      );
    }
    if (subcommandLongOptions !== undefined) {
      const subcommandBlocked = matchedAbbreviatedLongOption(arg, subcommandLongOptions);
      if (subcommandBlocked !== undefined) {
        throw new CommandValidationError(
          `git ${subcommand} option ${subcommandBlocked} is not allowed in authenticated GitHub commands.`,
        );
      }
    }
    if (
      subcommandShortOptions !== undefined &&
      arg.startsWith("-") &&
      !arg.startsWith("--") &&
      arg.length > 1
    ) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (subcommandShortOptions.blocked.includes(ch)) {
          throw new CommandValidationError(
            `git ${subcommand} option -${ch} is not allowed in authenticated GitHub commands.`,
          );
        }
        if (subcommandShortOptions.valueFlags.includes(ch)) break;
      }
    }
  }
  if (
    subcommand === "archive" &&
    !(args.length === 1 && (args[0] === "--list" || args[0] === "-l"))
  ) {
    throw new CommandValidationError(
      "git archive arguments other than --list (-l) are not allowed in authenticated GitHub commands.",
    );
  }
}

function validateGitArgv(argv: readonly string[]): void {
  validateGitRemoteHelperUrls(argv.slice(1));
  let subcommand: string | undefined;
  let subcommandIndex = argv.length;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") {
      subcommand = arg;
      subcommandIndex = i;
      break;
    }
    if (arg.startsWith("--")) {
      const blocked = matchedAbbreviatedLongOption(arg, BLOCKED_GIT_GLOBAL_LONG_OPTIONS);
      if (blocked !== undefined) {
        throw new CommandValidationError(
          `git option ${blocked} is not allowed in authenticated GitHub commands.`,
        );
      }
      continue;
    }
    for (let j = 1; j < arg.length; j += 1) {
      const ch = arg[j]!;
      if (ch === "c" || ch === "p") {
        throw new CommandValidationError(
          `git option -${ch} is not allowed in authenticated GitHub commands.`,
        );
      }
      if (ch === "C") {
        if (j === arg.length - 1) i += 1;
        break;
      }
    }
  }
  if (subcommand !== undefined) {
    if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
      throw new CommandValidationError(
        `git ${subcommand} is not allowed in authenticated GitHub commands.`,
      );
    }
    validateGitSubcommandFlags(subcommand, argv.slice(subcommandIndex + 1));
  }
}

function consumeGhRepoFlag(argv: readonly string[], index: number): number | undefined {
  const arg = argv[index]!;
  if (arg === "-R" || arg === "--repo") return index + 1;
  if ((arg.startsWith("-R") && arg.length > 2) || arg.startsWith("--repo=")) return index;
  return undefined;
}

function resolveGhAction(
  argv: readonly string[],
  subcommand: string,
  subcommandIndex: number,
):
  | { readonly help: true }
  | { readonly help: false; readonly action: string | undefined; readonly actionIndex: number } {
  let action: string | undefined;
  let actionIndex = argv.length;
  for (let i = subcommandIndex + 1; i < argv.length; i += 1) {
    const consumed = consumeGhRepoFlag(argv, i);
    if (consumed !== undefined) {
      i = consumed;
      continue;
    }
    const arg = argv[i]!;
    if ((arg === "-h" || arg === "--help") && i === argv.length - 1) return { help: true };
    if (arg.startsWith("-")) {
      throw new CommandValidationError(
        `gh ${subcommand} option ${arg} is not allowed before a gh ${subcommand} action in authenticated GitHub commands.`,
      );
    }
    action = arg;
    actionIndex = i;
    break;
  }
  return { help: false, action, actionIndex };
}

function validateGhArgv(argv: readonly string[]): void {
  if (argv.length === 2 && STANDALONE_GH_FLAGS.has(argv[1]!)) return;
  let subcommand: string | undefined;
  let subcommandIndex = argv.length;
  for (let i = 1; i < argv.length; i += 1) {
    const consumed = consumeGhRepoFlag(argv, i);
    if (consumed !== undefined) {
      i = consumed;
      continue;
    }
    const arg = argv[i]!;
    if (arg.startsWith("-")) {
      throw new CommandValidationError(
        `gh option ${arg} is not allowed before a gh subcommand in authenticated GitHub commands.`,
      );
    }
    subcommand = arg;
    subcommandIndex = i;
    break;
  }
  if (subcommand === undefined) {
    throw new CommandValidationError(
      "A gh subcommand is required in authenticated GitHub commands.",
    );
  }
  if (!ALLOWED_GH_SUBCOMMANDS.has(subcommand)) {
    throw new CommandValidationError(
      `gh ${subcommand} is not allowed in authenticated GitHub commands.`,
    );
  }
  const allowedActions = ALLOWED_GH_SUBCOMMAND_ACTIONS.get(subcommand);
  if (allowedActions !== undefined) {
    const resolved = resolveGhAction(argv, subcommand, subcommandIndex);
    if (resolved.help) return;
    if (resolved.action === undefined) {
      throw new CommandValidationError(
        `A gh ${subcommand} action is required in authenticated GitHub commands.`,
      );
    }
    if (!allowedActions.has(resolved.action)) {
      throw new CommandValidationError(
        `gh ${subcommand} ${resolved.action} is not allowed in authenticated GitHub commands.`,
      );
    }
    return;
  }
  if (subcommand === "repo" || subcommand === "gist") {
    const resolved = resolveGhAction(argv, subcommand, subcommandIndex);
    if (resolved.help) return;
    const normalizedAction = resolved.action?.toLowerCase();
    const forwardsGitClone =
      (subcommand === "repo" && (normalizedAction === "clone" || normalizedAction === "fork")) ||
      (subcommand === "gist" && normalizedAction === "clone");
    if (forwardsGitClone) {
      validateGitRemoteHelperUrls(argv.slice(resolved.actionIndex + 1));
      const separator = argv.indexOf("--", resolved.actionIndex + 1);
      if (separator !== -1) {
        validateGitSubcommandFlags("clone", argv.slice(separator + 1), {
          stopAtDoubleDash: false,
        });
      }
    }
  }
}

function declaredTarget(value: string | undefined): DeclaredGitHubTarget {
  const declared = value?.trim();
  if (!declared) return { owner: null, repository: null, name: null };
  const match = GITHUB_TARGET.exec(declared.replace(/\.git$/iu, ""));
  if (!match) {
    throw new CommandValidationError(
      `Invalid GitHub repository or owner ${JSON.stringify(value)}.`,
    );
  }
  const [, owner, name] = match;
  return { owner: owner!, repository: name ? `${owner}/${name}` : null, name: name ?? null };
}

export function parseGitHubCommand(command: string): GitHubCommandParseResult {
  try {
    return { ok: true, argv: parseCommandOrThrow(command) };
  } catch (error) {
    if (error instanceof CommandValidationError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
}

export function validateGitHubShellCommand(input: {
  readonly command: string;
  readonly description: string;
  readonly repository?: string;
}): GitHubCommandValidationResult {
  try {
    const argv = parseCommandOrThrow(input.command);
    if (!input.description.trim()) {
      throw new CommandValidationError("description must describe the intended result.");
    }
    if (!EXECUTABLES.has(argv[0]!)) {
      throw new CommandValidationError("GitHub commands must use gh, git, or gh-signed-commit.");
    }
    if (argv.length < 2) {
      throw new CommandValidationError(`A ${argv[0]} subcommand or argument is required.`);
    }
    if (argv[0] === "git") validateGitArgv(argv);
    if (argv[0] === "gh") validateGhArgv(argv);
    return { ok: true, argv, target: declaredTarget(input.repository) };
  } catch (error) {
    if (error instanceof CommandValidationError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
}
