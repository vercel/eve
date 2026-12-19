import { posix } from "node:path";
import { getToken } from "@vercel/connect";
import type { SessionAuthContext } from "eve/context";
import type { SandboxSession } from "eve/sandbox";
import type { ToolAuthProvider, ToolContext } from "eve/tools";

import {
  attributeCommand,
  coAuthorTrailer,
  commentFooter,
  isAttributable,
  readSandboxFileWithinLimit,
  type GitHubCoAuthor,
} from "./attribution.ts";
import { connectUserAuthorization } from "./connect-user-auth.ts";
import {
  gitHubAppTokenProvider,
  type GitHubAppTokenProviderOptions,
  type GitHubAppTokenRequest,
  type GitHubAppTokenResolver,
} from "./github-app-auth.ts";
import { resolveGitHubEndpoints, type GitHubEndpoints } from "./github-hosts.ts";
import { GITHUB_REPOSITORY_SEGMENT, GITHUB_TARGET } from "./github-shell-schema.ts";
import { validateRepositoryRoot } from "./repository-root.ts";
import { withSessionGitHubLease, type LeaseRules } from "./session-lease-group.ts";
import { shellQuote } from "./shell.ts";
import { GITHUB_TOOLING_PATHS } from "./tooling.ts";

export {
  gitHubAppTokenProvider,
  type GitHubAppTokenProviderOptions,
  type GitHubAppTokenRequest,
  type GitHubAppTokenResolver,
};
export type { GitHubCoAuthor } from "./attribution.ts";

/** How credentials reach authenticated `gh`, `git`, and `gh-signed-commit` commands inside the sandbox. */
export type GitHubDeliveryMode = "firewall" | "command";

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
  /** Optional REST API base URL override, for example behind a reverse proxy. */
  readonly apiBaseUrl?: string;
  /**
   * Resolves who the current turn publishes for. When it returns a person,
   * `gh-signed-commit` messages, pull request bodies, and the comments and
   * reviews it posts end with their `Co-authored-by` trailer—or with their
   * `commentFooter` on comments, reviews, and review replies when set. Return
   * `null` to publish without attribution. It receives the `gh` tool's context,
   * so `ctx.getToken` can resolve the requester's linked accounts.
   */
  readonly attribution?: GitHubAttribution;
  /**
   * Installs and clears sandbox network-policy rules for firewall delivery.
   * Required when `delivery` is `"firewall"` (the default); omitted when
   * `delivery` is `"command"`.
   */
  readonly broker?: (
    sandbox: SandboxSession,
    rules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null,
  ) => Promise<void>;
  /**
   * How credentials reach each command. `"firewall"` (default) injects the
   * token at the sandbox network firewall via `broker`, keeping the secret out
   * of sandbox processes. `"command"` passes credentials only in that
   * invocation's environment without writing them to disk, for Docker, Host, or
   * custom sandboxes without header-transforming firewalls.
   */
  readonly delivery?: GitHubDeliveryMode;
  /**
   * GitHub hostname, such as `"github.com"` (default), `"acme.ghe.com"` for
   * GitHub Enterprise Cloud with data residency, or `"github.acme.internal"`
   * for GitHub Enterprise Server.
   */
  readonly host?: string;
}

/** Mints GitHub App installation tokens scoped to the declared repository or owner. */
export interface GitHubAppConfig extends GitHubConfigBase {
  /** The only access control: commands run only when it returns `true`. */
  readonly authorize: GitHubAuthorize<GitHubAppAuthorizeRequest>;
  /** Vercel Connect connector that mints GitHub App installation tokens. Set one of `connector` or `getToken`. */
  readonly connector?: string;
  /** Custom token resolver (for example {@link gitHubAppTokenProvider}) used instead of Vercel Connect. Set one of `connector` or `getToken`. */
  readonly getToken?: GitHubAppTokenResolver;
  /**
   * Installation permissions each minted token carries, such as `"contents:write"`.
   * Omit it for every permission the App holds.
   */
  readonly permissions?: readonly string[];
  readonly principalType: "app";
}

