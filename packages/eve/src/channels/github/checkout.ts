import { Buffer } from "node:buffer";

import type { NetworkPolicySandboxSession, SandboxSession } from "#shared/sandbox-session.js";
import {
  getGitHubPullRequest,
  getGitHubRepository,
  type GitHubApiOptions,
  type GitHubPullRequestDetails,
} from "#channels/github/api.js";
import {
  hasGitHubInstallationAuth,
  resolveGitHubInstallationToken,
  type GitHubChannelCredentials,
} from "#channels/github/auth.js";
import {
  gitHubGitBrokerNetworkPolicy,
  gitHubRemoteUrl,
  isFullGitSha,
  normalizeGitHubWebBaseUrl,
} from "#shared/git.js";
import { shellQuote } from "#shared/shell-quote.js";

const DEFAULT_CHECKOUT_DEPTH = 1;
const GITHUB_CHECKOUT_NETWORK_HINT =
  "Verify the GitHub App installation has access to this repository.";

interface GitHubCheckoutOptions {
  readonly delivery?: "firewall" | "command";
  readonly depth?: number;
  readonly includeBase?: boolean;
  readonly mode?: "full" | "shallow";
  readonly path?: string;
  readonly ref?: string;
}

interface GitHubCheckout {
  readonly baseRef: string | null;
  readonly path: string;
  readonly ref: string;
  readonly sha: string;
}

interface GitHubCheckoutInput extends GitHubCheckoutOptions {
  readonly api?: GitHubApiOptions;
  readonly baseRef?: string | null;
  readonly baseSha?: string | null;
  readonly credentials?: GitHubChannelCredentials;
  readonly defaultBranch?: string | null;
  readonly headRef?: string | null;
  readonly headSha?: string | null;
  readonly installationId?: number | null;
  readonly owner?: string;
  readonly pullRequestNumber?: number | null;
  readonly repo?: string;
}

export async function checkoutGitHubRepository(
  sandbox: SandboxSession,
  input: GitHubCheckoutInput,
): Promise<GitHubCheckout> {
  const descriptor = await resolveCheckoutDescriptor(input);
  const checkoutPath = sandbox.resolvePath(input.path ?? ".");
  const checkoutRef = resolveCheckoutRef(input.ref, descriptor);

  if (isFullGitSha(checkoutRef)) {
    const currentHead = await readCheckoutHead(sandbox, checkoutPath);
    if (currentHead === checkoutRef) {
      return {
        baseRef: descriptor.baseRef,
        path: checkoutPath,
        ref: checkoutRef,
        sha: currentHead,
      };
    }
  }

  const depth = normalizeCheckoutDepth(input.depth);
  const full = input.mode === "full";
  const fetchDepth = full ? "" : ` --depth ${depth}`;
  const delivery = input.delivery ?? "firewall";
  const webBaseUrl = normalizeGitHubWebBaseUrl(input.api?.webBaseUrl);
  const token = await resolveGitHubInstallationToken({
    api: input.api,
    credentials: input.credentials,
    installationId: descriptor.installationId,
    repository: { owner: descriptor.owner, repo: descriptor.repo },
  });
  const remote = gitHubRemoteUrl({
    owner: descriptor.owner,
    repo: descriptor.repo,
    webBaseUrl,
  });
  const fetchedRef = isFullGitSha(checkoutRef) ? checkoutRef : "FETCH_HEAD";
  const encodedAuthorization = Buffer.from(`x-access-token:${token}`).toString("base64");
  const authorization = `Basic ${encodedAuthorization}`;
  const redact = [token, authorization, encodedAuthorization];
  let fetchEnv: Readonly<Record<string, string>> | undefined;

  if (delivery === "command") {
    fetchEnv = {
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_0: `http.${webBaseUrl}/.extraheader`,
      GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: "/dev/null",
      GIT_CONFIG_KEY_2: "core.fsmonitor",
      GIT_CONFIG_VALUE_2: "false",
      GIT_CONFIG_KEY_3: "protocol.allow",
      GIT_CONFIG_VALUE_3: "never",
      GIT_CONFIG_KEY_4: "protocol.https.allow",
      GIT_CONFIG_VALUE_4: "always",
      GIT_TERMINAL_PROMPT: "0",
    };
  } else {
    if (!hasMutableNetworkPolicy(sandbox)) {
      throw new Error(
        'GitHub checkout requires a sandbox provider with mutable network policy. Use checkout: { delivery: "command" } for Docker or custom sandboxes.',
      );
    }
    await sandbox.setNetworkPolicy(gitHubGitBrokerNetworkPolicy(token, webBaseUrl));
  }

  await runCheckoutCommand({
    command: `mkdir -p ${shellQuote(checkoutPath)}`,
    label: "create checkout directory",
    redact,
    sandbox,
  });
  await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && git init`,
    label: "initialize git repository",
    redact,
    sandbox,
  });
  await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && git remote remove origin >/dev/null 2>&1 || true`,
    label: "reset git remote",
    redact,
    sandbox,
  });
  await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && git remote add origin ${shellQuote(remote)}`,
    label: "configure git remote",
    redact,
    sandbox,
  });
  await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(
      checkoutRef,
    )}`,
    env: fetchEnv,
    label: "fetch GitHub ref",
    redact,
    sandbox,
  });
  await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && git checkout --detach ${shellQuote(fetchedRef)}`,
    label: "checkout GitHub ref",
    redact,
    sandbox,
  });
  if (input.includeBase === true && descriptor.baseSha !== null) {
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(
        descriptor.baseSha,
      )}`,
      env: fetchEnv,
      label: "fetch GitHub base ref",
      redact,
      sandbox,
    });
  }

  const head = await runCheckoutCommand({
    command: `cd ${shellQuote(checkoutPath)} && git rev-parse HEAD`,
    label: "resolve checked out commit",
    redact,
    sandbox,
  });
  const sha = head.stdout.trim() || descriptor.headSha || checkoutRef;
  return {
    baseRef: descriptor.baseRef,
    path: checkoutPath,
    ref: checkoutRef,
    sha,
  };
}

