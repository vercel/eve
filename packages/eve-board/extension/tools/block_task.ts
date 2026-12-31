import extension from "../extension.ts";
import { defineBoardBlockTaskTool, gateBoardTool, holdsTask } from "../lib/tools.ts";

/** Holds the task the session holds for a person, with the one question they must answer. Offered only while the session holds a task. */
export default gateBoardTool(
  "block_task",
  () => extension.config,
  (ctx) => (holdsTask(ctx) ? defineBoardBlockTaskTool(() => extension.config) : null),
);
