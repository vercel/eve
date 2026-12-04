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
import { validateRepositoryRoot } from "./repository-root.ts";
import { withSandboxLeaseLock } from "./sandbox-lease-lock.ts";
import { connectUserAuthorization } from "./connect-user-auth.ts";
import { GITHUB_REPOSITORY_SEGMENT, GITHUB_TARGET, ISOLATION_USER } from "./github-shell-schema.ts";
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
  /**
   * Runs each brokered command as this dedicated sandbox user instead of the agent's user, so other
   * sandbox processes cannot read the command's credential placeholder from `/proc`. The user owns
   * the workspace while the command runs, and the command is refused when repository git config
   * sets a key outside a short allowlist. Requires a provider that runs privileged commands, an
   * image where the user exists, and an agent user without root access.
   */
  readonly isolation?: { readonly user: string };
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
const HARDENED_GIT_CONFIG: readonly [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.askPass", ""],
  ["credential.helper", ""],
  ["http.proxy", ""],
  ["http.sslVerify", "true"],
];
const ISOLATED_GIT_CONFIG: readonly [string, string][] = [
  ["core.attributesFile", "/dev/null"],
  ["safe.bareRepository", "explicit"],
];
const TRUSTED_PATH = "/usr/local/bin:/usr/bin:/bin";
export const ISOLATION_REFUSED_EXIT_CODE = 78;
const leaseQueues = new Map<string, Promise<void>>();
const EXECUTABLES = new Set(["gh", "git", "gh-signed-commit"]);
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
    const installation: {
      type: "github_app_installation";
      org: string;
      repositories?: string[];
      permissions?: string[];
    } = { type: "github_app_installation", org: owner! };
    if (name) installation.repositories = [name];
    if (config.permissions) installation.permissions = [...config.permissions];
    return await (dependencies.getConnectToken ?? getToken)(config.connector, {
      authorizationDetails: [installation],
      subject: { type: "app" },
    });
  })();
  const [sandboxResult, tokenResult] = await Promise.allSettled([sandboxTask, tokenTask]);
  if (sandboxResult.status === "rejected") throw sandboxResult.reason;
  if (tokenResult.status === "rejected") throw tokenResult.reason;
  const { sandbox, workingDirectory } = sandboxResult.value;
  const token = tokenResult.value;
  const invocationId = crypto.randomUUID();
  const bodyFile = `/tmp/eve-git-body-${invocationId}.md`;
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
  const commandArgv = coAuthor
    ? await attributeCommand(argv, coAuthorTrailer(coAuthor), sandbox, workingDirectory, bodyFile)
    : argv;
  if (!Array.isArray(commandArgv)) {
    throw new GitHubCommandInputError(
      `Pull request body file ${JSON.stringify(commandArgv.missingBodyFile)} not found.`,
    );
  }
  const wroteBodyFile =
    commandArgv !== argv &&
    commandArgv.some((arg) => arg === bodyFile || arg.endsWith(`=${bodyFile}`));

  const executable = executablePath(commandArgv[0]!);
  const invocation = `${shellQuote(executable)} ${commandArgv.slice(1).map(shellQuote).join(" ")}`;
  const isolation = config.isolation;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const placeholder = `eve-github-${crypto.randomUUID()}`;
  const githubConfig = `/tmp/eve-code-gh-${invocationId}`;
  const placeholderAuthorization = `Basic ${Buffer.from(`x-access-token:${placeholder}`).toString("base64")}`;
  const rules = leaseRules(commandArgv[0]!, owner, name, {
    authorization,
    placeholder,
    placeholderAuthorization,
    token,
  });
  const cleanupPaths = wroteBodyFile ? [githubConfig, bodyFile] : [githubConfig];
  const workspace = posix.resolve("/", sandbox.resolvePath(""));
  const command = isolation
    ? isolatedCommand({
        cleanup: cleanupPaths,
        home: githubConfig,
        invocation,
        user: isolation.user,
        workingDirectory,
        workspace,
      })
    : `cd ${shellQuote(workingDirectory)} && exec ${invocation}`;
  let cleanupPathsRemoved = false;
  let ranCommand = false;
  let result: Awaited<ReturnType<SandboxSession["run"]>>;
  try {
    result = await withGitHubCredentialLease(
      sandbox,
      dependencies,
      invocationId,
      rules,
      () => {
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
          ...HARDENED_GIT_CONFIG,
          ...(isolation ? ISOLATED_GIT_CONFIG : []),
        ];
        env.GIT_CONFIG_COUNT = String(gitConfig.length);
        gitConfig.forEach(([key, value], index) => {
          env[`GIT_CONFIG_KEY_${index}`] = key;
          env[`GIT_CONFIG_VALUE_${index}`] = value;
        });
        env.GIT_TERMINAL_PROMPT = "0";
        env.PATH = TRUSTED_PATH;
        if (isolation) {
          env.GIT_ATTR_NOSYSTEM = "1";
          env.GIT_CONFIG_GLOBAL = "/dev/null";
          env.GIT_CONFIG_NOSYSTEM = "1";
          env.GIT_CEILING_DIRECTORIES = posix.dirname(workspace);
          return sandbox.run({ command, env, privileged: true });
        }
        return sandbox.run({ command, env });
      },
      config.broker,
      cleanupPaths,
      () => {
        cleanupPathsRemoved = true;
      },
    );
  } finally {
    if (!cleanupPathsRemoved) {
      if (ranCommand) {
        await sandbox.removePath({ path: githubConfig, recursive: true, force: true });
      }
      if (wroteBodyFile) {
        await sandbox.removePath({ path: bodyFile, force: true });
      }
    }
  }
  const outsideLease =
    argv[0] === "git" &&
    owner !== null &&
    result.exitCode !== 0 &&
    namesOtherRepository(result.stderr, owner, name);
  if (
    userAuth &&
    !outsideLease &&
    result.exitCode !== 0 &&
    (GITHUB_UNAUTHORIZED.test(result.stderr) || GITHUB_USERNAME_UNAVAILABLE.test(result.stderr))
  ) {
    dependencies.requireAuth!(userAuth);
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
  lockOwner: string,
  rules: LeaseRules,
  run: () => PromiseLike<T>,
  broker: GitHubConfig["broker"],
  cleanupPaths: readonly string[],
  onCleanupPathsRemoved: () => void,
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
      lockOwner,
      async () => {
        await broker(sandbox, rules);
        return await run();
      },
      {
        cleanup: () => broker(sandbox, null),
        cleanupPaths,
        onCleanupPathsRemoved,
        ...(abortSignal !== undefined && { signal: abortSignal }),
      },
    );
  } finally {
    release();
    if (leaseQueues.get(sessionId) === current) leaseQueues.delete(sessionId);
  }
}

