import { localDev, vercelOidc } from "eve/channels/auth";
import { defaultEveAuth, eveChannel } from "eve/channels/eve";
import { threadFrom } from "../lib/board.ts";

// Where the board's watcher reaches the agent. Non-Slack messages queue for the next turn so a
// lower-trust GitHub reply can never join a writer-authorized turn; Slack messages steer the
// active turn so follow-ups, clarifications, and redirects reach the agent immediately.
export function turnPolicyFor(context: unknown): "steer" | "queue" {
  const board = (context as { board?: { steer?: unknown } } | null)?.board;
  return board?.steer === true ? "steer" : "queue";
}

export default eveChannel({
  auth: [vercelOidc(), localDev()],
  turnPolicy: "queue",
  // The thread a wake-up names is kept on the session, where the agent's tools read it.
  onMessage(ctx) {
    const auth = defaultEveAuth(ctx);
    const thread = threadFrom(ctx.eve.clientContext);
    return {
      auth:
        auth && thread
          ? { ...auth, attributes: { ...auth.attributes, boardThread: thread } }
          : auth,
      clientContext: [],
      turnPolicy: turnPolicyFor(ctx.eve.clientContext),
    };
  },
});
