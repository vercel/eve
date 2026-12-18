import extension from "../extension.ts";
import { defineBoardAssignTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Assigns a task you own to the one actor that may claim it, or opens it to anyone again. */
export default gateBoardTool(
  "assign_task",
  () => extension.config,
  () => defineBoardAssignTaskTool(() => extension.config),
);
