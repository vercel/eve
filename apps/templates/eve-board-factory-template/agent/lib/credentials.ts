import { defineState } from "eve/context";
import type { SandboxNetworkPolicy } from "eve/sandbox";
import type { ToolContext } from "eve/tools";
import {
  credentialTriggerKey,
  githubScope,
  githubSender,
  hasRepoWritePermission,
  latestTrigger,
  MINIMAL_READ_GITHUB_PERMISSIONS,
  READ_ONLY_GITHUB_PERMISSIONS,
  threadRepos,
} from "../../lib/github.ts";
import { environment } from "../sandbox.ts";
import {
  connectors,
  factory,
  repoChannels,
  serviceChannels,
} from "../../app/api/board/[[...path]]/factory.ts";
import { isAgentOrWatcher, NAME } from "./identity.ts";
import { policy } from "./policy.ts";
import { threadServices } from "./services.ts";
import { agentBoard, publicIssueTurn } from "./board.ts";
import { stale } from "./tokens.ts";

const GITHUB_MS = 30 * 60_000;
const GIT_EMAIL = `${NAME}@users.noreply.github.com`;

type ThreadView = Awaited<ReturnType<ReturnType<typeof agentBoard>["thread"]>>;
type SandboxLike = {
  setNetworkPolicy(policy: SandboxNetworkPolicy): PromiseLike<unknown>;
  run(input: { command: string }): PromiseLike<{ exitCode: number; stderr: string }>;
};

export type CredentialCache = { until: number; trigger: string | null; writeAuthorized?: boolean };

