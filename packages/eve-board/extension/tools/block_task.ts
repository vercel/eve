import extension from "../extension.ts";
import { defineBoardBlockTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Holds the task the session holds for a person, with the one question they must answer. */
export default gateBoardTool(
  "block_task",
  () => extension.config,
  () => defineBoardBlockTaskTool(() => extension.config),
);
