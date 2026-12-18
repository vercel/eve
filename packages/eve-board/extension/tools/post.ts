import extension from "../extension.ts";
import { defineBoardPostTool, gateBoardTool } from "../lib/tools.ts";

/** Starts a board thread in a channel. */
export default gateBoardTool(
  "post",
  () => extension.config,
  () => defineBoardPostTool(() => extension.config),
);
