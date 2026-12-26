import { localDev, vercelOidc } from "eve/channels/auth";
import { defaultEveAuth, eveChannel } from "eve/channels/eve";
import { threadFrom } from "../lib/board.ts";

// Where the board's watcher reaches the agent. Non-Slack messages and isolated public-issue turns
// queue for the next turn so a lower-trust reply can never join a writer-authorized turn; Slack
// replies on non-GitHub threads steer the active turn immediately.
export function turnPolicyFor(context: unknown): "steer" | "queue" {
  const board = (context as { board?: { publicIssue?: unknown; steer?: unknown } } | null)?.board;
  if (board?.publicIssue === true) return "queue";
  return board?.steer === true ? "steer" : "queue";
}

export default eveChannel({
  auth: [vercelOidc(), localDev()],
  turnPolicy: "queue",
  // The thread and trust mode a wake-up names are kept on the session, where tools read them.
  onMessage(ctx) {
    const auth = defaultEveAuth(ctx);
    const thread = threadFrom(ctx.eve.clientContext);
    const publicIssue =
      (ctx.eve.clientContext as { board?: { publicIssue?: unknown } } | null)?.board
        ?.publicIssue === true;
    return {
      auth:
        auth && thread
          ? {
              ...auth,
              attributes: {
                ...auth.attributes,
                boardThread: thread,
                boardMode: publicIssue ? "public-issue" : "internal",
              },
            }
          : auth,
      clientContext: [],
      turnPolicy: turnPolicyFor(ctx.eve.clientContext),
    };
  },
});
