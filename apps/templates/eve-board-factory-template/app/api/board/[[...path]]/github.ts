import { getToken } from "@vercel/connect";
import type { SyncFn } from "@vercel/board/sync";
import type { GitHubEvent, GitHubRepo } from "@vercel/board/sync-github";
import { issueRepos, repoChannels } from "./channels.ts";

// Board queues deliveries before repos() runs. Avoid filling the inbox with
// unrelated traffic from an organization-wide GitHub installation.
export async function acceptsWebhook(request: Request): Promise<boolean> {
  const payload = await request
    .clone()
    .json()
    .catch(() => null);
  const name = payload?.repository?.full_name;
  if (typeof name !== "string") return false;
  const repo = Object.keys(repoChannels).find((r) => r.toLowerCase() === name.toLowerCase());
  if (!repo) return false;
  if (!issueRepos.some((entry) => entry.repo === repo)) return true;
  const event = request.headers.get("x-github-event");
  return (
    (event === "issues" || event === "issue_comment") &&
    payload.issue != null &&
    payload.issue.pull_request === undefined
  );
}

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
): Record<string, GitHubRepo> {
  return Object.fromEntries(
    Object.entries(map).map(([repo, channel]) => [
      repo,
      issueRepos.some((entry) => entry.repo === repo)
        ? { issues: importIssue(channel) }
        : intoUnless(channel, factory),
    ]),
  );
}

export function importIssue(channel: string): SyncFn<GitHubEvent> {
  return async (sync) => {
    if (sync.direction !== "in") return;
    const { event } = sync;
    if (event.type !== "issue.opened") return void (await sync.import());
    const body = event.raw.issue.body?.trim();
    const head = event.url ? `${event.title}\n${event.url}` : event.title;
    await sync.import(channel, { text: body ? `${head}\n\n${body}` : head });
  };
}

/** Like `into()` from `@vercel/board/sync`, which imports everything. */
function intoUnless(channel: string, factory: () => Promise<string | null>): SyncFn<GitHubEvent> {
  return async (sync) => {
    if (sync.direction !== "in") return;
    const pr = (sync.event.raw as { pull_request?: PR } | undefined)?.pull_request;
    const starts =
      /^(pr|issue|review)\./.test(sync.event.type) &&
      !(pr && (fromFork(pr) || pr.user?.login === (await factory())));
    await sync.import(starts ? channel : undefined);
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
        signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${token}`, "user-agent": "eve-board-factory" },
        body: JSON.stringify({ query: "query { viewer { login } }" }),
      });
      const body = (await response.json()) as { data?: { viewer?: { login?: string } } };
      return body.data?.viewer?.login ?? Promise.reject(new Error(`no viewer: ${response.status}`));
    })().catch(() => ((login = undefined), null)));
}
