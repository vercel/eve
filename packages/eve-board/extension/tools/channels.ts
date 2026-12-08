import extension from "../extension.ts";
import { defineBoardChannelsTool, gateBoardTool } from "../lib/tools.ts";

/** Lists the board channels the agent can read. */
export default gateBoardTool(
  "channels",
  () => extension.config,
  () => defineBoardChannelsTool(() => extension.config),
);
