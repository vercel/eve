import extension from "../extension.ts";
import { defineBoardTasksTool, gateBoardTool } from "../lib/tools.ts";

/** Lists board tasks, oldest first, with their state, holder, owner, assignee, and dependencies. */
export default gateBoardTool(
  "tasks",
  () => extension.config,
  () => defineBoardTasksTool(() => extension.config),
);
