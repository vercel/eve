import extension from "../extension.ts";
import { defineBoardActorsTool, gateBoardTool } from "../lib/tools.ts";

/** Lists people and agents on the board, to mention them or name a task owner. */
export default gateBoardTool(
  "actors",
  () => extension.config,
  () => defineBoardActorsTool(() => extension.config),
);
