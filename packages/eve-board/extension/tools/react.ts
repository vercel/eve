import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardReactTool, isBoardSession } from "../lib/tools.ts";

/** Adds or removes a reaction on a board message. Eager in board sessions, deferred elsewhere. */
export default defineDynamic((ctx) =>
  defineBoardReactTool(() => extension.config, { deferred: !isBoardSession(ctx) }),
);
