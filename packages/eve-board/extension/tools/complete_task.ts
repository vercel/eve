import extension from "../extension.ts";
import { defineBoardCompleteTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Completes the task the session holds, with the result. */
export default gateBoardTool(
  "complete_task",
  () => extension.config,
  () => defineBoardCompleteTaskTool(() => extension.config),
);
