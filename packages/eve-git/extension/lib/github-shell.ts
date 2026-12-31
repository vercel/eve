import { posix } from "node:path";
import { getToken } from "@vercel/connect";
import type { SessionAuthContext } from "eve/context";
import type { SandboxSession } from "eve/sandbox";
import type { ToolContext } from "eve/tools";

import {
  attributeCommand,
  coAuthorTrailer,
  commentFooter,
  isAttributable,
  readSandboxFileWithinLimit,
  type GitHubCoAuthor,
} from "./attribution.ts";
import { validateRepositoryRoot } from "./repository-root.ts";
import { withSessionGitHubLease, type LeaseRules } from "./session-lease-group.ts";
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
   * Resolves who the current turn publishes for. When it returns a person,
   * `gh-signed-commit` messages, pull request bodies, and the comments and
   * reviews it posts end with their `Co-authored-by` trailer—or with their
   * `commentFooter` on comments, reviews, and review replies when set. Return
   * `null` to publish without attribution. It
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
  /** The calling tool's context, passed to `attribution`. */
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
  /** Resolves and re-authorizes user-scoped providers; the tool's `ctx.getToken` and `ctx.requireAuth`. */
  readonly getToken?: ToolContext["getToken"];
  readonly requireAuth?: ToolContext["requireAuth"];
  readonly getSandbox: () => Promise<SandboxSession>;
  /**
   * Orders this session's own credential leases in process; every `ctx.getSandbox()` call returns
   * a new handle. Sessions that share a sandbox are serialized by a lock inside the sandbox.
   */
  readonly sessionId: string;
  /** Stops waiting for another command's credential lease when the tool call is cancelled. */
  readonly abortSignal?: AbortSignal;
}

