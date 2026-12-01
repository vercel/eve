import { posix } from "node:path";
import { getToken } from "@vercel/connect";
import type { SessionAuthContext } from "eve/context";
import type { SandboxSession } from "eve/sandbox";
import type { ToolAuthProvider, ToolContext } from "eve/tools";

import {
  attributeCommand,
  coAuthorTrailer,
  isAttributable,
  type GitHubCoAuthor,
} from "./attribution.ts";
import { withSandboxLeaseLock } from "./sandbox-lease-lock.ts";
import { connectUserAuthorization } from "./connect-user-auth.ts";
import { GITHUB_REPOSITORY_SEGMENT, GITHUB_TARGET } from "./github-shell-schema.ts";
import { shellQuote } from "./shell.ts";
import { GITHUB_TOOLING_PATHS } from "./tooling.ts";

export type { GitHubCoAuthor } from "./attribution.ts";

/** One `gh`, `git`, or `gh-signed-commit` command for {@link executeGitHubShell} to run. */
export interface GitHubShellInput {
  readonly command: string;
  readonly description: string;
  /** The `owner/name` repository the command acts on, an `owner` for discovery, or omitted. */
  readonly repository?: string;
  readonly workingDirectory?: string;
}

/** Result of a command run by {@link executeGitHubShell}, with the token redacted from its output. */
export interface GitHubShellOutput {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly truncated: boolean;
}

/** Resolves the co-author credited by this turn's GitHub publishing commands. */
export type GitHubAttribution = (
  ctx: ToolContext,
) => GitHubCoAuthor | null | PromiseLike<GitHubCoAuthor | null>;

interface GitHubConfigBase {
  /**
   * Resolves who the current turn publishes for. When it returns a person,
   * `gh-signed-commit` messages and `gh pr create` bodies end with their
   * `Co-authored-by` trailer. Return `null` to publish without one. It
   * receives the `gh` tool's context, so `ctx.getToken` can resolve the
   * requester's linked accounts.
   */
  readonly attribution?: GitHubAttribution;
  readonly broker: (
    sandbox: SandboxSession,
    rules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null,
  ) => Promise<void>;
  readonly connector: string;
}

/** Mints GitHub App installation tokens scoped to the declared repository or owner. */
export interface GitHubAppConfig extends GitHubConfigBase {
  /** The only access control: commands run only when it returns `true`. */
  readonly authorize: GitHubAuthorize<GitHubAppAuthorizeRequest>;
  /**
   * Installation permissions each minted token carries, such as `"contents:write"`.
   * Omit it for every permission the App holds.
   */
  readonly permissions?: readonly string[];
  readonly principalType: "app";
}

/** Resolves the caller's own token through `ctx.getToken`, signing them in when needed. */
export interface GitHubUserConfig extends GitHubConfigBase {
  /** The only access control: commands run only when it returns `true`. */
  readonly authorize: GitHubAuthorize<GitHubUserAuthorizeRequest>;
  readonly principalType: "user";
}

/** Connect-brokered GitHub access: {@link GitHubAppConfig} for installation tokens or {@link GitHubUserConfig} for the caller's own token. */
export type GitHubConfig = GitHubAppConfig | GitHubUserConfig;

/** What an `authorize` callback sees before a `gh` command runs with the caller's own token. */
export interface GitHubUserAuthorizeRequest {
  /** The parsed command, such as `["gh", "pr", "view", "7", "--repo", "acme/widgets"]`. */
  readonly argv: readonly string[];
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** Always `null`: user tokens cannot be restricted to the declared repository. Use app tokens for repository allowlists. */
  readonly repository: null;
  /** The token Connect minted for this command, for API lookups. It reaches the command only after `authorize` returns `true`. */
  readonly token: string;
}