const ISOLATION_REFUSE =
  'eve_refuse() { printf "eve: refusing to run this GitHub command as %s: %s\\n" "$user" "$1" >&2; return 1; }';

const ISOLATION_SCRIPT = [
  "set -u",
  "unset CDPATH",
  'ws=$(cd -- "$ws" && pwd -P) || exit 1',
  'uid=$(id -u -- "$user") && gid=$(id -g -- "$user") || exit 1',
  'owner=$(stat -c %u:%g -- "$ws") || exit 1',
  'if [ "${owner%%:*}" = "$uid" ]; then',
  '  [ -n "${SUDO_UID:-}" ] || { printf "eve: %s is owned by %s; give it back to the agent user and retry.\\n" "$ws" "$user" >&2; exit 1; }',
  '  owner="$SUDO_UID:${SUDO_GID:-$SUDO_UID}"',
  "fi",
  "pid=",
  'eve_restore() { chown -hR --from="$uid" -- "$owner" "$ws"; rm -rf -- "${cleanup[@]}"; }',
  'eve_signal() { if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null; wait "$pid"; fi; eve_restore; exit 143; }',
  "trap eve_signal TERM INT HUP",
  ISOLATION_REFUSE,
  "eve_handoff() {",
  "  local path=$ws entry",
  '  while [ "$path" != / ]; do',
  '    path=$(dirname -- "$path")',
  '    [ -n "$(find "$path" -maxdepth 0 \\( -user 0 -o -user "$uid" \\) \\( ! -perm /0022 -o -perm -1000 \\) -print)" ] || { eve_refuse "$path can be changed by users other than root and $user"; return; }',
  "  done",
  '  entry=$(find "$ws" -type d \\( -perm /0022 -o ! \\( -user 0 -o -user "$uid" \\) \\) -print -quit) || { eve_refuse "cannot list every directory in $ws"; return; }',
  '  [ -z "$entry" ] || { eve_refuse "$entry can be changed by users other than $user. Remove group and world write access with: chmod go-w $entry"; return; }',
  "}",
  'chown -hR --from="${owner%%:*}" -- "$uid:$gid" "$ws" || { eve_restore; exit 1; }',
  `status=${ISOLATION_REFUSED_EXIT_CODE}`,
].join("\n");