const MAX_OUTPUT_BYTES = 100_000;
const inFlightAppTokens = new Map<string, Promise<string>>();
const tokenFetcherIds = new WeakMap<object, number>();
let nextTokenFetcherId = 1;
const EXECUTABLES = new Set(["gh", "git", "gh-signed-commit"]);
const COALESCIBLE_GH_TOP_LEVEL = new Set(["api", "search", "status"]);
const COALESCIBLE_GH_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["gist", new Set(["list", "view"])],
  ["issue", new Set(["comment", "list", "status", "view"])],
  ["label", new Set(["list"])],
  ["org", new Set(["list"])],
  ["pr", new Set(["checks", "comment", "diff", "list", "review", "status", "view"])],
  ["project", new Set(["field-list", "item-list", "list", "view"])],
  ["release", new Set(["list", "view"])],
  ["repo", new Set(["list", "view"])],
  ["ruleset", new Set(["check", "list", "view"])],
  ["run", new Set(["list", "view"])],
  ["workflow", new Set(["list", "view"])],
]);
const GITHUB_UNAUTHORIZED = /HTTP 401\b|Bad credentials|Authentication failed for|failed: 401\b/u;
const GITHUB_SAML =
  /^(?:(?:[a-z][a-z -]*: )*(?:GraphQL: |HTTP 403: |GitHub [^\n:]+: )?Resource protected by organization SAML enforcement\b|remote: The '([a-zA-Z0-9-]+)' organization has enabled or enforced SAML SSO\.)/mu;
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
    target: { owner, repository, name },
  } = validateGitHubShellInput(input);
  if (config.principalType === "user" ? owner && !repository : !owner) {
    throw new GitHubCommandInputError(
      config.principalType === "user"
        ? "Set repository to owner/name or omit it; user tokens are not scoped to an owner."
        : "App tokens need repository set to an owner or owner/name.",
    );
  }
  let userAuth: ReturnType<typeof connectUserAuthorization> | undefined;
  if (config.principalType === "user") {
    if (!dependencies.getToken || !dependencies.requireAuth)
      throw new Error("User-scoped GitHub access requires ctx.getToken and ctx.requireAuth.");
    userAuth = connectUserAuthorization(config.connector);
  }
  const sandboxTask = (async () => {
    const opened = await dependencies.getSandbox();
    let dir = resolveWorkingDirectory(opened, input.workingDirectory);
    if (argv[0] === "gh-signed-commit") {
      const repositoryRoot = await validateRepositoryRoot(opened, dir);
      if ("root" in repositoryRoot) dir = repositoryRoot.root;
      else if (!repositoryRoot.outsideWorkTree || !argv.some((v, i) => i % 2 && v === "--merge")) {
        throw new GitHubCommandInputError(repositoryRoot.refused);
      }
    }
    return { sandbox: opened, workingDirectory: dir };
  })();
  const tokenTask = (async () => {
    if (config.principalType === "user") {
      const resolved = await dependencies.getToken!(userAuth!);
      return resolved.token;
    }
    return await resolveAppTokenSingleflight(
      dependencies.getConnectToken ?? getToken,
      config.connector,
      owner!,
      name,
      config.permissions,
    );
  })();
  const [sandboxResult, tokenResult] = await Promise.allSettled([sandboxTask, tokenTask]);
  if (sandboxResult.status === "rejected") throw sandboxResult.reason;
  if (tokenResult.status === "rejected") throw tokenResult.reason;
  const { sandbox, workingDirectory } = sandboxResult.value;
  const token = tokenResult.value;
  const auth = dependencies.auth ?? null;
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
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const placeholder = `eve-github-${crypto.randomUUID()}`;
  const githubConfig = `/tmp/eve-code-gh-${crypto.randomUUID()}`;
  const placeholderAuthorization = `Basic ${Buffer.from(`x-access-token:${placeholder}`).toString("base64")}`;
  const bodyFiles: string[] = [];
  let ranCommand = false;
  let result: Awaited<ReturnType<SandboxSession["run"]>>;
  try {
    const attributed = coAuthor
      ? await attributeCommand(
          argv,
          { footer: commentFooter(coAuthor), trailer: coAuthorTrailer(coAuthor) },
          {
            read: (path, maxBytes) =>
              readSandboxFileWithinLimit(sandbox, path, maxBytes, dependencies.abortSignal),
            async write(content, nearPath) {
              const filename = `eve-git-body-${crypto.randomUUID()}.md`;
              const path = nearPath
                ? posix.join(posix.dirname(nearPath), `.${filename}`)
                : `/tmp/${filename}`;
              await sandbox.writeTextFile({ content, path });
              bodyFiles.push(path);
              return path;
            },
          },
          workingDirectory,
        )
      : argv;
    if (!Array.isArray(attributed)) throw new GitHubCommandInputError(attributed.refused);
    const commandArgv = attributed;
    const executable = executablePath(commandArgv[0]!);
    const command = `mkdir -m 0700 -- "$GH_CONFIG_DIR" && cd ${shellQuote(workingDirectory)} && exec ${shellQuote(executable)} ${commandArgv
      .slice(1)
      .map(shellQuote)
      .join(" ")}`;
    const rules = leaseRules(commandArgv[0]!, owner, name, {
      authorization,
      placeholder,
      placeholderAuthorization,
      token,
    });
    const scopeKey = leaseScopeKey(commandArgv, config, auth, owner, repository);
    const cleanupPaths = [githubConfig, ...bodyFiles];
    result = await withSessionGitHubLease({
      abortSignal: dependencies.abortSignal,
      broker: config.broker,
      cleanupPaths,
      owner: crypto.randomUUID(),
      rules,
      run: () => {
        ranCommand = true;
        const env: Record<string, string> = {
          GH_CONFIG_DIR: githubConfig,
          GH_PROMPT_DISABLED: "1",
        };
        if (argv[0] !== "git") env.GH_TOKEN = placeholder;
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
      sandbox,
      ...(scopeKey !== undefined && { scopeKey }),
      sessionId: dependencies.sessionId,
    });
  } finally {
    if (!ranCommand) {
      for (const path of bodyFiles) await sandbox.removePath({ path, force: true });
    }
  }
  const outsideLease =
    argv[0] === "git" &&
    owner !== null &&
    result.exitCode !== 0 &&
    namesOtherRepository(result.stderr, owner, name);
  const saml = userAuth && result.exitCode !== 0 && GITHUB_SAML.exec(result.stderr);
  let diagnostic = "";
  if (outsideLease) {
    diagnostic = `This git command's GitHub credential covers only https://github.com/${repository ?? `${owner}/`}. Set repository to the repository it fetches from or pushes to.`;
  } else if (userAuth && saml) {
    const matchesOwner = !owner || !saml[1] || saml[1].toLowerCase() === owner.toLowerCase();
    const target = matchesOwner ? (owner ?? saml[1]) : null;
    const sso = target
      ? ` at https://github.com/orgs/${target}/sso`
      : " for the repository's organization";
    diagnostic = `First complete GitHub single sign-on${sso}. Then return here and sign in to GitHub in the same browser.`;
    if (matchesOwner && repository && !userAuth.justAuthorized) {
      if (!canResumeAfterSso(argv, repository)) {
        diagnostic += ` Do not replay this command. To request sign-in, use the read-only command "gh repo view ${repository} --json nameWithOwner" with the same repository. Check for partial effects before retrying.`;
      } else if (
        (await checkGitHubCredential(token, dependencies.abortSignal, repository)) === "sso"
      ) {
        userAuth.instructions = diagnostic;
        dependencies.requireAuth!(userAuth);
      }
    } else if (userAuth.justAuthorized) {
      diagnostic +=
        " GitHub still requires SSO after sign-in. Do not retry. See https://docs.github.com/en/apps/using-github-apps/saml-and-github-apps for recovery.";
    }
  } else if (
    userAuth &&
    result.exitCode !== 0 &&
    (GITHUB_UNAUTHORIZED.test(result.stderr) || GITHUB_USERNAME_UNAVAILABLE.test(result.stderr))
  ) {
    const status = await checkGitHubCredential(token, dependencies.abortSignal);
    if (status === 401) dependencies.requireAuth!(userAuth);
    diagnostic =
      status === 200
        ? "GitHub accepted the caller's credential outside the sandbox. Check the sandbox credential policy and repository access before retrying."
        : "eve could not verify the caller's GitHub credential. Check the command's effects before retrying.";
  }
  const stdout = sanitizeOutput(result.stdout, token, authorization);
  const stderr = sanitizeOutput(
    diagnostic ? `${result.stderr}\n${diagnostic}\n` : result.stderr,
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

function canResumeAfterSso(argv: readonly string[], repository: string): boolean {
  if (argv[0] === "gh" && argv[1] === "repo" && (argv[2] === "view" || argv[2] === "clone")) {
    return argv[3]?.toLowerCase() === repository.toLowerCase();
  }
  if (argv[0] === "git") return argv[1] === "clone" || argv[1] === "ls-remote";
  return (
    argv.length === 3 && argv[0] === "gh" && argv[1] === "api" && argv[2] === `repos/${repository}`
  );
}

async function requiresGitHubSso(response: Response): Promise<boolean> {
  if (/^required(?:;|$)/iu.test(response.headers.get("x-github-sso") ?? "")) return true;
  if (!response.body) return false;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 8192) return false;
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return (
    typeof body?.message === "string" &&
    /^Resource protected by organization SAML enforcement\b/u.test(body.message)
  );
}

async function checkGitHubCredential(
  token: string,
  signal?: AbortSignal,
  repository?: string,
): Promise<number | "sso" | undefined> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(5000);
  try {
    const path = repository ? `repos/${repository}` : "user";
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    try {
      const sso = repository && response.status === 403 && (await requiresGitHubSso(response));
      signal?.throwIfAborted();
      return sso ? "sso" : response.status;
    } finally {
      void response.body?.cancel().catch(() => {});
    }
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function resolveAppTokenSingleflight(
  fetcher: NonNullable<GitHubShellDependencies["getConnectToken"]>,
  connector: string,
  owner: string,
  name: string | null,
  permissions: readonly string[] | undefined,
): Promise<string> {
  let fetcherId = tokenFetcherIds.get(fetcher);
  if (fetcherId === undefined) {
    fetcherId = nextTokenFetcherId++;
    tokenFetcherIds.set(fetcher, fetcherId);
  }
  const normalizedPermissions = permissions === undefined ? null : [...new Set(permissions)].sort();
  const key = JSON.stringify([fetcherId, connector, owner, name, normalizedPermissions]);
  const existing = inFlightAppTokens.get(key);
  if (existing !== undefined) return existing;
  const installation: {
    type: "github_app_installation";
    org: string;
    repositories?: string[];
    permissions?: string[];
  } = { type: "github_app_installation", org: owner };
  if (name) installation.repositories = [name];
  if (permissions) installation.permissions = [...permissions];
  const pending = Promise.resolve()
    .then(() =>
      fetcher(connector, {
        authorizationDetails: [installation],
        subject: { type: "app" },
      }),
    )
    .finally(() => {
      if (inFlightAppTokens.get(key) === pending) inFlightAppTokens.delete(key);
    });
  inFlightAppTokens.set(key, pending);
  return pending;
}

interface LeaseCredential {
  readonly authorization: string;
  readonly placeholder: string;
  readonly placeholderAuthorization: string;
  readonly token: string;
}

function isCoalescibleCommand(argv: readonly string[]): boolean {
  if (argv[0] !== "gh") return false;
  const subcommand = argv[1];
  if (!subcommand || subcommand.startsWith("-")) return false;
  if (COALESCIBLE_GH_TOP_LEVEL.has(subcommand)) return true;
  const action = argv[2];
  if (!action || action.startsWith("-")) return false;
  return COALESCIBLE_GH_SUBCOMMANDS.get(subcommand)?.has(action) ?? false;
}

function leaseScopeKey(
  argv: readonly string[],
  config: GitHubConfig,
  auth: SessionAuthContext | null,
  owner: string | null,
  repository: string | null,
): string | undefined {
  if (!isCoalescibleCommand(argv)) return undefined;
  if (config.principalType === "user") {
    return JSON.stringify([
      "user",
      config.connector,
      auth
        ? [
            auth.authenticator,
            auth.principalType,
            auth.principalId,
            auth.issuer ?? null,
            auth.subject ?? null,
          ]
        : null,
    ]);
  }
  const permissions = config.permissions ? [...config.permissions].sort() : null;
  return JSON.stringify([
    "app",
    config.connector,
    owner?.toLowerCase() ?? null,
    repository?.toLowerCase() ?? null,
    permissions,
  ]);
}

function leaseRules(
  executable: string,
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
        ...(executable !== "gh" && owner && { path: { regex: repositoryPath(owner, name) } }),
      },
      transform: [{ headers: { authorization: credential.authorization } }],
    },
  ];
  if (executable === "git") return { "github.com": git };
  if (executable === "gh-signed-commit") return { "api.github.com": api, "github.com": git };
  return { "api.github.com": api, "uploads.github.com": api, "github.com": git };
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
  if (!value) throw new GitHubCommandInputError("GitHub command must not be empty.");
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
    throw new GitHubCommandInputError("GitHub command contains an unfinished quote or escape.");
  }
  if (started) argv.push(token);
  if (argv.length === 0) throw new GitHubCommandInputError("GitHub command must not be empty.");
  return argv;
}

