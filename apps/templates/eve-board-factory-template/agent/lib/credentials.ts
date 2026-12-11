import { defineState } from "eve/context";
import type { SandboxNetworkPolicy } from "eve/sandbox";
import type { ToolContext } from "eve/tools";
import {
  githubScope,
  githubSender,
  hasRepoWritePermission,
  latestTrigger,
  MINIMAL_READ_GITHUB_PERMISSIONS,
  READ_ONLY_GITHUB_PERMISSIONS,
  threadRepos,
} from "../../lib/github";
import { environment } from "../sandbox";
import {
  connectors,
  factory,
  repoChannels,
  serviceChannels,
} from "../../app/api/board/[[...path]]/factory.ts";
import { byAgent, NAME, WATCHER } from "./identity.ts";
import { policy } from "./policy.ts";
import { threadServices } from "./services.ts";
import { agentBoard } from "./vb-tool.ts";
import { stale } from "./tokens";

const GITHUB_MS = 30 * 60_000;
const GIT_EMAIL = `${NAME}@users.noreply.github.com`;

type ThreadView = Awaited<ReturnType<ReturnType<typeof agentBoard>["thread"]>>;

async function mintReadOnlyGitHubToken(
  getToken: typeof import("@vercel/connect").getToken,
  repos: string[],
): Promise<string | null> {
  for (const permissions of [READ_ONLY_GITHUB_PERMISSIONS, MINIMAL_READ_GITHUB_PERMISSIONS]) {
    const scope = githubScope(repos, permissions);
    if (!scope) return null;
    const token = await getToken(connectors.github, {
      subject: { type: "app" },
      validityBufferMs: GITHUB_MS,
      authorizationDetails: scope,
    }).catch(() => null);
    if (token) return token;
  }
  return null;
}

/**
 * Resolves a GitHub token for this thread's repos (`threadRepos`) and whether the triggering
 * message is authorized for write operations and external service keys.
 *
 * Messages from the board or Slack come from authenticated team members and receive full
 * repo-scoped credentials. Messages synced from GitHub must pass a live repository collaborator
 * permission check (`write`, `maintain`, or `admin`) matched by numeric user ID; any unverified
 * GitHub sender receives strictly read-only GitHub credentials and no service keys.
 */
async function resolveGitHubAccess(
  getToken: typeof import("@vercel/connect").getToken,
  thread: string,
  view: ThreadView | null,
  principal: string | null,
): Promise<{ github: string | null; writeAuthorized: boolean }> {
  if (!view) {
    console.warn(
      `[factory] couldn't read thread ${thread}, so the agent can't reach GitHub this turn`,
    );
    return { github: null, writeAuthorized: false };
  }
  const repos = threadRepos(view.message, Object.keys(repoChannels));
  const scope = githubScope(repos);
  if (!scope) {
    console.warn(
      `[factory] no repo to scope a GitHub token to for thread ${thread} (repoChannels in factory.ts), so the agent can't reach GitHub this turn`,
    );
    return { github: null, writeAuthorized: false };
  }

  const trigger = latestTrigger(
    view,
    (message) =>
      (principal !== null && byAgent(message.by, principal)) ||
      (principal !== null && message.by.principal === principal && message.by.profile === WATCHER),
  );
  const sender = githubSender(trigger);

  if (sender !== null) {
    const readToken = await mintReadOnlyGitHubToken(getToken, repos);
    const verifiedWriter =
      repos.length === 1 &&
      readToken !== null &&
      (await hasRepoWritePermission(repos[0]!, sender, readToken));
    if (!verifiedWriter) {
      return { github: readToken, writeAuthorized: false };
    }
  }

  const github = await getToken(connectors.github, {
    subject: { type: "app" },
    validityBufferMs: GITHUB_MS,
    authorizationDetails: scope,
  }).catch((error: unknown) => {
    console.warn(
      `[factory] no GitHub token from ${connectors.github} for ${repos.join(", ")}, so the agent can't reach GitHub this turn:`,
      error,
    );
    return null;
  });
  return { github, writeAuthorized: true };
}

const given = defineState("factory.credentials", () => ({ until: 0 }));

/** Puts fresh tokens and git's identity in the sandbox: always with `force` (each turn's start, which also covers a sandbox eve recreated), else when they're near their end. */
export async function give(
  ctx: Pick<ToolContext, "getSandbox">,
  thread: string,
  { force = false } = {},
) {
  const now = Date.now();
  if (!force && !stale(given.get().until, now)) return;
  const sandbox = await ctx.getSandbox(environment);
  const { getToken } = await import("@vercel/connect");
  const board = agentBoard(factory);
  const [view, me] = await Promise.all([
    board.thread(thread).catch(() => null),
    board.me().catch(() => null),
  ]);
  const { github, writeAuthorized } = await resolveGitHubAccess(
    getToken,
    thread,
    view,
    me?.principal ?? null,
  );
  // Other services' keys: only in the channels channels.ts gives them, and only for authorized turns.
  const services = writeAuthorized ? threadServices(view?.message.channel, serviceChannels) : [];
  await sandbox.setNetworkPolicy(policy({ github, services }) as SandboxNetworkPolicy);
  const git = await sandbox.run({
    command: `git config --global user.name ${JSON.stringify(NAME)} && git config --global user.email ${GIT_EMAIL}`,
  });
  if (git.exitCode !== 0) throw new Error(`git config failed: ${git.stderr.slice(-300)}`);
  // Without GitHub, the next turn's start asks again: the connector may be set up by then.
  given.update(() => ({ until: github ? now + GITHUB_MS : Infinity }));
}
