import extension from "../extension.ts";
import { defineBoardReplyTool, gateBoardTool } from "../lib/tools.ts";

/** Replies in a board thread. */
export default gateBoardTool(
  "reply",
  () => extension.config,
  () => defineBoardReplyTool(() => extension.config),
);
