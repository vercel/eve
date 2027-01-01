import extension from "../extension.ts";
import { defineBoardScheduleTool, gateBoardTool } from "../lib/tools.ts";

/** Schedules a board message that wakes the agent when it posts. */
export default gateBoardTool(
  "schedule",
  () => extension.config,
  (_ctx, scope) => defineBoardScheduleTool(() => extension.config, scope),
);
