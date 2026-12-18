import extension from "../extension.ts";
import { defineBoardReadTool, gateBoardTool } from "../lib/tools.ts";

/** Reads a board thread, or lists a channel's threads. */
export default gateBoardTool(
  "read",
  () => extension.config,
  (_ctx, scope) => defineBoardReadTool(() => extension.config, scope),
);
