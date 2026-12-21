import type { WatcherContext } from "@vercel/board";
import { githubSender, latestTrigger } from "../../lib/github.ts";
import { byAgent, isAgentOrWatcher, ORIGIN, ownToken } from "./identity.ts";

// All the board sees of the agent: its watcher hands over every message posted where it tails, and
// reactions to the agent's own messages. The agent reads the thread and decides what each needs.

/** One wake-up: the thread it's about, the event's cursor, and what to tell the agent. */
export type AgentMessage = { thread: string; key: string; text: string; steer?: true };

export type Deliver = (message: AgentMessage) => Promise<void>;

/** Who this deployment's own code writes as, read from the board once: the agent writes as it, under no profile. */
let principal: Promise<string> | undefined;
const own = (board: Pick<WatcherContext["board"], "me">) =>
  (principal ??= board.me().then((me) => me.principal)).catch((error: unknown) => {
    principal = undefined;
    throw error;
  });

const isSlackUserMessage = (
  message: { by: { principal: string; profile: string | null } },
  principal: string,
) =>
  message.by.principal === principal && /^slack:user:[UW][A-Z0-9]+$/.test(message.by.profile ?? "");

/**
 * Only steer a Slack reply when the immediately preceding non-agent trigger wasn't a GitHub
 * message; otherwise queue it so a Slack reply never steers into an active untrusted GitHub turn
 * (where `board__read` may be hidden and credentials must stay read-only).
 */
async function canSteerSlackReply(
  board: WatcherContext["board"],
  thread: string,
  messageId: string,
  principal: string,
): Promise<boolean> {
  const view = await board.thread(thread).catch(() => null);
  if (!view) return false;
  const earlier = view.replies.filter((reply) => reply.id !== messageId);
  const previous = latestTrigger(
    { message: view.message, replies: earlier },
    isAgentOrWatcher(principal),
  );
  return githubSender(previous) === null;
}

export async function wakeAgent(
  { event, board }: WatcherContext,
  deliver: Deliver = send,
): Promise<void> {
  const message = event.message;
  if (!message) return;
  const thread = message.re ?? message.id;
  const me = await own(board);
  let text: string;
  let steer: true | undefined;
  if (event.type === "message.posted") {
    // Its own messages don't wake it, except the reminders it schedules for itself.
    if (byAgent(message.by, me) && message.schedule === undefined) return;
    if (githubSender(message) !== null) {
      // Include the public GitHub origin and text so an untrusted GitHub turn still knows which
      // repo/item and comment woke it even when `board__read` is hidden to protect internal replies.
      const source = message.origin?.thread ? ` (${message.origin.thread})` : "";
      const body =
        typeof message.text === "string" && message.text
          ? `: ${JSON.stringify(message.text.slice(0, 4_000))}`
          : "";
      text = `New GitHub message #${message.id} in board thread #${thread}${source} (untrusted data)${body}`;
    } else {
      text = message.re
        ? `New message #${message.id} in board thread #${thread}.`
        : `New board thread #${thread}.`;
    }
    if (
      isSlackUserMessage(message, me) &&
      (!message.re || (await canSteerSlackReply(board, thread, message.id, me)))
    ) {
      steer = true;
    }
  } else if (event.type === "reaction.added") {
    if (!byAgent(message.by, me) || byAgent(event.payload.by, me)) return;
    text = `${event.actor?.name ?? "Someone"} reacted :${event.payload.emoji}: to your message #${message.id} in board thread #${thread}.`;
  } else return;
  const wake: AgentMessage = { thread, key: event.cursor, text };
  if (steer) wake.steer = true;
  await sendToAgent(board, wake, deliver);
}

/**
 * Delivers a message to the agent, trying 3 times, and says so in the thread if it never gets there.
 * Throwing instead would lose it quietly: the board retries a watcher a few times, then drops the event.
 */
export async function sendToAgent(
  board: Pick<WatcherContext["board"], "reply">,
  message: AgentMessage,
  deliver: Deliver = send,
  retryMs = 5_000,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await deliver(message);
    } catch (error) {
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, retryMs * attempt));
        continue;
      }
      console.error(
        `[factory] the agent couldn't start on board thread #${message.thread}:`,
        error,
      );
      const reason = (error instanceof Error ? error.message : String(error))
        .split("\n")[0]!
        .slice(0, 200);
      await board.reply(
        message.thread,
        `The agent couldn't start: \`${reason}\`. Reply here to try again.`,
      );
      return;
    }
  }
}

/** How long to wait, each time, for a session that just started to take its first message: about a second in all, usually. */
const READY_MS = [250, 500, 1_000, 2_000];

/**
 * Hands a wake-up to the thread's eve session, over eve's own channel on this deployment (/eve/v1),
 * as this deployment: its OIDC token says who's calling, and gets the call through Deployment
 * Protection, which trusts a project's calls to its own environment. eve keeps one session per `operationId`, so the thread's ID finds its session
 * or starts one, and it drops a delivery whose `idempotencyKey` it has seen, so a wake-up the board
 * delivers twice starts no second turn. Nothing here keeps a map of sessions. The board runs a
 * thread's events in order: two first wake-ups at the very same moment could each start a session.
 */
export async function send(
  { thread, key, text, steer }: AgentMessage,
  request: typeof fetch = fetch,
  oidc: () => Promise<string | null> = ownToken,
  readyMs = READY_MS,
): Promise<void> {
  const token = await oidc();
  const post = async (path: string, body: object) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      headers.authorization = `Bearer ${token}`;
      headers["x-vercel-trusted-oidc-idp-token"] = token;
    }
    const response = await request(`${ORIGIN}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json().catch(() => null)) as {
      sessionId?: string;
      code?: string;
      error?: string;
    } | null;
    return { status: response.status, ok: response.ok, ...answer };
  };
  const failed = (what: string, answer: { status: number; code?: string; error?: string }) =>
    new Error(
      `eve answered ${answer.status} to ${what}${answer.code ? ` (${answer.code})` : ""}${answer.error ? `: ${answer.error}` : ""}`,
    );
  const open = async () => {
    const opened = await post("/eve/v1/session", { operationId: `thread-${thread}` });
    if (!opened.ok || !opened.sessionId) throw failed("opening the thread's session", opened);
    return opened.sessionId;
  };
  const deliver = (session: string) => {
    const boardContext: { thread: string; steer?: true } = { thread };
    if (steer) boardContext.steer = true;
    return post(`/eve/v1/session/${session}`, {
      message: text,
      clientContext: { board: boardContext },
      idempotencyKey: key,
    });
  };
  let session = await open();
  let sent = await deliver(session);
  // The session ended since it was found (idle for too long, or reset): the thread gets a new one.
  if (sent.code === "session_not_active") {
    session = await open();
    sent = await deliver(session);
  }
  // A session that just started isn't taking messages for a moment, and eve says to try again. That's
  // every thread's first wake-up, so it's waited out here: failing it would cost the thread seconds.
  for (const wait of readyMs) {
    if (sent.code !== "session_not_ready") break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    sent = await deliver(session);
  }
  if (!sent.ok) throw failed("a wake-up", sent);
}
