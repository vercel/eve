import extension from "../extension.ts";
import { defineBoardBoardsTool, gateBoardTool } from "../lib/tools.ts";

/** Lists the boards the agent can access. */
export default gateBoardTool(
  "boards",
  () => extension.config,
  () => defineBoardBoardsTool(() => extension.config),
);
