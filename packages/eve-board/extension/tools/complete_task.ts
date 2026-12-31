import extension from "../extension.ts";
import { defineBoardCompleteTaskTool, gateBoardTool, holdsTask } from "../lib/tools.ts";

/** Completes the task the session holds, with the result. Offered only while the session holds a task. */
export default gateBoardTool(
  "complete_task",
  () => extension.config,
  (ctx) => (holdsTask(ctx) ? defineBoardCompleteTaskTool(() => extension.config) : null),
);
