import { getToken } from "@vercel/connect";
import type { SyncFn } from "@vercel/board/sync";
import type { GitHubEvent, GitHubRepo } from "@vercel/board/sync-github";

type Side = { repo?: { full_name?: string } | null } | undefined;
type PR = { user?: { login?: string }; head?: Side; base?: Side };

/** A fork's branch, or a fork that's since gone. */
const fromFork = (pr: PR) =>
  !pr.base?.repo?.full_name || pr.head?.repo?.full_name !== pr.base.repo.full_name;

/**
 * `repos()`'s map, but two kinds of PR start no thread. A fork's, because reviewing it runs its code
 * where the agent's GitHub token is. The factory's own, opened as `factory`'s login (its app's bot,
 * like `factory[bot]`), because the agent follows those itself, from the thread it built them for.
 * Comments, edits, and reactions only join threads that exist, so neither one's land either.
 */
export function withoutForksOrOwn(
  map: Record<string, string>,
  factory: () => Promise<string | null>,
  prMap: Record<string, string> = {},
  publicList: readonly string[] = [],
): Record<string, GitHubRepo> {
  const isPublic = new Set(publicList.map((repo) => repo.toLowerCase()));
  return Object.fromEntries(
    Object.entries(map).map(([repo, channel]) => [
      repo,
      intoUnless(channel, factory, prMap[repo] ?? channel, isPublic.has(repo.toLowerCase())),
    ]),
  );
}

/** Like `into()` from `@vercel/board/sync`, which imports everything. */
function intoUnless(
  channel: string,
  factory: () => Promise<string | null>,
  prChannel: string = channel,
  captureIssueBody = false,
): SyncFn<GitHubEvent> {
  return async (sync) => {
    if (sync.direction !== "in") return;
    if (captureIssueBody && sync.event.type === "issue.opened") {
      // Board's issue lifecycle root omits the body; keep the webhook snapshot so public-repo
      // triage and isolated `public-issue` sessions see the full report.
      const body = sync.event.raw.issue.body?.trim();
      const head = sync.event.url ? `${sync.event.title}\n${sync.event.url}` : sync.event.title;
      await sync.import(channel, { text: body ? `${head}\n\n${body}` : head });
      return;
    }
    const pr = (sync.event.raw as { pull_request?: PR } | undefined)?.pull_request;
    const starts =
      /^(pr|issue|review)\./.test(sync.event.type) &&
      !(pr && (fromFork(pr) || pr.user?.login === (await factory())));
    const into = /^(pr|review)\./.test(sync.event.type) ? prChannel : channel;
    await sync.import(starts ? into : undefined);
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