const ISOLATION_VALIDATE = [
  "set -u",
  "unset CDPATH",
  ISOLATION_REFUSE,
  "eve_allowed() {",
  '  case "$1" in',
  "    core.repositoryformatversion | core.filemode | core.bare | core.logallrefupdates | core.ignorecase | core.precomposeunicode | core.symlinks | core.autocrlf | core.eol | core.safecrlf | core.sparsecheckout | core.sparsecheckoutcone | core.untrackedcache | core.fsmonitor | core.hookspath) ;;",
  "    remote.*.url | remote.*.pushurl | remote.*.fetch | remote.*.push | remote.*.tagopt | remote.*.prune | remote.*.mirror | remote.*.promisor | remote.*.partialclonefilter | remote.*.gh-resolved) ;;",
  "    branch.*.remote | branch.*.merge | branch.*.rebase | branch.*.pushremote | submodule.*.url | submodule.*.active) ;;",
  "    user.name | user.email | init.defaultbranch | pull.rebase | pull.ff | push.default | push.autosetupremote | fetch.prune | gc.auto | http.postbuffer | index.sparse) ;;",
  "    extensions.objectformat | extensions.partialclone | extensions.refstorage | extensions.worktreeconfig | lfs.repositoryformatversion) ;;",
  "    *) return 1 ;;",
  "  esac",
  "}",
  'eve_fresh() { local tmp; tmp=$(mktemp -- "$1.eve-XXXXXX") && cat -- "$1" >"$tmp" && chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$1"; }',
  'eve_target() { local target=; IFS= read -r target <"$1" || [ -n "$target" ] || return 1; target=${target#"$2"}; [ -n "$target" ] && (cd -- "$(dirname -- "$1")" && cd -- "$target" && pwd -P); }',
  'eve_gitpath() { case "$1/" in "$ws"/.git/* | "$ws"/*/.git/*) return 0 ;; esac; return 1; }',
  "eve_validate() {",
  "  local cwd entry file key keys links target",
  "  local -a entries files",
  '  cwd=$(cd -- "$dir" && pwd -P) || return 1',
  '  case "$cwd/" in "$ws"/*) ;; *) eve_refuse "$dir resolves outside $ws"; return ;; esac',
  '  mapfile -d "" -t entries < <(find "$ws" -name .git -prune -print0)',
  '  wait $! || { eve_refuse "cannot list every directory in $ws"; return; }',
  '  for entry in "${entries[@]}"; do',
  '    if [ -L "$entry" ] || { [ ! -d "$entry" ] && [ ! -f "$entry" ]; }; then eve_refuse "$entry is not a regular file or directory"; return; fi',
  '    if [ -f "$entry" ]; then',
  '      eve_fresh "$entry" || return',
  '      target=$(eve_target "$entry" "gitdir: ") && eve_gitpath "$target" || { eve_refuse "$entry points outside the git directories in $ws"; return; }',
  "      continue",
  "    fi",
  '    links=$(cd -- "$entry" && find . -type l ! -path "./hooks/*" -print -quit) || { eve_refuse "cannot list every directory in $entry"; return; }',
  '    [ -z "$links" ] || { eve_refuse "$entry contains a symbolic link"; return; }',
  '    mapfile -d "" -t files < <(cd -- "$entry" && find . \\( -name config -o -name config.worktree -o -name commondir \\) ! -path "./refs/*" ! -path "./logs/*" -type f -print0)',
  '    wait $! || { eve_refuse "cannot list every directory in $entry"; return; }',
  '    for file in "${files[@]}"; do',
  '      file="$entry/${file#./}"',
  '      eve_fresh "$file" || return',
  '      if [ "${file##*/}" = commondir ]; then',
  '        target=$(eve_target "$file" "") && eve_gitpath "$target" || { eve_refuse "$file points outside the git directories in $ws"; return; }',
  "        continue",
  "      fi",
  '      keys=$(cd / && git config --file "$file" --no-includes --name-only --list) || { eve_refuse "git cannot read $file"; return; }',
  "      while IFS= read -r key; do",
  '        [ -z "$key" ] || eve_allowed "$key" || { eve_refuse "$file sets $key, which isolated commands do not allow in repository config. Remove it with: git config --file $file --unset-all $key"; return; }',
  '      done <<<"$keys"',
  "    done",
  "  done",
  "}",
  `eve_validate || exit ${ISOLATION_REFUSED_EXIT_CODE}`,
  "unset ws dir user",
].join("\n");

export function isolatedCommand(options: {
  readonly cleanup: readonly string[];
  readonly home: string;
  readonly invocation: string;
  readonly user: string;
  readonly workingDirectory: string;
  readonly workspace: string;
}): string {
  if (!ISOLATION_USER.test(options.user)) {
    throw new Error(`Invalid GitHub isolation user ${JSON.stringify(options.user)}.`);
  }
  const user = shellQuote(options.user);
  const home = shellQuote(options.home);
  const inner = [
    ISOLATION_VALIDATE,
    `cd ${shellQuote(options.workingDirectory)} && exec ${options.invocation}`,
  ].join("\n");
  const environment = [
    `HOME=${home}`,
    ...["CONFIG", "CACHE", "DATA", "STATE"].map((kind) => `XDG_${kind}_HOME=${home}`),
    `PATH=${TRUSTED_PATH}`,
    'ws="$ws" dir="$dir" user="$user"',
  ].join(" ");
  const drop = `setpriv --reuid="$uid" --regid="$gid" --init-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- env ${environment} bash --noprofile --norc -c ${shellQuote(inner)}`;
  return [
    `ws=${shellQuote(options.workspace)} dir=${shellQuote(options.workingDirectory)} user=${user}`,
    `cleanup=(${options.cleanup.map(shellQuote).join(" ")})`,
    ISOLATION_SCRIPT,
    `if eve_handoff; then ${drop} & pid=$!; wait "$pid"; status=$?; fi`,
    "eve_restore",
    'exit "$status"',
  ].join("\n");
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
