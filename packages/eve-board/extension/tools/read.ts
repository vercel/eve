import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardReadTool, isBoardSession } from "../lib/tools.ts";

/** Reads a board thread, or lists a channel's threads. Eager in board sessions, deferred elsewhere. */
export default defineDynamic((ctx) =>
  defineBoardReadTool(() => extension.config, { deferred: !isBoardSession(ctx) }),
);
