import type {
  BoardClaimAuthorizeRequest,
  BoardToolAuthorizeRequest,
  BoardToolDecision,
  BoardToolName,
} from "@eve/board/channel";
import type { SessionAuthContext } from "eve/context";
import { issueRepos, type IssueRepo } from "../../app/api/board/[[...path]]/channels.ts";
import { factory, repoChannels } from "../../app/api/board/[[...path]]/factory.ts";
import {
  githubScope,
  githubSender,
  hasRepoWritePermission,
  latestTrigger,
  MINIMAL_READ_GITHUB_PERMISSIONS,
  READ_ONLY_GITHUB_PERMISSIONS,
  threadRepos,
  type GitHubSender,
  type ThreadMessage,
} from "../../lib/github.ts";
import { agentBoard, threadHasInternalMessages } from "./board.ts";
import { isWriteAuthorized } from "./credentials.ts";
import { byAgent, WATCHER } from "./identity.ts";
import { issueTurn } from "./issue-intake.ts";

/** Everyday `@eve/board` tools available on trusted internal turns (never watch, board-discovery, or channel-admin tools). */
export const TRUSTED_BOARD_TOOLS: ReadonlySet<BoardToolName> = new Set([
  "actors",
  "assign_task",
  "block_task",
  "cancel_schedule",
  "channels",
  "claim_task",
  "complete_task",
  "create_task",
  "download",
  "fail_task",
  "label",
  "note",
  "post",
  "react",
  "read",
  "release_task",
  "reply",
  "schedule",
  "schedules",
  "tasks",
]);

/** Native tools allowed on a private Slack/Board discussion in an `issueRepos` channel, confined to the session thread. */
export const PRIVATE_ISSUE_TOOLS: ReadonlySet<BoardToolName> = new Set([
  "download",
  "note",
  "react",
  "read",
  "reply",
]);

/** Native tools allowed on an isolated public issue-report session, confined to the session thread with attachments disabled. */
export const PUBLIC_ISSUE_TOOLS: ReadonlySet<BoardToolName> = new Set(["react", "reply"]);

type AuthLike = Pick<SessionAuthContext, "attributes"> | null | undefined;
type ThreadView = {
  message: ThreadMessage & { by: { principal: string; profile: string | null } };
  replies: (ThreadMessage & { by: { principal: string; profile: string | null } })[];
};

export type TurnBoardTrust =
  | { readonly kind: "denied" }
  | { readonly kind: "public-issue"; readonly thread: string }
  | { readonly kind: "private-issue"; readonly thread: string }
  | { readonly kind: "untrusted-github"; readonly thread: string; readonly canRead: boolean }
  | { readonly kind: "trusted"; readonly thread: string };

export type BoardPolicyDeps = {
  isWriteAuthorized(): boolean;
  readThread(thread: string): Promise<ThreadView | null>;
  readMe(): Promise<{ principal: string } | null>;
  isVerifiedWriter(sender: GitHubSender, root: ThreadMessage): Promise<boolean>;
  issueRepos?: readonly IssueRepo[];
};

const attr = (auth: AuthLike, key: string): string => {
  const value = auth?.attributes?.[key];
  return typeof value === "string" ? value : "";
};

const isAgentOrWatcher =
  (principal: string) => (message: { by: { principal: string; profile: string | null } }) =>
    byAgent(message.by, principal) ||
    (message.by.principal === principal && message.by.profile === WATCHER);

const recentLookups = new Map<string, { at: number; promise: Promise<TurnBoardTrust> }>();
const LOOKUP_TTL_MS = 5_000;

async function defaultVerifiedWriter(sender: GitHubSender, root: ThreadMessage): Promise<boolean> {
  const writableRepos = Object.keys(repoChannels).filter(
    (repo) => !issueRepos.some((item) => item.repo === repo),
  );
  const repos = threadRepos(root, writableRepos);
  if (repos.length !== 1) return false;
  const [{ getToken }, { connectors }] = await Promise.all([
    import("@vercel/connect"),
    import("../../app/api/board/[[...path]]/factory.ts"),
  ]);
  for (const permissions of [READ_ONLY_GITHUB_PERMISSIONS, MINIMAL_READ_GITHUB_PERMISSIONS]) {
    const scope = githubScope(repos, permissions);
    if (!scope) return false;
    const token = await getToken(connectors.github, {
      subject: { type: "app" },
      authorizationDetails: scope,
    }).catch(() => null);
    if (token) return hasRepoWritePermission(repos[0]!, sender, token);
  }
  return false;
}