export async function mintReadOnlyGitHubToken(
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

async function checkGitHubWriter(
  getToken: typeof import("@vercel/connect").getToken,
  sender: NonNullable<ReturnType<typeof githubSender>>,
  repos: string[],
  checkWritePermission: typeof hasRepoWritePermission = hasRepoWritePermission,
): Promise<{ readToken: string | null; verified: boolean }> {
  const readToken = await mintReadOnlyGitHubToken(getToken, repos);
  const verified =
    repos.length === 1 &&
    readToken !== null &&
    (await checkWritePermission(repos[0]!, sender, readToken));
  return { readToken, verified };
}

/** Verifies live GitHub collaborator write/maintain/admin permission for `sender` on `root`'s repo. */
export async function verifyGitHubWriter(
  sender: NonNullable<ReturnType<typeof githubSender>>,
  root: Parameters<typeof threadRepos>[0],
  configuredRepos: readonly string[] = Object.keys(repoChannels),
  checkWritePermission: typeof hasRepoWritePermission = hasRepoWritePermission,
): Promise<boolean> {
  const repos = threadRepos(root, [...configuredRepos]);
  if (repos.length !== 1) return false;
  const { getToken } = await import("@vercel/connect");
  return (await checkGitHubWriter(getToken, sender, repos, checkWritePermission)).verified;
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
export async function resolveGitHubAccess(
  getToken: typeof import("@vercel/connect").getToken,
  thread: string,
  view: ThreadView | null,
  principal: string | null,
  configuredRepos: readonly string[] = Object.keys(repoChannels),
  checkWritePermission: typeof hasRepoWritePermission = hasRepoWritePermission,
  allowWrite = true,
): Promise<{ github: string | null; writeAuthorized: boolean }> {
  if (!view || principal === null) {
    console.warn(
      `[factory] couldn't read thread ${thread} or deployment identity, so the agent can't reach GitHub this turn`,
    );
    return { github: null, writeAuthorized: false };
  }
  const repos = threadRepos(view.message, [...configuredRepos]);
  const scope = githubScope(repos);
  if (!scope) {
    console.warn(
      `[factory] no repo to scope a GitHub token to for thread ${thread} (repoChannels in factory.ts), so the agent can't reach GitHub this turn`,
    );
    return { github: null, writeAuthorized: false };
  }

  if (!allowWrite) {
    return { github: await mintReadOnlyGitHubToken(getToken, repos), writeAuthorized: false };
  }

  const trigger = latestTrigger(view, isAgentOrWatcher(principal));
  const sender = githubSender(trigger);

  if (sender !== null) {
    const { readToken, verified } = await checkGitHubWriter(
      getToken,
      sender,
      repos,
      checkWritePermission,
    );
    if (!verified) return { github: readToken, writeAuthorized: false };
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

const given = defineState<CredentialCache>("factory.credentials", () => ({
  until: 0,
  trigger: null,
}));

/**
 * Re-evaluates thread authorization against the current board state and updates the sandbox
 * network policy whenever forced, when the authorizing message or sender changed, when the thread
 * cannot be verified, or when cached tokens are near expiry.
 */
export async function syncCredentials(deps: {
  thread: string;
  force: boolean;
  now: number;
  cache: { get(): CredentialCache; set(next: CredentialCache): void };
  readThread(): Promise<ThreadView | null>;
  readMe(): Promise<{ principal: string } | null>;
  getSandbox(): Promise<SandboxLike>;
  getToken: typeof import("@vercel/connect").getToken;
  configuredRepos?: readonly string[];
  configuredServices?: typeof serviceChannels;
  checkWritePermission?: typeof hasRepoWritePermission;
  publicIssue?: boolean;
}): Promise<void> {
  const {
    thread,
    force,
    now,
    cache,
    readThread,
    readMe,
    getSandbox,
    getToken,
    configuredRepos = Object.keys(repoChannels),
    configuredServices = serviceChannels,
    checkWritePermission = hasRepoWritePermission,
  } = deps;
  const [view, me] = await Promise.all([
    readThread().catch(() => null),
    readMe().catch(() => null),
  ]);
  const principal = me?.principal ?? null;
  const repos = view ? threadRepos(view.message, [...configuredRepos]) : [];
  const trigger = credentialTriggerKey(
    view,
    principal,
    principal === null ? () => false : isAgentOrWatcher(principal),
    repos,
  );
  const cached = cache.get();
  if (!force && trigger !== null && cached.trigger === trigger && !stale(cached.until, now)) {
    return;
  }
  const sandbox = await getSandbox();
  // Never escalate a verified-untrusted turn (writeAuthorized === false) mid-turn on force: false,
  // and keep isolated public-issue turns strictly read-only with no service keys.
  // If turn.started (force: true) hit a transient read failure (writeAuthorized === undefined),
  // only allow recovery to write on force: false when the thread has no GitHub origin or messages
  // (pure Slack/Board), so a queued Slack reply on a GitHub thread can never escalate an untrusted
  // turn whose initial lookup blipped.
  const unverifiedTrustedOnly =
    cached.writeAuthorized === undefined &&
    view !== null &&
    !view.message.origin?.thread?.startsWith("github:") &&
    [view.message, ...view.replies].every((m) => githubSender(m) === null);
  const allowWrite =
    !deps.publicIssue && (force || cached.writeAuthorized === true || unverifiedTrustedOnly);
  const { github, writeAuthorized } = await resolveGitHubAccess(
    getToken,
    thread,
    view,
    principal,
    configuredRepos,
    checkWritePermission,
    allowWrite,
  );
  // Other services' keys: only in the channels channels.ts gives them, and only for authorized turns.
  const services = writeAuthorized ? threadServices(view?.message.channel, configuredServices) : [];
  await sandbox.setNetworkPolicy(policy({ github, services }) as SandboxNetworkPolicy);
  const git = await sandbox.run({
    command: `git config --global user.name ${JSON.stringify(NAME)} && git config --global user.email ${GIT_EMAIL}`,
  });
  if (git.exitCode !== 0) throw new Error(`git config failed: ${git.stderr.slice(-300)}`);
  // Without a verified trigger, never cache; without GitHub on a valid trigger, the next turn's start asks again.
  cache.set({
    until: trigger === null ? 0 : github ? now + GITHUB_MS : Infinity,
    trigger,
    writeAuthorized:
      trigger === null ? (force ? undefined : cached.writeAuthorized) : writeAuthorized,
  });
}

/** Puts fresh tokens and git's identity in the sandbox: always with `force` (each turn's start, which also covers a sandbox eve recreated), else when the authorizing message changed or tokens are near their end. */
export async function give(
  ctx: Pick<ToolContext, "getSandbox" | "session">,
  thread: string,
  { force = false } = {},
) {
  const { getToken } = await import("@vercel/connect");
  const board = agentBoard(factory);
  await syncCredentials({
    publicIssue: publicIssueTurn(ctx.session),
    thread,
    force,
    now: Date.now(),
    cache: {
      get: () => given.get(),
      set: (next) => given.update(() => next),
    },
    readThread: () => board.thread(thread),
    readMe: () => board.me(),
    getSandbox: () => ctx.getSandbox(environment),
    getToken,
  });
}
