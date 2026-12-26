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
import { gitHubCheckoutNetworkPolicy, gitHubRemoteUrl, isFullGitSha } from "#shared/git.js";
import { shellQuote } from "#shared/shell-quote.js";

const DEFAULT_CHECKOUT_DEPTH = 1;
const GITHUB_CHECKOUT_NETWORK_HINT =
  "Verify the GitHub App installation has access to this repository.";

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
  });
  const remote = gitHubRemoteUrl({ owner: descriptor.owner, repo: descriptor.repo });
  const fetchedRef = isFullGitSha(checkoutRef) ? checkoutRef : "FETCH_HEAD";

  if (typeof sandbox.getNetworkPolicy !== "function") {
    throw new Error(
      "GitHub checkout requires a sandbox provider that implements getNetworkPolicy() so the prior network policy can be restored after fetching.",
    );
  }
  const priorNetworkPolicy = await sandbox.getNetworkPolicy();
  if (hasRedactedNetworkPolicyHeader(priorNetworkPolicy)) {
    throw new Error(
      "GitHub checkout cannot safely restore the sandbox network policy because its credential-broker headers are redacted.",
    );
  }
  const restorePolicy = priorNetworkPolicy ?? "allow-all";

  let failed = false;
  let restoreError: unknown;
  let checkoutResult: GitHubCheckout | undefined;
  try {
    await sandbox.setNetworkPolicy(gitHubCheckoutNetworkPolicy(token), { persist: false });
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
    checkoutResult = {
      baseRef: descriptor.baseRef,
      path: checkoutPath,
      ref: checkoutRef,
      sha,
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await sandbox.setNetworkPolicy(restorePolicy, { persist: false });
    } catch (error) {
      if (!failed) restoreError = error;
    }
  }
  if (restoreError !== undefined) throw restoreError;
  return checkoutResult!;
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

function hasRedactedNetworkPolicyHeader(policy: unknown): boolean {
  if (policy === null || typeof policy !== "object") return false;
  const allow = Reflect.get(policy, "allow");
  if (allow === null || typeof allow !== "object") return false;
  for (const rules of Object.values(allow)) {
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      if (rule === null || typeof rule !== "object") continue;
      const transforms = Reflect.get(rule, "transform");
      if (!Array.isArray(transforms)) continue;
      for (const transform of transforms) {
        if (transform === null || typeof transform !== "object") continue;
        const headers = Reflect.get(transform, "headers");
        if (headers === null || typeof headers !== "object") continue;
        if (Object.values(headers).some((value) => value === "<redacted>")) {
          return true;
        }
      }
    }
  }
  return false;
}
