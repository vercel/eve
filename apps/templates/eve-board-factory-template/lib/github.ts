type Env = Record<string, string | undefined>;

/** This factory's own repo, on a deployment from Git: null anywhere else. */
export function ownRepo(env: Env = process.env): string | null {
  return env.VERCEL_GIT_REPO_OWNER && env.VERCEL_GIT_REPO_SLUG
    ? `${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}`
    : null;
}

/**
 * The repos a thread's GitHub token covers. A thread synced from GitHub covers its own repo alone,
 * read from where the board says its root came from (`origin`, which only the board writes, unlike
 * labels), and only when that's one of `repos`. Any other thread covers all of `repos`. No root, as
 * when reading it failed, covers nothing.
 */
export function threadRepos(
  root: { origin?: { thread?: string | null } | null } | null,
  repos: string[],
): string[] {
  if (!root) return [];
  // github:<owner>/<repo>:<number>, its sync's key first.
  const from = root.origin?.thread?.match(/^[^:]+:([^/:]+\/[^/:]+):/)?.[1]?.toLowerCase();
  if (!from) return repos;
  return repos.filter((repo) => repo.toLowerCase() === from);
}

export const READ_ONLY_GITHUB_PERMISSIONS = [
  "contents:read",
  "issues:read",
  "pull_requests:read",
  "metadata:read",
] as const;

export const MINIMAL_READ_GITHUB_PERMISSIONS = ["contents:read", "metadata:read"] as const;

const WRITE_GITHUB_PERMISSIONS = new Set(["admin", "maintain", "write"]);
const GITHUB_ACTOR = /(?:^|\+)github:/;
const GITHUB_USER_ID = /^(?:[^+]+\+)?github:user:(\d+)$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

export type GitHubSender = { login: string | null; id: number | null };

export type ThreadMessage = {
  id?: string;
  revision?: number;
  channel?: string;
  by: { actor?: string; principal: string; profile: string | null };
  author?: { id?: string; name?: string | null; platform?: string; isBot?: boolean } | null;
  origin?: { thread?: string | null } | null;
};

/**
 * Identifies a GitHub-originated message's sender, or returns null when the message came from the
 * board or Slack rather than GitHub. Any GitHub message whose login or numeric user ID cannot be
 * parsed still returns a non-null sender with null fields so callers fail closed to read-only.
 */
export function githubSender(message: ThreadMessage | null | undefined): GitHubSender | null {
  if (!message) return null;
  const fromGitHub =
    message.author?.platform === "github" ||
    GITHUB_ACTOR.test(message.by.profile ?? "") ||
    GITHUB_ACTOR.test(message.by.actor ?? "") ||
    GITHUB_ACTOR.test(message.author?.id ?? "") ||
    GITHUB_ACTOR.test(message.by.principal) ||
    Boolean(message.origin?.thread?.startsWith("github:"));
  if (!fromGitHub) return null;
  const idText =
    message.by.profile ?? message.by.actor ?? message.author?.id ?? message.by.principal;
  const idMatch = GITHUB_USER_ID.exec(idText);
  const parsedId = idMatch ? Number(idMatch[1]) : null;
  const id = parsedId !== null && Number.isSafeInteger(parsedId) ? parsedId : null;
  const rawLogin = message.author?.name ?? "";
  const login = GITHUB_LOGIN.test(rawLogin) ? rawLogin : null;
  return { login, id };
}

/**
 * The latest message in a thread that did not come from the agent or its watcher, used to decide
 * the turn's authorization. Falls back to the thread root when only the agent has written.
 */
export function latestTrigger<T extends ThreadMessage>(
  thread: { message: T; replies: T[] },
  isAgent: (message: T) => boolean,
): T {
  const all = [thread.message, ...thread.replies];
  for (let i = all.length - 1; i >= 0; i--) {
    const candidate = all[i]!;
    if (!isAgent(candidate)) return candidate;
  }
  return thread.message;
}

/**
 * Stable cache key binding sandbox credentials to the current authorizing message, sender,
 * channel, and repo scope. Returns null when the thread or deployment identity could not be read
 * so callers fail closed and never reuse stale credentials.
 */
export function credentialTriggerKey<T extends ThreadMessage>(
  thread: { message: T; replies: T[] } | null,
  principal: string | null,
  isAgent: (message: T) => boolean,
  repos: readonly string[],
): string | null {
  if (!thread || principal === null) return null;
  const trigger = latestTrigger(thread, isAgent);
  const sender = githubSender(trigger);
  return JSON.stringify({
    id: trigger.id ?? null,
    revision: trigger.revision ?? null,
    actor: trigger.by.actor ?? null,
    principal: trigger.by.principal,
    profile: trigger.by.profile,
    sender,
    channel: thread.message.channel ?? null,
    repos,
  });
}

/**
 * Verifies server-side that a GitHub sender currently holds write, maintain, or admin permission
 * on `repo` (owner/name), checking both the permission level and the numeric GitHub user ID.
 * Fails closed on any error or mismatch.
 */
export async function hasRepoWritePermission(
  repo: string,
  sender: GitHubSender,
  token: string,
  request: typeof fetch = fetch,
): Promise<boolean> {
  if (!sender.login || sender.id === null) return false;
  const [owner, name] = repo.split("/");
  if (!owner || !name) return false;
  try {
    const response = await request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(sender.login)}/permission`,
      {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "eve-board-factory",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return false;
    const body = (await response.json()) as {
      permission?: string;
      user?: { id?: number };
    };
    return body.user?.id === sender.id && WRITE_GITHUB_PERMISSIONS.has(body.permission ?? "");
  } catch {
    return false;
  }
}

/**
 * What Connect needs to mint a GitHub token for `repos` alone, and with `permissions` (like
 * `contents:write`), only those. A token covers one org: the first repo's.
 */
export function githubScope(repos: string[], permissions?: readonly string[]) {
  const org = repos[0]?.split("/")[0];
  if (!org) return null;
  const repositories = repos
    .filter((repo) => repo.split("/")[0] === org)
    .map((repo) => repo.split("/")[1]!);
  const detail: {
    type: "github_app_installation";
    org: string;
    repositories: string[];
    permissions?: string[];
  } = {
    type: "github_app_installation",
    org,
    repositories,
  };
  if (permissions) detail.permissions = [...permissions];
  return [detail];
}
