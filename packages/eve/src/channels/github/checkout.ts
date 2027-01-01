import {
  UnsupportedSandboxNetworkPolicyError,
  type SandboxNetworkPolicy,
  type SandboxNetworkRule,
} from "#shared/sandbox-network-policy.js";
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
import { gitHubGitBrokerNetworkPolicy, gitHubRemoteUrl, isFullGitSha } from "#shared/git.js";
import { shellQuote } from "#shared/shell-quote.js";

const DEFAULT_CHECKOUT_DEPTH = 1;
const GITHUB_CHECKOUT_NETWORK_HINT =
  "Verify the GitHub App installation has access to this repository.";

export class GitHubCredentialRevocationError extends Error {
  override readonly name = "GitHubCredentialRevocationError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

interface GitHubCheckoutOptions {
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
  sandbox: NetworkPolicySandboxSession,
  input: GitHubCheckoutInput,
): Promise<GitHubCheckout> {
  const descriptor = await resolveCheckoutDescriptor(input);
  const checkoutPath = sandbox.resolvePath(input.path ?? ".");
  const checkoutRef = resolveCheckoutRef(input.ref, descriptor);

  if (isFullGitSha(checkoutRef)) {
    const currentHead = await readCheckoutHead(sandbox, checkoutPath);
    if (currentHead === checkoutRef) {
      const previousPolicy = readSandboxNetworkPolicy(sandbox);
      const restorePolicy = sanitizeRestoreNetworkPolicy(previousPolicy);
      if (previousPolicy !== undefined && restorePolicy !== previousPolicy) {
        try {
          await sandbox.setNetworkPolicy(restorePolicy, { persist: false });
        } catch (revocationError) {
          throw new GitHubCredentialRevocationError(
            "Could not revoke the brokered GitHub credential from the sandbox.",
            { cause: revocationError },
          );
        }
      }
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
  const token = await resolveGitHubInstallationToken({
    api: input.api,
    credentials: input.credentials,
    installationId: descriptor.installationId,
    permissions: { contents: "read" },
    repositories: [descriptor.repo],
  });
  const remote = gitHubRemoteUrl({ owner: descriptor.owner, repo: descriptor.repo });
  const fetchedRef = isFullGitSha(checkoutRef) ? checkoutRef : "FETCH_HEAD";
  const previousPolicy = readSandboxNetworkPolicy(sandbox);
  const restorePolicy = sanitizeRestoreNetworkPolicy(previousPolicy);
  let brokerPolicyApplied = false;

  let outcome:
    | { readonly ok: true; readonly value: GitHubCheckout }
    | { readonly error: unknown; readonly ok: false };
  try {
    try {
      await sandbox.setNetworkPolicy(gitHubGitBrokerNetworkPolicy(token, restorePolicy), {
        persist: false,
      });
      brokerPolicyApplied = true;
    } catch (error) {
      if (!(error instanceof UnsupportedSandboxNetworkPolicyError)) {
        brokerPolicyApplied = true;
      }
      throw error;
    }

    await runCheckoutCommand({
      command: `mkdir -p ${shellQuote(checkoutPath)}`,
      label: "create checkout directory",
      sandbox,
    });
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && git init`,
      label: "initialize git repository",
      sandbox,
    });
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && git remote remove origin >/dev/null 2>&1 || true`,
      label: "reset git remote",
      sandbox,
    });
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && git remote add origin ${shellQuote(remote)}`,
      label: "configure git remote",
      sandbox,
    });
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(
        checkoutRef,
      )}`,
      label: "fetch GitHub ref",
      sandbox,
    });
    await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && git checkout --detach ${shellQuote(fetchedRef)}`,
      label: "checkout GitHub ref",
      sandbox,
    });
    if (input.includeBase === true && descriptor.baseSha !== null) {
      await runCheckoutCommand({
        command: `cd ${shellQuote(checkoutPath)} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(
          descriptor.baseSha,
        )}`,
        label: "fetch GitHub base ref",
        sandbox,
      });
    }

    const head = await runCheckoutCommand({
      command: `cd ${shellQuote(checkoutPath)} && git rev-parse HEAD`,
      label: "resolve checked out commit",
      sandbox,
    });
    const sha = head.stdout.trim() || descriptor.headSha || checkoutRef;
    outcome = {
      ok: true,
      value: {
        baseRef: descriptor.baseRef,
        path: checkoutPath,
        ref: checkoutRef,
        sha,
      },
    };
  } catch (error) {
    outcome = { error, ok: false };
  }

  if (brokerPolicyApplied) {
    try {
      await sandbox.setNetworkPolicy(restorePolicy, { persist: false });
    } catch (revocationError) {
      throw new GitHubCredentialRevocationError(
        "Could not revoke the brokered GitHub credential from the sandbox.",
        {
          cause: outcome.ok
            ? revocationError
            : new AggregateError([outcome.error, revocationError]),
        },
      );
    }
  }

  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

const GITHUB_BROKER_PRIMARY_DOMAIN = "github.com";
const GITHUB_BROKER_CODELOAD_DOMAIN = "codeload.github.com";

function readCheckoutBrokerAuthorization(rule: SandboxNetworkRule): string | undefined {
  if (rule.match !== undefined || rule.transform === undefined || rule.transform.length !== 1) {
    return undefined;
  }
  const headers = rule.transform[0]?.headers;
  if (headers === undefined) return undefined;
  const entries = Object.entries(headers);
  if (entries.length !== 1) return undefined;
  const [key, value] = entries[0]!;
  return key.toLowerCase() === "authorization" && value.startsWith("Basic ") ? value : undefined;
}

function sanitizeRestoreNetworkPolicy(
  policy: SandboxNetworkPolicy | undefined,
): SandboxNetworkPolicy {
  if (policy === undefined) return "deny-all";
  if (typeof policy === "string") return policy;
  if (policy.allow === undefined || Array.isArray(policy.allow)) return policy;

  const codeloadBrokerCounts = new Map<string, number>();
  const githubBrokerCounts = new Map<string, number>();
  for (const [domain, rules] of Object.entries(policy.allow)) {
    const normalized = domain.toLowerCase();
    const counts =
      normalized === GITHUB_BROKER_CODELOAD_DOMAIN
        ? codeloadBrokerCounts
        : normalized === GITHUB_BROKER_PRIMARY_DOMAIN
          ? githubBrokerCounts
          : undefined;
    if (counts === undefined) continue;
    for (const rule of rules) {
      const authValue = readCheckoutBrokerAuthorization(rule);
      if (authValue !== undefined) {
        counts.set(authValue, (counts.get(authValue) ?? 0) + 1);
      }
    }
  }
  if (codeloadBrokerCounts.size === 0 || githubBrokerCounts.size === 0) {
    return policy;
  }

  const pairedCounts = new Map<string, number>();
  for (const [value, codeloadCount] of codeloadBrokerCounts) {
    const paired = Math.min(codeloadCount, githubBrokerCounts.get(value) ?? 0);
    if (paired > 0) pairedCounts.set(value, paired);
  }
  const hasPairedValue = pairedCounts.size > 0;
  const codeloadRemaining = new Map(pairedCounts);
  const githubRemaining = new Map(pairedCounts);

  let strippedAny = false;
  const allowEntries: [string, readonly SandboxNetworkRule[]][] = [];
  for (const [domain, rules] of Object.entries(policy.allow)) {
    const normalized = domain.toLowerCase();
    if (
      normalized !== GITHUB_BROKER_PRIMARY_DOMAIN &&
      normalized !== GITHUB_BROKER_CODELOAD_DOMAIN
    ) {
      allowEntries.push([domain, rules]);
      continue;
    }
    const remainingMap =
      normalized === GITHUB_BROKER_CODELOAD_DOMAIN ? codeloadRemaining : githubRemaining;
    let strippedDomain = false;
    const remainingRules: SandboxNetworkRule[] = [];
    for (const rule of rules) {
      const authValue = readCheckoutBrokerAuthorization(rule);
      if (authValue !== undefined) {
        if (!hasPairedValue) {
          strippedDomain = true;
          continue;
        }
        const remaining = remainingMap.get(authValue) ?? 0;
        if (remaining > 0) {
          remainingMap.set(authValue, remaining - 1);
          strippedDomain = true;
          continue;
        }
      }
      remainingRules.push(rule);
    }
    if (strippedDomain) strippedAny = true;
    if (strippedDomain && remainingRules.length === 0) continue;
    allowEntries.push([domain, remainingRules]);
  }

  if (!strippedAny) return policy;

  if (allowEntries.length === 0) {
    if (policy.subnets?.allow !== undefined && policy.subnets.allow.length > 0) {
      return { allow: {}, subnets: policy.subnets };
    }
    return "deny-all";
  }
  if (
    policy.subnets === undefined &&
    allowEntries.length === 1 &&
    allowEntries[0]?.[0] === "*" &&
    allowEntries[0][1].length === 0
  ) {
    return "allow-all";
  }
  return {
    ...(policy.subnets !== undefined && { subnets: policy.subnets }),
    allow: Object.fromEntries(allowEntries),
  };
}

function readSandboxNetworkPolicy(
  sandbox: NetworkPolicySandboxSession,
): SandboxNetworkPolicy | undefined {
  if (typeof sandbox.getNetworkPolicy === "function") {
    return sandbox.getNetworkPolicy();
  }
  return sandbox.networkPolicy;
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
  readonly label: string;
  readonly sandbox: SandboxSession;
}): Promise<{ readonly stderr: string; readonly stdout: string }> {
  const result = await input.sandbox.run({ command: input.command });
  const stderr = String(result.stderr ?? "");
  const stdout = String(result.stdout ?? "");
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