/** What an `authorize` callback sees before a `gh` command runs with an installation token. */
export interface GitHubAppAuthorizeRequest extends Omit<GitHubUserAuthorizeRequest, "repository"> {
  /** The repository the installation token is scoped to, or `null` for owner-wide access. */
  readonly repository: string | null;
  /** The owner whose installation minted the token. */
  readonly owner: string;
}

/** What an `authorize` callback receives before a `gh` command runs, for either principal type. */
export type GitHubAuthorizeRequest = GitHubAppAuthorizeRequest | GitHubUserAuthorizeRequest;

/** Decides whether the session's caller may run one `gh` command; the agent's only access control. */
export type GitHubAuthorize<Request extends GitHubAuthorizeRequest = GitHubAuthorizeRequest> = (
  request: Request,
) => boolean | Promise<boolean>;

/** One network-policy rule for a GitHub host: requests that match get the given headers set. Passed to the `broker` callback. */
export interface GitHubLeaseRule {
  readonly match?: {
    readonly headers?: readonly {
      readonly key?: { readonly exact: string };
      readonly value?: { readonly exact?: string; readonly regex?: string };
    }[];
    readonly path?: { readonly regex: string };
  };
  readonly transform: readonly { readonly headers: Readonly<Record<string, string>> }[];
}

interface GitHubShellDependencies {
  readonly context?: ToolContext;
  readonly auth?: SessionAuthContext | null;
  readonly getConnectToken?: (
    connector: string,
    params: {
      authorizationDetails: {
        type: "github_app_installation";
        org: string;
        repositories?: string[];
        permissions?: string[];
      }[];
      subject: { type: "app" };
    },
  ) => Promise<string>;
  readonly getToken?: ToolContext["getToken"];
  readonly requireAuth?: ToolContext["requireAuth"];
  readonly getSandbox: () => Promise<SandboxSession>;
  readonly sessionId: string;
  readonly abortSignal?: AbortSignal;
}

interface CommandPolicy {
  readonly apiHosts: readonly string[];
  readonly path: string;
  readonly scopedGitPath: boolean;
  readonly usesTokenEnv: boolean;
}

const COMMANDS: Readonly<Record<string, CommandPolicy>> = {
  gh: {
    apiHosts: ["api.github.com", "uploads.github.com"],
    path: GITHUB_TOOLING_PATHS.ghReal,
    scopedGitPath: false,
    usesTokenEnv: true,
  },
  git: { apiHosts: [], path: "git", scopedGitPath: true, usesTokenEnv: false },
  "gh-signed-commit": {
    apiHosts: ["api.github.com"],
    path: GITHUB_TOOLING_PATHS.trustedSignedCommit,
    scopedGitPath: true,
    usesTokenEnv: true,
  },
};

const MAX_OUTPUT_BYTES = 100_000;
const MAX_ERROR_DETAIL_CHARS = 2_000;
const leaseQueues = new Map<string, Promise<void>>();
const GITHUB_UNAUTHORIZED = /HTTP 401\b|Bad credentials|Authentication failed for|failed: 401\b/u;
const GITHUB_USERNAME_UNAVAILABLE =
  /could not read Username for 'https:\/\/github\.com(?:\/[^'\r\n]*)?'/iu;
const GIT_UNAUTHORIZED =
  /could not read Username|Authentication failed for|returned error: 40[13]\b/u;
const GIT_FAILURE_REPOSITORY =
  /^fatal: (?:could not read Username for|Authentication failed for|unable to access) 'https:\/\/github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9._-]+)[/'?#]/iu;

/**
 * Thrown when a GitHub command's own input is refused before it runs, such as
 * shell syntax, a working directory outside the workspace, or a missing body
 * file. The agent can fix these by changing the call.
 */
export class GitHubCommandInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubCommandInputError";
  }
}

/**
 * Type guard for {@link GitHubCommandInputError}.
 *
 * Uses `err.name` rather than `instanceof` because consumers and eve can end
 * up with different class identities after bundling.
 */