function validateGitHubShellInput(input: GitHubShellInput): {
  argv: string[];
  target: ReturnType<typeof declaredTarget>;
} {
  const argv = parseCommand(input.command);
  if (!input.description.trim()) {
    throw new GitHubCommandInputError("description must describe the intended result.");
  }
  if (!EXECUTABLES.has(argv[0]!)) {
    throw new GitHubCommandInputError("GitHub commands must use gh, git, or gh-signed-commit.");
  }
  if (argv.length < 2) {
    throw new GitHubCommandInputError(`A ${argv[0]} subcommand or argument is required.`);
  }
  return { argv, target: declaredTarget(input.repository) };
}

function declaredTarget(value: string | undefined): {
  owner: string | null;
  repository: string | null;
  name: string | null;
} {
  const declared = value?.trim();
  if (!declared) return { owner: null, repository: null, name: null };
  const match = GITHUB_TARGET.exec(declared.replace(/\.git$/iu, ""));
  if (!match) {
    throw new GitHubCommandInputError(
      `Invalid GitHub repository or owner ${JSON.stringify(value)}.`,
    );
  }
  const [, owner, name] = match;
  return { owner: owner!, repository: name ? `${owner}/${name}` : null, name: name ?? null };
}

function executablePath(executable: string): string {
  if (executable === "gh") return GITHUB_TOOLING_PATHS.ghReal;
  if (executable === "gh-signed-commit") return GITHUB_TOOLING_PATHS.trustedSignedCommit;
  return "git";
}

function resolveWorkingDirectory(
  sandbox: Pick<SandboxSession, "resolvePath">,
  workingDirectory: string | undefined,
): string {
  const workspace = posix.resolve("/", sandbox.resolvePath(""));
  const resolved = posix.resolve("/", sandbox.resolvePath(workingDirectory?.trim() || ""));
  if (resolved !== workspace && !resolved.startsWith(`${workspace}/`)) {
    throw new GitHubCommandInputError(
      "GitHub command workingDirectory must stay inside the sandbox workspace.",
    );
  }
  return resolved;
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

function unsupportedSyntax(): GitHubCommandInputError {
  return new GitHubCommandInputError(
    "GitHub commands support argv syntax only, not pipes, redirects, substitutions, or shell operators.",
  );
}
