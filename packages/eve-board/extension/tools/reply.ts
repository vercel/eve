import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardReplyTool, isBoardSession } from "../lib/tools.ts";

/** Replies in a board thread. Eager in board sessions, deferred elsewhere. */
export default defineDynamic((ctx) =>
  defineBoardReplyTool(() => extension.config, { deferred: !isBoardSession(ctx) }),
);
