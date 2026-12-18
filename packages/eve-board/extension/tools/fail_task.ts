import extension from "../extension.ts";
import { defineBoardFailTaskTool, gateBoardTool, holdsTask } from "../lib/tools.ts";

/** Gives up on the task the session holds, with why. Offered only while the session holds a task. */
export default gateBoardTool(
  "fail_task",
  () => extension.config,
  (ctx) => (holdsTask(ctx) ? defineBoardFailTaskTool(() => extension.config) : null),
);