interface ResolvedCheckoutDescriptor {
  readonly baseRef: string | null;
  readonly baseSha: string | null;
  readonly defaultBranch: string | null;
  readonly headRef: string | null;
  readonly headSha: string | null;
  readonly installationId: number | undefined;
  readonly owner: string;
  readonly pullRequestNumber: number | null;
  readonly repo: string;
}

async function resolveCheckoutDescriptor(
  input: GitHubCheckoutInput,
): Promise<ResolvedCheckoutDescriptor> {
  const owner = readNonEmptyString(input.owner);
  const repo = readNonEmptyString(input.repo);
  if (owner === undefined || repo === undefined) {
    throw new Error("GitHub checkout requires a repository owner and name.");
  }
  const installationId = input.installationId ?? undefined;
  if (!hasGitHubInstallationAuth({ credentials: input.credentials, installationId })) {
    throw new Error("GitHub checkout requires a GitHub App installation id or installation token.");
  }

  const pullRequestNumber = input.pullRequestNumber ?? null;
  const explicitRef = readNonEmptyString(input.ref);
  let pullRequest: GitHubPullRequestDetails | null = null;
  if (
    pullRequestNumber !== null &&
    ((explicitRef === undefined &&
      (((input.headSha === undefined || input.headSha === null) &&
        (input.headRef === undefined || input.headRef === null)) ||
        input.defaultBranch === undefined ||
        input.defaultBranch === null)) ||
      (input.includeBase === true && (input.baseSha === undefined || input.baseSha === null)) ||
      (input.includeBase === true && (input.baseRef === undefined || input.baseRef === null)))
  ) {
    pullRequest = await getGitHubPullRequest({
      api: input.api,
      credentials: input.credentials,
      installationId,
      owner,
      pullRequestNumber,
      repo,
    });
  }

  const defaultBranch =
    readNonEmptyString(input.defaultBranch) ??
    pullRequest?.defaultBranch ??
    (await resolveRepositoryDefaultBranch(input, {
      owner,
      pullRequestNumber,
      repo,
    }));

  return {
    baseRef: input.baseRef ?? pullRequest?.base.ref ?? null,
    baseSha: input.baseSha ?? pullRequest?.base.sha ?? null,
    defaultBranch,
    headRef: input.headRef ?? pullRequest?.head.ref ?? null,
    headSha: input.headSha ?? pullRequest?.head.sha ?? null,
    installationId,
    owner,
    pullRequestNumber,
    repo,
  };
}

