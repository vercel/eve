import extension from "../extension.ts";
import { defineBoardNoteTool, gateBoardTool } from "../lib/tools.ts";

/** Keeps a reply on the board only, without syncing it to Slack, GitHub, or Linear. */
export default gateBoardTool(
  "note",
  () => extension.config,
  (_ctx, scope) => defineBoardNoteTool(() => extension.config, scope),
);