export function isGitHubCommandInputError(err: unknown): err is GitHubCommandInputError {
  return err instanceof Error && err.name === "GitHubCommandInputError";
}

/** Approval check for a GitHub shell tool: denies input that is not a valid `gh`, `git`, or `gh-signed-commit` command, and otherwise requires no approval of its own. */
export function githubShellApproval(input: GitHubShellInput | undefined) {
  if (!input) return "not-applicable" as const;
  try {
    validateGitHubShellInput(input);
    return "not-applicable" as const;
  } catch (error) {
    return {
      type: "denied" as const,
      reason: error instanceof Error ? error.message : "Invalid GitHub command.",
    };
  }
}

/**
 * Runs one `gh`, `git`, or `gh-signed-commit` command in the sandbox with a Connect-brokered GitHub token.
 * The command runs only when the config's `authorize` callback returns `true`; the sandbox process sees a placeholder token that the `broker` network rules swap for the real one. Throws when GitHub access is not configured, the input is invalid, or the caller is not authorized.
 */
export async function executeGitHubShell(
  input: GitHubShellInput,
  config: GitHubConfig | undefined,
  dependencies: GitHubShellDependencies,
): Promise<GitHubShellOutput> {
  if (!config) throw new Error("GitHub command access is not configured for this agent.");
  const {
    argv,
    policy,
    target: { owner, repository, name },
  } = validateGitHubShellInput(input);
  if (config.principalType === "user" ? owner && !repository : !owner) {
    refusal(
      config.principalType === "user"
        ? "Set repository to owner/name or omit it; user tokens are not scoped to an owner."
        : "App tokens need repository set to an owner or owner/name.",
    );
  }
  const sandbox = await dependencies.getSandbox();
  let workingDirectory = resolveWorkingDirectory(sandbox, input.workingDirectory);
  if (argv[0] === "gh-signed-commit") {
    workingDirectory = await validateRepositoryRoot(sandbox, workingDirectory);
  }
  const invocationId = crypto.randomUUID();
  const bodyFile = `/tmp/eve-git-body-${invocationId}.md`;
  const auth = dependencies.auth ?? null;
  let userAuthorization: ToolAuthProvider | undefined;
  let token: string;
  if (config.principalType === "app") {
    const installation = {
      type: "github_app_installation" as const,
      org: owner!,
      ...(name ? { repositories: [name] } : null),
      ...(config.permissions ? { permissions: [...config.permissions] } : null),
    };
    token = await (dependencies.getConnectToken ?? getToken)(config.connector, {
      authorizationDetails: [installation],
      subject: { type: "app" },
    });
  } else {
    if (!dependencies.getToken || !dependencies.requireAuth) {
      throw new Error("User-scoped GitHub access requires ctx.getToken and ctx.requireAuth.");
    }
    userAuthorization = connectUserAuthorization(config.connector);
    ({ token } = await dependencies.getToken(userAuthorization));
  }
  if (!token)
    throw new Error(`Connect returned an empty token for ${JSON.stringify(config.connector)}.`);
  const allowed =
    config.principalType === "user"
      ? await config.authorize({ argv, auth, repository: null, token })
      : await config.authorize({ argv, auth, owner: owner!, repository, token });
  if (!allowed) {
    throw new Error(
      `The current caller is not authorized to run this command${repository ? ` on ${repository}` : owner ? ` for ${owner}` : ""}.`,
    );
  }
  const coAuthor =
    config.attribution && dependencies.context && isAttributable(argv)
      ? await config.attribution(dependencies.context)
      : null;
  const commandArgv = coAuthor
    ? await attributeCommand(argv, coAuthorTrailer(coAuthor), sandbox, workingDirectory, bodyFile)
    : argv;
  if (!Array.isArray(commandArgv)) {
    refusal(`Pull request body file ${JSON.stringify(commandArgv.missingBodyFile)} not found.`);
  }

  const placeholder = `eve-github-${invocationId}`;
  const authorization = basicAuthorization(token);
  const placeholderAuthorization = basicAuthorization(placeholder);
  const githubConfig = `/tmp/eve-code-gh-${invocationId}`;
  const command = `cd ${shellQuote(workingDirectory)} && exec ${shellQuote(policy.path)} ${commandArgv
    .slice(1)
    .map(shellQuote)
    .join(" ")}`;
  const rules = leaseRules(policy, owner, name, {
    authorization,
    placeholder,
    placeholderAuthorization,
    token,
  });
  let result: Awaited<ReturnType<SandboxSession["run"]>>;
  try {
    result = await withGitHubCredentialLease(
      sandbox,
      dependencies,
      placeholder,
      rules,
      () => {
        const env: Record<string, string> = {
          GH_CONFIG_DIR: githubConfig,
          GH_PROMPT_DISABLED: "1",
        };
        if (policy.usesTokenEnv) env.GH_TOKEN = placeholder;
        const gitConfig: [string, string][] = [
          ["http.https://github.com/.extraheader", `Authorization: ${placeholderAuthorization}`],
          ["url.https://github.com/.insteadOf", "git@github.com:"],
          ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
          ["core.hooksPath", "/dev/null"],
          ["protocol.allow", "never"],
          ["protocol.https.allow", "always"],
        ];
        env.GIT_CONFIG_COUNT = String(gitConfig.length);
        gitConfig.forEach(([key, value], index) => {
          env[`GIT_CONFIG_KEY_${index}`] = key;
          env[`GIT_CONFIG_VALUE_${index}`] = value;
        });
        env.GIT_TERMINAL_PROMPT = "0";
        env.PATH = "/usr/local/bin:/usr/bin:/bin";
        return sandbox.run({ command, env });
      },
      config.broker,
    );
  } finally {
    await sandbox.removePath({ path: githubConfig, recursive: true, force: true });
    await sandbox.removePath({ path: bodyFile, force: true });
  }
  const outsideLease =
    argv[0] === "git" &&
    owner !== null &&
    result.exitCode !== 0 &&
    namesOtherRepository(result.stderr, owner, name);
  if (
    userAuthorization &&
    !outsideLease &&
    result.exitCode !== 0 &&
    (GITHUB_UNAUTHORIZED.test(result.stderr) || GITHUB_USERNAME_UNAVAILABLE.test(result.stderr))
  ) {
    dependencies.requireAuth!(userAuthorization);
  }
  const stdout = sanitizeOutput(result.stdout, token, authorization);
  const stderr = sanitizeOutput(
    outsideLease
      ? `${result.stderr}\nThis git command's GitHub credential covers only https://github.com/${repository ?? `${owner}/`}. Set repository to the repository it fetches from or pushes to.\n`
      : result.stderr,
    token,
    authorization,
  );
  return {
    exitCode: result.exitCode,
    stdout: stdout.value,
    stderr: stderr.value,
    truncated: stdout.truncated || stderr.truncated,
  };
}

