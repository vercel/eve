import extension from "../extension.ts";
import { defineBoardBoardsTool } from "../lib/tools.ts";

/** Lists the boards the agent can access. */
export default defineBoardBoardsTool(() => extension.config);
