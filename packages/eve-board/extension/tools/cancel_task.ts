import extension from "../extension.ts";
import { defineBoardCancelTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Cancels an open board task by ID with a reason, ending any active claim. */
export default gateBoardTool(
  "cancel_task",
  () => extension.config,
  () => defineBoardCancelTaskTool(() => extension.config),
);