interface LeaseCredential {
  readonly authorization: string;
  readonly placeholder: string;
  readonly placeholderAuthorization: string;
  readonly token: string;
}

type LeaseRules = Readonly<Record<string, readonly GitHubLeaseRule[]>>;

async function withGitHubCredentialLease<T>(
  sandbox: SandboxSession,
  { sessionId, abortSignal }: Pick<GitHubShellDependencies, "sessionId" | "abortSignal">,
  placeholder: string,
  rules: LeaseRules,
  run: () => PromiseLike<T>,
  broker: GitHubConfig["broker"],
): Promise<T> {
  const previous = leaseQueues.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.then(() => gate);
  leaseQueues.set(sessionId, current);
  await previous;
  try {
    return await withSandboxLeaseLock(
      sandbox,
      placeholder,
      async () => {
        await broker(sandbox, rules);
        return await run();
      },
      {
        cleanup: () => broker(sandbox, null),
        ...(abortSignal !== undefined && { signal: abortSignal }),
      },
    );
  } finally {
    release();
    if (leaseQueues.get(sessionId) === current) leaseQueues.delete(sessionId);
  }
}

function leaseRules(
  policy: CommandPolicy,
  owner: string | null,
  name: string | null,
  credential: LeaseCredential,
): LeaseRules {
  const api: GitHubLeaseRule[] = [
    {
      match: {
        headers: [
          {
            key: { exact: "authorization" },
            value: { regex: `^(?:token|Bearer) ${credential.placeholder}$` },
          },
        ],
      },
      transform: [{ headers: { authorization: `Bearer ${credential.token}` } }],
    },
  ];
  const git: GitHubLeaseRule[] = [
    {
      match: {
        headers: [
          {
            key: { exact: "authorization" },
            value: { exact: credential.placeholderAuthorization },
          },
        ],
        ...(policy.scopedGitPath && owner && { path: { regex: repositoryPath(owner, name) } }),
      },
      transform: [{ headers: { authorization: credential.authorization } }],
    },
  ];
  return {
    ...Object.fromEntries(policy.apiHosts.map((host) => [host, api])),
    "github.com": git,
  };
}