/** Resolves the caller's own token through `ctx.getToken`, signing them in when needed. */
export interface GitHubUserConfig extends GitHubConfigBase {
  /** Custom user-scoped authorization provider used instead of Vercel Connect. Set one of `connector` or `authorization`. */
  readonly authorization?: ToolAuthProvider;
  /** The only access control: commands run only when it returns `true`. */
  readonly authorize: GitHubAuthorize<GitHubUserAuthorizeRequest>;
  /** Vercel Connect connector holding each caller's GitHub token. Set one of `connector` or `authorization`. */
  readonly connector?: string;
  readonly principalType: "user";
}

/** Authenticated GitHub configuration: {@link GitHubAppConfig} for app/installation tokens or {@link GitHubUserConfig} for caller tokens. */
export type GitHubConfig = GitHubAppConfig | GitHubUserConfig;

/** What an `authorize` callback sees before a `gh` command runs with the caller's own token. */
export interface GitHubUserAuthorizeRequest {
  /** The parsed command, such as `["gh", "pr", "view", "7", "--repo", "acme/widgets"]`. */
  readonly argv: readonly string[];
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** Always `null`: user tokens cannot be restricted to the declared repository. Use app tokens for repository allowlists. */
  readonly repository: null;
  /** The token resolved for this command, for API lookups. It reaches the command only after `authorize` returns `true`. */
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
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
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
const GIT_UNAUTHORIZED =
  /could not read Username|Authentication failed for|returned error: 40[13]\b/u;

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
 * Runs one `gh`, `git`, or `gh-signed-commit` command in the sandbox with a scoped GitHub token.
 * The command runs only when the config's `authorize` callback returns `true`. With firewall
 * delivery (default), the sandbox process sees a placeholder token that `broker` swaps at the
 * network firewall; with `"command"` delivery, credentials are passed only in that invocation's
 * environment and redacted from stdout and stderr.
 */
export async function executeGitHubShell(
  input: GitHubShellInput,
  config: GitHubConfig | undefined,
  dependencies: GitHubShellDependencies,
): Promise<GitHubShellOutput> {
  if (!config) throw new Error("GitHub command access is not configured for this agent.");
  const delivery: GitHubDeliveryMode = config.delivery ?? "firewall";
  if (delivery === "firewall" && !config.broker) {
    throw new Error(
      'GitHub firewall delivery requires a broker callback. Use delivery: "command" for sandboxes without header-transforming firewalls.',
    );
  }
  if (delivery === "command" && config.broker) {
    throw new Error("GitHub command delivery does not accept a broker callback.");
  }
  const endpoints = resolveGitHubEndpoints({
    apiBaseUrl: config.apiBaseUrl,
    host: config.host,
  });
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
  let userAuth: ToolAuthProvider | undefined;
  if (config.principalType === "user") {
    if (!dependencies.getToken || !dependencies.requireAuth)
      throw new Error("User-scoped GitHub access requires ctx.getToken and ctx.requireAuth.");
    if ((config.connector === undefined) === (config.authorization === undefined)) {
      throw new Error(
        "User-scoped GitHub access requires exactly one of connector or authorization.",
      );
    }
    userAuth = config.authorization ?? connectUserAuthorization(config.connector!);
  } else if ((config.connector === undefined) === (config.getToken === undefined)) {
    throw new Error("App-scoped GitHub access requires exactly one of connector or getToken.");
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
    if (config.getToken) {
      return await resolveCustomAppTokenSingleflight(
        config.getToken,
        owner!,
        name,
        repository,
        config.permissions,
      );
    }
    return await resolveAppTokenSingleflight(
      dependencies.getConnectToken ?? getToken,
      config.connector!,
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
  if (!token) {
    throw new Error(
      config.principalType === "user" && config.authorization
        ? "The GitHub authorization returned an empty token."
        : config.principalType === "app" && config.getToken
          ? "The GitHub token resolver returned an empty token."
          : `Connect returned an empty token for ${JSON.stringify(config.connector)}.`,
    );
  }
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
    const cleanupPaths = [githubConfig, ...bodyFiles];
    const buildCommandEnv = (credentialToken: string, effectiveAuthorization: string) => {
      const env: Record<string, string> = {
        GH_CONFIG_DIR: githubConfig,
        GH_PROMPT_DISABLED: "1",
      };
      if (argv[0] !== "git") {
        env.GH_TOKEN = credentialToken;
        if (endpoints.isEnterprise) {
          env.GH_HOST = endpoints.host;
          env.GH_ENTERPRISE_TOKEN = credentialToken;
        }
      }
      if (
        argv[0] === "gh-signed-commit" &&
        (endpoints.isEnterprise || config.apiBaseUrl !== undefined)
      ) {
        env.EVE_GITHUB_API_URL = endpoints.apiBaseUrl;
        env.EVE_GITHUB_GRAPHQL_URL = endpoints.graphqlUrl;
      }
      const gitConfig: [string, string][] = [
        [`http.${endpoints.webOrigin}/.extraheader`, `Authorization: ${effectiveAuthorization}`],
        [`url.${endpoints.webOrigin}/.insteadOf`, `git@${endpoints.host}:`],
        [`url.${endpoints.webOrigin}/.insteadOf`, `ssh://git@${endpoints.host}/`],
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
      return env;
    };

    if (delivery === "command") {
      ranCommand = true;
      try {
        result = await sandbox.run({
          command,
          env: buildCommandEnv(token, authorization),
          ...(dependencies.abortSignal && { signal: dependencies.abortSignal }),
        });
      } finally {
        await Promise.allSettled(
          cleanupPaths.map((path) => sandbox.removePath({ path, recursive: true, force: true })),
        );
      }
    } else {
      const rules = leaseRules(commandArgv[0]!, owner, name, endpoints, {
        authorization,
        placeholder,
        placeholderAuthorization,
        token,
      });
      const scopeKey = leaseScopeKey(commandArgv, config, auth, owner, repository, endpoints.host);
      result = await withSessionGitHubLease({
        abortSignal: dependencies.abortSignal,
        broker: config.broker!,
        cleanupPaths,
        owner: crypto.randomUUID(),
        rules,
        run: () => {
          ranCommand = true;
          return sandbox.run({
            command,
            env: buildCommandEnv(placeholder, placeholderAuthorization),
          });
        },
        sandbox,
        ...(scopeKey !== undefined && { scopeKey }),
        sessionId: dependencies.sessionId,
      });
    }
  } finally {
    if (!ranCommand) {
      for (const path of bodyFiles) await sandbox.removePath({ path, force: true });
    }
  }
  const outsideLease =
    argv[0] === "git" &&
    owner !== null &&
    result.exitCode !== 0 &&
    namesOtherRepository(result.stderr, owner, name, endpoints.webOrigin);
  let diagnostic = "";
  if (outsideLease) {
    diagnostic = `This git command's GitHub credential covers only ${endpoints.webOrigin}/${repository ?? `${owner}/`}. Set repository to the repository it fetches from or pushes to.`;
  } else if (
    userAuth &&
    result.exitCode !== 0 &&
    (GITHUB_UNAUTHORIZED.test(result.stderr) ||
      isUsernameUnavailableForOrigin(result.stderr, endpoints.webOrigin))
  ) {
    const status = await checkGitHubUser(token, endpoints.apiBaseUrl, dependencies.abortSignal);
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

async function checkGitHubUser(
  token: string,
  apiBaseUrl: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(5000);
  try {
    const response = await fetch(`${apiBaseUrl}/user`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    void response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    return response.status;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function stableObjectId(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
}

function resolveAppTokenSingleflight(
  fetcher: NonNullable<GitHubShellDependencies["getConnectToken"]>,
  connector: string,
  owner: string,
  name: string | null,
  permissions: readonly string[] | undefined,
): Promise<string> {
  const fetcherId = stableObjectId(fetcher);
  const normalizedPermissions = permissions === undefined ? null : [...new Set(permissions)].sort();
  const key = JSON.stringify(["connect", fetcherId, connector, owner, name, normalizedPermissions]);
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

function resolveCustomAppTokenSingleflight(
  resolver: GitHubAppTokenResolver,
  owner: string,
  name: string | null,
  repository: string | null,
  permissions: readonly string[] | undefined,
): Promise<string> {
  const resolverId = stableObjectId(resolver);
  const normalizedPermissions = permissions === undefined ? null : [...new Set(permissions)].sort();
  const key = JSON.stringify(["custom", resolverId, owner, name, normalizedPermissions]);
  const existing = inFlightAppTokens.get(key);
  if (existing !== undefined) return existing;
  const request: GitHubAppTokenRequest =
    permissions === undefined
      ? { owner, name, repository }
      : { owner, name, repository, permissions };
  const pending = Promise.resolve()
    .then(() => resolver(request))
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
  host: string,
): string | undefined {
  if (!isCoalescibleCommand(argv)) return undefined;
  if (config.principalType === "user") {
    const source = config.authorization
      ? `custom:${stableObjectId(config.authorization)}`
      : `connect:${config.connector ?? ""}`;
    return JSON.stringify([
      "user",
      host,
      source,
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
  const source = config.getToken
    ? `custom:${stableObjectId(config.getToken)}`
    : `connect:${config.connector ?? ""}`;
  const permissions = config.permissions ? [...config.permissions].sort() : null;
  return JSON.stringify([
    "app",
    host,
    source,
    owner?.toLowerCase() ?? null,
    repository?.toLowerCase() ?? null,
    permissions,
  ]);
}

function leaseRules(
  executable: string,
  owner: string | null,
  name: string | null,
  endpoints: GitHubEndpoints,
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
  const rules: Record<string, GitHubLeaseRule[]> = {};
  const append = (host: string, entries: readonly GitHubLeaseRule[]) => {
    (rules[host] ??= []).push(...entries);
  };
  if (executable === "git") {
    append(endpoints.host, git);
    return rules;
  }
  if (executable === "gh-signed-commit") {
    append(endpoints.apiHost, api);
    append(endpoints.host, git);
    return rules;
  }
  append(endpoints.apiHost, api);
  if (endpoints.uploadsHost !== endpoints.apiHost) {
    append(endpoints.uploadsHost, api);
  }
  append(endpoints.host, git);
  return rules;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isUsernameUnavailableForOrigin(stderr: string, webOrigin: string): boolean {
  const escaped = escapeRegExp(webOrigin);
  return new RegExp(`could not read Username for '${escaped}(?:/[^'\\r\\n]*)?'`, "iu").test(stderr);
}

function namesOtherRepository(
  stderr: string,
  owner: string,
  name: string | null,
  webOrigin: string,
): boolean {
  const pattern = new RegExp(
    `^fatal: (?:could not read Username for|Authentication failed for|unable to access) '${escapeRegExp(webOrigin)}/([a-z0-9][a-z0-9-]*)/([a-z0-9._-]+)[/'?#]`,
    "iu",
  );
  let foundOtherRepository = false;
  for (const line of stderr.split("\n")) {
    if (!GIT_UNAUTHORIZED.test(line)) continue;
    const match = pattern.exec(line);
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
  const encoded = authorization.startsWith("Basic ")
    ? authorization.slice("Basic ".length)
    : undefined;
  let redacted = value.replaceAll(token, "[redacted]").replaceAll(authorization, "[redacted]");
  if (encoded) redacted = redacted.replaceAll(encoded, "[redacted]");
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
