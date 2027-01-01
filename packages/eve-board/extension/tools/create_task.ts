import extension from "../extension.ts";
import { defineBoardCreateTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Creates a board task, with routing labels and the tasks it waits for. */
export default gateBoardTool(
  "create_task",
  () => extension.config,
  () => defineBoardCreateTaskTool(() => extension.config),
);