function defaultDeps(): BoardPolicyDeps {
  const board = agentBoard(factory);
  return {
    isWriteAuthorized,
    readThread: (thread) => board.thread(thread).catch(() => null),
    readMe: () => board.me().catch(() => null),
    isVerifiedWriter: defaultVerifiedWriter,
    issueRepos,
  };
}

async function resolveLiveTrust(thread: string, deps: BoardPolicyDeps): Promise<TurnBoardTrust> {
  const [view, me] = await Promise.all([
    deps.readThread(thread).catch(() => null),
    deps.readMe().catch(() => null),
  ]);
  if (!view || !me) return { kind: "denied" };
  const configuredIssues = deps.issueRepos ?? issueRepos;
  const isIssueChannel = configuredIssues.some((item) => item.channel === view.message.channel);
  const trigger = latestTrigger(view, isAgentOrWatcher(me.principal));
  const sender = githubSender(trigger);
  if (sender === null) {
    return isIssueChannel ? { kind: "private-issue", thread } : { kind: "trusted", thread };
  }
  if (!isIssueChannel && (await deps.isVerifiedWriter(sender, view.message).catch(() => false))) {
    return { kind: "trusted", thread };
  }
  return {
    kind: "untrusted-github",
    thread,
    canRead: !threadHasInternalMessages(view, me.principal),
  };
}

/**
 * Resolves the board trust tier for the current turn without relying on hook ordering.
 * Fails closed when thread identity is missing or `issueTurn` cannot be parsed.
 */
export async function resolveTurnBoardTrust(
  auth: AuthLike,
  deps?: BoardPolicyDeps,
): Promise<TurnBoardTrust> {
  const thread = attr(auth, "boardThread");
  if (!thread) return { kind: "denied" };

  let work: ReturnType<typeof issueTurn>;
  try {
    work = issueTurn({ auth: { current: auth ?? null } });
  } catch {
    return { kind: "denied" };
  }
  if (work) {
    return work.source === "report"
      ? { kind: "public-issue", thread }
      : { kind: "private-issue", thread };
  }

  const activeDeps = deps ?? defaultDeps();
  if (activeDeps.isWriteAuthorized()) return { kind: "trusted", thread };

  // Deduplicate concurrent per-tool lookups at turn start when using default live deps.
  if (deps === undefined) {
    const now = Date.now();
    const cached = recentLookups.get(thread);
    if (cached && now - cached.at < LOOKUP_TTL_MS) return cached.promise;
    const promise = resolveLiveTrust(thread, activeDeps).finally(() => {
      const entry = recentLookups.get(thread);
      if (entry && Date.now() - entry.at >= LOOKUP_TTL_MS) recentLookups.delete(thread);
    });
    recentLookups.set(thread, { at: now, promise });
    return promise;
  }
  return resolveLiveTrust(thread, activeDeps);
}

/**
 * Factory `authorizeTool` callback for `@eve/board`: gates tool visibility and returns a
 * thread-level `BoardToolScope` whenever a turn must stay confined to its own thread.
 */
export async function authorizeFactoryBoardTool(
  request: Pick<BoardToolAuthorizeRequest, "tool" | "auth">,
  deps?: BoardPolicyDeps,
): Promise<BoardToolDecision> {
  const { tool, auth } = request;
  if (!TRUSTED_BOARD_TOOLS.has(tool)) return false;
  const trust = await resolveTurnBoardTrust(auth, deps);
  switch (trust.kind) {
    case "denied":
      return false;
    case "public-issue":
      return PUBLIC_ISSUE_TOOLS.has(tool) ? { thread: trust.thread, attachments: false } : false;
    case "private-issue":
      return PRIVATE_ISSUE_TOOLS.has(tool) ? { thread: trust.thread } : false;
    case "untrusted-github":
      if (tool === "reply" || tool === "react") {
        return { thread: trust.thread, attachments: false };
      }
      if (tool === "read" && trust.canRead) {
        return { thread: trust.thread, attachments: false };
      }
      return false;
    case "trusted":
      return true;
  }
}

/**
 * Factory `authorizeClaim` callback for `@eve/board`: allows `claim_task` and `schedule` only on
 * fully trusted internal turns.
 */
export async function authorizeFactoryBoardClaim(
  request: Pick<BoardClaimAuthorizeRequest, "auth">,
  deps?: BoardPolicyDeps,
): Promise<boolean> {
  const trust = await resolveTurnBoardTrust(request.auth, deps);
  return trust.kind === "trusted";
}
