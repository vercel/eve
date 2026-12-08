import extension from "../extension.ts";
import { defineBoardUnwatchTool, gateBoardTool } from "../lib/tools.ts";

/** Removes one of the agent's board watches by its ID. */
export default gateBoardTool(
  "unwatch",
  () => extension.config,
  () => defineBoardUnwatchTool(() => extension.config),
);
