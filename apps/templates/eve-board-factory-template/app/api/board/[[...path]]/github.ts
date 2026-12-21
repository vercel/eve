import { getToken } from "@vercel/connect";
import type { SyncFn } from "@vercel/board/sync";
import type { GitHubEvent, GitHubRepo } from "@vercel/board/sync-github";
import { repoConfig, type RepoConfig, type RepoEntry } from "./channels.ts";

type Side = { repo?: { full_name?: string } | null } | undefined;
type PR = { user?: { login?: string }; head?: Side; base?: Side };

/** A fork's branch, or a fork that's since gone. */
const fromFork = (pr: PR) =>
  !pr.base?.repo?.full_name || pr.head?.repo?.full_name !== pr.base.repo.full_name;

/**
 * `repos()`'s map, but two kinds of PR start no thread: forks (reviewing them would run fork code
 * alongside the agent's GitHub token) and the factory's own PRs (it follows those from the thread
 * that opened them). Per-repo `RepoConfig` options control PR routing (`prs`) and issue-body
 * capture (`public: true`).
 */
export function withoutForksOrOwn(
  map: Record<string, RepoEntry>,
  factory: () => Promise<string | null>,
): Record<string, GitHubRepo> {
  return Object.fromEntries(
    Object.entries(map).map(([repo, entry]) => [repo, intoUnless(repoConfig(entry), factory)]),
  );
}

/** Like `into()` from `@vercel/board/sync`, which imports everything. */
function intoUnless(
  config: RepoConfig,
  factory: () => Promise<string | null>,
): SyncFn<GitHubEvent> {
  const { channel, public: isPublic = false, prs = "all" } = config;
  const prChannel = prs === "board-only" ? `${channel}-prs` : channel;
  return async (sync) => {
    if (sync.direction !== "in") return;
    if (isPublic && sync.event.type === "issue.opened") {
      // Board's issue lifecycle root omits the body; keep the webhook snapshot so public-repo
      // triage and isolated `public-issue` sessions see the full report.
      const body = sync.event.raw.issue.body?.trim();
      const head = sync.event.url ? `${sync.event.title}\n${sync.event.url}` : sync.event.title;
      await sync.import(channel, { text: body ? `${head}\n\n${body}` : head });
      return;
    }
    const isPrEvent = /^(pr|review)\./.test(sync.event.type);
    if (isPrEvent && prs === "ignore") return;
    const pr = (sync.event.raw as { pull_request?: PR } | undefined)?.pull_request;
    const starts =
      /^(pr|issue|review)\./.test(sync.event.type) &&
      !(pr && (fromFork(pr) || pr.user?.login === (await factory())));
    await sync.import(starts ? (isPrEvent ? prChannel : channel) : undefined);
  };
}

/** The login the connector's GitHub App acts as, looked up once. Null when the lookup fails, which leaves nothing out; the next call tries again. */
export function appLogin(connector: string): () => Promise<string | null> {
  let login: Promise<string | null> | undefined;
  return () =>
    (login ??= (async () => {
      const token = await getToken(connector, { subject: { type: "app" } });
      const response = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "user-agent": "eve-board-factory" },
        body: JSON.stringify({ query: "query { viewer { login } }" }),
      });
      const body = (await response.json()) as { data?: { viewer?: { login?: string } } };
      return body.data?.viewer?.login ?? Promise.reject(new Error(`no viewer: ${response.status}`));
    })().catch(() => ((login = undefined), null)));
}