function repositoryPath(owner: string, name: string | null): string {
  const segment = (value: string) =>
    [...value]
      .map((character) => {
        const lower = character.toLowerCase();
        const upper = character.toUpperCase();
        if (lower !== upper) return `[${lower}${upper}]`;
        return character === "." ? "\\." : character;
      })
      .join("");
  const repo = name === null ? GITHUB_REPOSITORY_SEGMENT : segment(name);
  const lfs = `info/lfs/(?:objects/batch|locks(?:/verify|/${GITHUB_REPOSITORY_SEGMENT}/unlock)?)`;
  return String.raw`^/${segment(owner)}/${repo}(?:\.[gG][iI][tT])?/(?:info/refs|git-upload-pack|git-receive-pack|${lfs})$`;
}

export function parseCommand(command: string): string[] {
  const value = command.trim();
  if (!value) refusal("GitHub command must not be empty.");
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
    if (quote) {
      if (character === (quote === "single" ? "'" : '"')) quote = null;
      else if (quote === "double" && (character === "$" || character === "`")) unsupportedSyntax();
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
      unsupportedSyntax();
    } else {
      token += character;
      started = true;
    }
  }
  if (escaped || quote) {
    refusal("GitHub command contains an unfinished quote or escape.");
  }
  if (started) argv.push(token);
  if (argv.length === 0) refusal("GitHub command must not be empty.");
  return argv;
}

function refusal(message: string): never {
  throw new GitHubCommandInputError(message);
}

function validateGitHubShellInput(input: GitHubShellInput): {
  argv: string[];
  policy: CommandPolicy;
  target: ReturnType<typeof declaredTarget>;
} {
  const argv = parseCommand(input.command);
  if (!input.description.trim()) {
    refusal("description must describe the intended result.");
  }
  const policy = Object.hasOwn(COMMANDS, argv[0]!) ? COMMANDS[argv[0]!] : undefined;
  if (!policy) refusal("GitHub commands must use gh, git, or gh-signed-commit.");
  if (argv.length < 2) {
    refusal(`A ${argv[0]} subcommand or argument is required.`);
  }
  return { argv, policy, target: declaredTarget(input.repository) };
}

function declaredTarget(value: string | undefined): {
  owner: string | null;
  repository: string | null;
  name: string | null;
} {
  const declared = value?.trim();
  if (!declared) return { owner: null, repository: null, name: null };
  const match = GITHUB_TARGET.exec(declared.replace(/\.git$/iu, ""));
  if (!match) refusal(`Invalid GitHub repository or owner ${JSON.stringify(value)}.`);
  const [, owner, name] = match;
  return { owner: owner!, repository: name ? `${owner}/${name}` : null, name: name ?? null };
}

