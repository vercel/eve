import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardPostTool, isBoardSession } from "../lib/tools.ts";

/** Starts a board thread in a channel. Eager in board sessions, deferred elsewhere. */
export default defineDynamic((ctx) =>
  defineBoardPostTool(() => extension.config, { deferred: !isBoardSession(ctx) }),
);
