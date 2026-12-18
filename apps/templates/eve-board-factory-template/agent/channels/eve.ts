import { localDev, vercelOidc } from "eve/channels/auth";
import { defaultEveAuth, eveChannel } from "eve/channels/eve";
import { threadFrom } from "../lib/board.ts";

// Where the board's watcher reaches the agent. Messages that land during a turn queue for the next
// turn instead of steering into the running one, so a lower-trust reply can never join a
// writer-authorized turn (and queued bursts still coalesce into one follow-up turn).
export default eveChannel({
  auth: [vercelOidc(), localDev()],
  turnPolicy: "queue",
  // The thread a wake-up names is kept on the session, where the agent's tools read it.
  onMessage(ctx) {
    const auth = defaultEveAuth(ctx);
    const thread = threadFrom(ctx.eve.clientContext);
    const work = (ctx.eve.clientContext as { board?: { work?: unknown } } | null)?.board?.work;
    return {
      auth:
        auth && thread
          ? {
              ...auth,
              attributes: {
                ...auth.attributes,
                boardThread: thread,
                issueTurn: work ? JSON.stringify(work) : "",
              },
            }
          : auth,
      clientContext: [],
      turnPolicy: "queue",
    };
  },
});