function resolveWorkingDirectory(
  sandbox: Pick<SandboxSession, "resolvePath">,
  workingDirectory: string | undefined,
): string {
  const workspace = posix.resolve("/", sandbox.resolvePath(""));
  const resolved = posix.resolve("/", sandbox.resolvePath(workingDirectory?.trim() || ""));
  if (resolved !== workspace && !resolved.startsWith(`${workspace}/`)) {
    refusal("GitHub command workingDirectory must stay inside the sandbox workspace.");
  }
  return resolved;
}

async function validateRepositoryRoot(
  sandbox: Pick<SandboxSession, "resolvePath" | "run">,
  root: string,
): Promise<string> {
  if (!root.startsWith("/")) refusal("root must be an absolute sandbox path");
  const workspace = await resolveRealPath(sandbox, sandbox.resolvePath(""), "sandbox workspace");
  if (typeof workspace !== "string") throw new Error(workspace.unresolved);
  const resolved = await resolveRealPath(sandbox, root, "root");
  if (typeof resolved !== "string") refusal(resolved.unresolved);
  const inside =
    workspace === "/" || resolved === workspace || resolved.startsWith(`${workspace}/`);
  if (!inside) refusal(`root resolves outside the workspace ${workspace}: ${resolved}`);
  const top = await sandbox.run({
    command: `git -C ${shellQuote(resolved)} rev-parse --show-toplevel`,
  });
  if (top.exitCode !== 0 || top.stdout.trim() !== resolved) {
    refusal(`root is not a git work tree root: ${root}`);
  }
  return resolved;
}

async function resolveRealPath(
  sandbox: Pick<SandboxSession, "run">,
  path: string,
  label: string,
): Promise<string | { readonly unresolved: string }> {
  const result = await sandbox.run({ command: `realpath -e -z -- ${shellQuote(path)}` });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || "no command output";
    return {
      unresolved: `${label} could not be resolved: ${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}`,
    };
  }
  const real = result.stdout.endsWith("\0") ? result.stdout.slice(0, -1) : result.stdout;
  if (real.length === 0 || real.includes("\0")) {
    throw new Error(`${label} returned an invalid realpath`);
  }
  return real;
}

function namesOtherRepository(stderr: string, owner: string, name: string | null): boolean {
  let foundOtherRepository = false;
  for (const line of stderr.split("\n")) {
    if (!GIT_UNAUTHORIZED.test(line)) continue;
    const match = GIT_FAILURE_REPOSITORY.exec(line);
    if (!match) continue;
    const actualOwner = match[1]!.toLowerCase();
    const actualName = match[2]!.toLowerCase().replace(/\.git$/u, "");
    if (!actualName || actualName === "." || actualName === "..") continue;
    if (
      actualOwner === owner.toLowerCase() &&
      (name === null || actualName === name.toLowerCase())
    ) {
      return false;
    }
    foundOtherRepository = true;
  }
  return foundOtherRepository;
}

function basicAuthorization(token: string): string {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

function sanitizeOutput(
  value: string,
  token: string,
  authorization: string,
): { readonly truncated: boolean; readonly value: string } {
  const redacted = value.replaceAll(token, "[redacted]").replaceAll(authorization, "[redacted]");
  if (Buffer.byteLength(redacted) <= MAX_OUTPUT_BYTES) return { value: redacted, truncated: false };
  return {
    value: `[output truncated: showing final ${MAX_OUTPUT_BYTES} bytes]\n${Buffer.from(redacted).subarray(-MAX_OUTPUT_BYTES).toString()}`,
    truncated: true,
  };
}

function unsupportedSyntax(): never {
  refusal(
    "GitHub commands support argv syntax only, not pipes, redirects, substitutions, or shell operators.",
  );
}
