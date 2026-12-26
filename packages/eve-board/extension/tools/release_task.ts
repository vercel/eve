import extension from "../extension.ts";
import { defineBoardReleaseTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Releases the task the session holds back to the queue as ready. */
export default gateBoardTool(
  "release_task",
  () => extension.config,
  () => defineBoardReleaseTaskTool(() => extension.config),
);
