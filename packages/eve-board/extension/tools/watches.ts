import extension from "../extension.ts";
import { defineBoardWatchesTool, gateBoardTool } from "../lib/tools.ts";

/** Lists the agent's board watches. */
export default gateBoardTool(
  "watches",
  () => extension.config,
  () => defineBoardWatchesTool(() => extension.config),
);
