import extension from "../extension.ts";
import { defineBoardFailTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Gives up on the task the session holds, with why. */
export default gateBoardTool(
  "fail_task",
  () => extension.config,
  () => defineBoardFailTaskTool(() => extension.config),
);
