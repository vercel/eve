import {
  getGitHubPullRequest,
  getGitHubRepository,
  type GitHubApiOptions,
  type GitHubPullRequestDetails,
} from "#public/channels/github/api.js";
import {
  resolveGitHubInstallationToken,
  type GitHubChannelCredentials,
} from "#public/channels/github/auth.js";
import { gitHubGitBrokerNetworkPolicy, gitHubRemoteUrl, isFullGitSha } from "#shared/git.js";
import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";

type NetworkPolicySandboxSession = SandboxSession & {
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

interface GitHubCheckoutInput {
  readonly api?: GitHubApiOptions;
  readonly baseRef?: string | null;
  readonly baseSha?: string | null;
  readonly credentials?: GitHubChannelCredentials;
  readonly defaultBranch?: string | null;
  readonly depth?: number;
  readonly headRef?: string | null;
  readonly headSha?: string | null;
  readonly includeBase?: boolean;
  readonly installationId?: number | null;
  readonly mode?: "full" | "shallow";
  readonly owner?: string;
  readonly path?: string;
  readonly pullRequestNumber?: number | null;
  readonly ref?: string;
  readonly repo?: string;
}

const nonEmpty = (v: unknown) =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

export async function checkoutGitHubRepository(
  sandbox: NetworkPolicySandboxSession,
  input: GitHubCheckoutInput,
): Promise<{
  readonly baseRef: string | null;
  readonly path: string;
  readonly ref: string;
  readonly sha: string;
}> {
  const owner = nonEmpty(input.owner);
  const repo = nonEmpty(input.repo);
  if (!owner || !repo) throw new Error("GitHub checkout requires a repository owner and name.");
  if (input.installationId == null) {
    throw new Error("GitHub checkout requires a GitHub App installation id.");
  }

  const prNum = input.pullRequestNumber ?? null;
  const explicitRef = nonEmpty(input.ref);
  let pr: GitHubPullRequestDetails | null = null;
  if (
    prNum !== null &&
    ((!explicitRef && ((!input.headSha && !input.headRef) || !input.defaultBranch)) ||
      (input.includeBase === true && (!input.baseSha || !input.baseRef)))
  ) {
    pr = await getGitHubPullRequest({
      api: input.api,
      credentials: input.credentials,
      installationId: input.installationId,
      owner,
      pullRequestNumber: prNum,
      repo,
    });
  }

  const defaultBranch =
    nonEmpty(input.defaultBranch) ??
    pr?.defaultBranch ??
    (prNum === null && !explicitRef && !nonEmpty(input.headSha) && !nonEmpty(input.headRef)
      ? ((
          await getGitHubRepository({
            api: input.api,
            credentials: input.credentials,
            installationId: input.installationId,
            owner,
            repo,
          })
        ).defaultBranch ?? null)
      : null);

  const baseRef = input.baseRef ?? pr?.base.ref ?? null;
  const baseSha = input.baseSha ?? pr?.base.sha ?? null;
  const headRef = input.headRef ?? pr?.head.ref ?? null;
  const headSha = input.headSha ?? pr?.head.sha ?? null;

  const checkoutPath = sandbox.resolvePath(input.path ?? ".");
  const checkoutRef =
    explicitRef ??
    headSha ??
    (prNum !== null ? `refs/pull/${prNum}/head` : null) ??
    headRef ??
    defaultBranch;
  if (!checkoutRef) throw new Error("GitHub checkout could not resolve a ref to fetch.");

  const quotedPath = shellQuote(checkoutPath);
  if (isFullGitSha(checkoutRef)) {
    const res = await sandbox.run({
      command: `cd ${quotedPath} && git rev-parse HEAD 2>/dev/null`,
    });
    const currentHead = res.exitCode === 0 ? String(res.stdout ?? "").trim() : "";
    if (isFullGitSha(currentHead) && currentHead === checkoutRef) {
      return { baseRef, path: checkoutPath, ref: checkoutRef, sha: currentHead };
    }
  }

  const depth = input.depth ?? 1;
  if (!Number.isFinite(depth) || depth < 1) {
    throw new Error("GitHub checkout depth must be a positive number.");
  }
  const fetchDepth = input.mode === "full" ? "" : ` --depth ${Math.floor(depth)}`;
  const token = await resolveGitHubInstallationToken({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
  });
  await sandbox.setNetworkPolicy(gitHubGitBrokerNetworkPolicy(token));

  const run = async (command: string, label: string) => {
    const res = await sandbox.run({ command });
    const stderr = String(res.stderr ?? "");
    const stdout = String(res.stdout ?? "");
    if (res.exitCode === 0) return stdout;
    throw new Error(
      [
        `GitHub checkout failed during ${label} (exit ${res.exitCode}).`,
        stderr ? `stderr: ${stderr}` : undefined,
        stdout ? `stdout: ${stdout}` : undefined,
        "Verify the GitHub App installation has access to this repository.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  };

  const remote = gitHubRemoteUrl({ owner, repo });
  const steps: [string, string][] = [
    [`mkdir -p ${quotedPath}`, "create checkout directory"],
    [`cd ${quotedPath} && git init`, "initialize git repository"],
    [`cd ${quotedPath} && git remote remove origin >/dev/null 2>&1 || true`, "reset git remote"],
    [`cd ${quotedPath} && git remote add origin ${shellQuote(remote)}`, "configure git remote"],
    [
      `cd ${quotedPath} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(checkoutRef)}`,
      "fetch GitHub ref",
    ],
    [
      `cd ${quotedPath} && git checkout --detach ${shellQuote(isFullGitSha(checkoutRef) ? checkoutRef : "FETCH_HEAD")}`,
      "checkout GitHub ref",
    ],
    ...(input.includeBase === true && baseSha !== null
      ? [
          [
            `cd ${quotedPath} && GIT_TERMINAL_PROMPT=0 git fetch${fetchDepth} origin ${shellQuote(baseSha)}`,
            "fetch GitHub base ref",
          ] as [string, string],
        ]
      : []),
  ];
  for (const [cmd, label] of steps) await run(cmd, label);
  const head = await run(`cd ${quotedPath} && git rev-parse HEAD`, "resolve checked out commit");
  return {
    baseRef,
    path: checkoutPath,
    ref: checkoutRef,
    sha: head.trim() || headSha || checkoutRef,
  };
}