async function resolveRepositoryDefaultBranch(
  input: GitHubCheckoutInput,
  descriptor: {
    readonly owner: string;
    readonly pullRequestNumber: number | null;
    readonly repo: string;
  },
): Promise<string | null> {
  if (descriptor.pullRequestNumber !== null) return null;
  if (readNonEmptyString(input.ref) !== undefined) return null;
  if (readNonEmptyString(input.headSha) !== undefined) return null;
  if (readNonEmptyString(input.headRef) !== undefined) return null;
  return (
    (
      await getGitHubRepository({
        api: input.api,
        credentials: input.credentials,
        installationId: input.installationId ?? undefined,
        owner: descriptor.owner,
        repo: descriptor.repo,
      })
    ).defaultBranch ?? null
  );
}

function resolveCheckoutRef(
  explicitRef: string | undefined,
  descriptor: ResolvedCheckoutDescriptor,
): string {
  if (explicitRef !== undefined && explicitRef.trim().length > 0) return explicitRef.trim();
  if (descriptor.headSha !== null) return descriptor.headSha;
  if (descriptor.pullRequestNumber !== null)
    return `refs/pull/${descriptor.pullRequestNumber}/head`;
  if (descriptor.headRef !== null) return descriptor.headRef;
  if (descriptor.defaultBranch !== null) return descriptor.defaultBranch;
  throw new Error("GitHub checkout could not resolve a ref to fetch.");
}

async function readCheckoutHead(
  sandbox: SandboxSession,
  checkoutPath: string,
): Promise<string | null> {
  const result = await sandbox.run({
    command: `cd ${shellQuote(checkoutPath)} && git rev-parse HEAD 2>/dev/null`,
  });
  if (result.exitCode !== 0) return null;
  const head = String(result.stdout ?? "").trim();
  return isFullGitSha(head) ? head : null;
}

async function runCheckoutCommand(input: {
  readonly command: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly label: string;
  readonly redact?: readonly string[];
  readonly sandbox: SandboxSession;
}): Promise<{ readonly stderr: string; readonly stdout: string }> {
  const result = await input.sandbox.run(
    input.env === undefined
      ? { command: input.command }
      : { command: input.command, env: input.env },
  );
  const stderr = redactSecrets(String(result.stderr ?? ""), input.redact);
  const stdout = redactSecrets(String(result.stdout ?? ""), input.redact);
  if (result.exitCode === 0) return { stderr, stdout };
  throw new Error(
    [
      `GitHub checkout failed during ${input.label} (exit ${result.exitCode}).`,
      stderr ? `stderr: ${stderr}` : undefined,
      stdout ? `stdout: ${stdout}` : undefined,
      GITHUB_CHECKOUT_NETWORK_HINT,
    ]
      .filter((part): part is string => part !== undefined)
      .join(" "),
  );
}

function hasMutableNetworkPolicy(sandbox: SandboxSession): sandbox is NetworkPolicySandboxSession {
  return (
    "setNetworkPolicy" in sandbox &&
    typeof (sandbox as { readonly setNetworkPolicy?: unknown }).setNetworkPolicy === "function"
  );
}

function redactSecrets(value: string, secrets: readonly string[] | undefined): string {
  if (!value || !secrets) return value;
  let result = value;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.replaceAll(secret, "[redacted]");
  }
  return result;
}

function normalizeCheckoutDepth(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CHECKOUT_DEPTH;
  if (!Number.isFinite(value) || value < 1) {
    throw new Error("GitHub checkout depth must be a positive number.");
  }
  return Math.floor(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
