import type { Board } from "@vercel/board";
import { githubSender, type ThreadMessage } from "../../lib/github.ts";
import { boardNamed, channel } from "../../lib/project.ts";
import { byAgent, WATCHER } from "./identity.ts";

// The board thread a session works on: named by each wake-up, kept on the session by channels/eve.ts.

/** The thread a wake-up names, or null when it names none. */
export function threadFrom(context: unknown): string | null {
  const thread = (context as { board?: { thread?: unknown } } | null)?.board?.thread;
  return typeof thread === "string" && thread ? thread : null;
}

type Auth = { attributes: Readonly<Record<string, string | readonly string[]>> } | null | undefined;

export function publicIssueTurn(session: { auth: { current: Auth } }): boolean {
  return session.auth.current?.attributes.boardMode === "public-issue";
}

/** The thread a session works on, or null for one the board didn't start. */
export function threadOf(session: { auth: { current: Auth; initiator: Auth } }): string | null {
  for (const auth of [session.auth.current, session.auth.initiator]) {
    const thread = auth?.attributes.boardThread;
    if (typeof thread === "string" && thread) return thread;
  }
  return null;
}

/** What the agent may do on the board, and where: read, post, react and label in this factory's channels. */
export const AGENT_CAN = { [`${channel()}/`]: ["read", "post", "react", "label"] } as const;

/**
 * The agent on `board`: this deployment itself, held to its own channels. `null` says no profile,
 * whatever `BOARD_PROFILE` names in the environment: under a profile its own replies would read as
 * someone else's, and wake it.
 */
export const agentBoard = (board: Board): Board => board.as(null, { can: AGENT_CAN });

/**
 * The board name to pin `@eve/board` to: `"General"` (the team's default board) in production,
 * `"factory-dev"` in preview/dev, or `BOARD_NAME` when explicitly configured. Pinning by name
 * disables cross-board discovery so tools can never target another team board.
 */
export const factoryBoardName = (env: Record<string, string | undefined> = process.env): string =>
  boardNamed(env) ?? "General";

type Readable = ThreadMessage & {
  by: { principal: string; profile: string | null };
  noSync?: boolean;
};

/**
 * Whether a thread holds anything internal (written on the board or in Slack, a board-only note,
 * or an agent reply on a GitHub thread—since board replies never sync to GitHub). An untrusted
 * GitHub turn reads no such thread.
 */
export function threadHasInternalMessages(
  view: { message: Readable; replies: readonly Readable[] },
  principal: string,
): boolean {
  const fromGitHub = Boolean(view.message.origin?.thread?.startsWith("github:"));
  return [view.message, ...view.replies].some((message) => {
    if (message.noSync) return true;
    if (byAgent(message.by, principal)) return fromGitHub;
    if (message.by.principal === principal && message.by.profile === WATCHER) return false;
    return githubSender(message) === null;
  });
}
